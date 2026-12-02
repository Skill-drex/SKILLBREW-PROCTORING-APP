import test from "node:test";
import assert from "node:assert/strict";
import { buildEnvelope, backoffMs, selectPending, postBatch, createFlusher, analyzeAck } from "../../src/engine/lib/sender.js";

const ev = (seq) => ({ seq, type: "X", t_wall: 1, t_mono: null, payload: {} });

test("envelope format", () => {
  const env = buildEnvelope("sid", "inst", [ev(1)], new Date("2026-01-01T00:00:00Z"));
  assert.deepEqual(env, { source: "chrome-ext", session_id: "sid", instance_id: "inst", sent_at: "2026-01-01T00:00:00.000Z", events: [ev(1)] });
});
test("backoff doubles and caps", () => {
  assert.equal(backoffMs(0), 0);
  assert.deepEqual([1, 2, 3, 4].map((n) => backoffMs(n)), [1000, 2000, 4000, 8000]);
  assert.equal(backoffMs(20), 60000);
  assert.equal(backoffMs(1, { jitter: 0.5, random: () => 1 }), 1500);
});
test("selectPending filters by seq and batch size", () => {
  assert.deepEqual(selectPending([ev(1), ev(2), ev(3), ev(4)], 1, 2).map((e) => e.seq), [2, 3]);
});
test("postBatch handles ok, http error, network error", async () => {
  const env = buildEnvelope("s", "i", [ev(1)]);
  assert.equal((await postBatch({ fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }), url: "u", envelope: env })).ok, true);
  const bad = await postBatch({ fetchFn: async () => ({ ok: false, status: 500 }), url: "u", envelope: env });
  assert.deepEqual([bad.ok, bad.error], [false, "HTTP 500"]);
  const net = await postBatch({ fetchFn: async () => { throw new Error("down"); }, url: "u", envelope: env });
  assert.deepEqual([net.ok, net.error], [false, "down"]);
});

function makeFlusher(fetchFn, clock) {
  const store = { events: [ev(1), ev(2), ev(3)], sent: 0 };
  const flusher = createFlusher({
    getTargets: () => [{ session_id: "sid", instance_id: "inst-1", events: store.events, sentSeq: store.sent }],
    onSent: (key, n) => { store.sent = n; return true; },
    getUrl: () => "http://localhost:8787/ingest",
    fetchFn,
    now: () => clock.t,
    maxBatch: 2,
  });
  return { store, flusher };
}

test("flusher sends instance_id in every batch and advances watermark", async () => {
  const bodies = [];
  const clock = { t: 0 };
  const { store, flusher } = makeFlusher(async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }, clock);
  const res = await flusher.flush();
  assert.equal(res.sent, 3);
  assert.equal(store.sent, 3);
  assert.deepEqual(bodies.map((b) => b.events.length), [2, 1]);
  assert.equal(bodies[0].source, "chrome-ext");
  assert.deepEqual(bodies.map((b) => b.instance_id), ["inst-1", "inst-1"]);
});
test("flusher retries with backoff and keeps events on failure", async () => {
  let up = false;
  const clock = { t: 1000 };
  const { store, flusher } = makeFlusher(async () => (up ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: false, status: 503 }), clock);
  let r = await flusher.flush();
  assert.equal(r.ok, false);
  assert.equal(store.sent, 0);
  assert.equal(flusher.status.failures, 1);
  r = await flusher.flush();
  assert.equal(r.skipped, "backoff");
  clock.t += 1000;
  r = await flusher.flush();
  assert.equal(flusher.status.failures, 2);
  assert.equal(flusher.status.nextAttemptAt, clock.t + 2000);
  up = true;
  r = await flusher.flush({ ignoreBackoff: true });
  assert.equal(r.ok, true);
  assert.equal(store.sent, 3);
  assert.equal(flusher.status.failures, 0);
});
test("flusher does nothing without a session id or events", async () => {
  let calls = 0;
  const flusher = createFlusher({ getTargets: () => [{ session_id: null, instance_id: null, events: [ev(1)], sentSeq: 0 }], onSent() { return true; }, getUrl: () => "u", fetchFn: async () => { calls++; return { ok: true }; } });
  assert.equal((await flusher.flush()).sent, 0);
  assert.equal(calls, 0);
});

test("analyzeAck flags duplicates and accepted < sent only", () => {
  assert.equal(analyzeAck({ accepted: 3, duplicates: 0 }, 3), null);
  assert.equal(analyzeAck(null, 3), null);
  assert.equal(analyzeAck({}, 3), null);
  assert.deepEqual(analyzeAck({ accepted: 3, duplicates: 2 }, 5), { sent: 5, accepted: 3, duplicates: 2 });
  assert.deepEqual(analyzeAck({ accepted: 1 }, 3), { sent: 3, accepted: 1, duplicates: 0 });
});
test("duplicates / accepted < sent from the server reach onAnomaly", async () => {
  const anomalies = [];
  const store = { sent: 0 };
  const flusher = createFlusher({
    getTargets: () => [{ session_id: "s", instance_id: "i", events: [ev(1), ev(2), ev(3)], sentSeq: store.sent }],
    onSent: (k, n) => { store.sent = n; return true; },
    onAnomaly: (a) => anomalies.push(a),
    getUrl: () => "u",
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, accepted: 1, duplicates: 2 }) }),
  });
  await flusher.flush();
  assert.equal(anomalies.length, 1);
  assert.deepEqual([anomalies[0].accepted, anomalies[0].duplicates, anomalies[0].sent, anomalies[0].instance_id], [1, 2, 3, "i"]);
  assert.equal(store.sent, 3);
});
test("a clean ack (accepted == sent, no duplicates) reports no anomaly", async () => {
  const anomalies = [];
  const store = { sent: 0 };
  const flusher = createFlusher({
    getTargets: () => [{ session_id: "s", instance_id: "i", events: [ev(1)], sentSeq: store.sent }],
    onSent: (k, n) => { store.sent = n; return true; },
    onAnomaly: (a) => anomalies.push(a),
    getUrl: () => "u",
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, accepted: 1, duplicates: 0 }) }),
  });
  await flusher.flush();
  assert.deepEqual(anomalies, []);
});

test("400/413 splits the batch in half down to single events; a lone rejected event is dropped", async () => {
  const bad = 3; // seq 3 is always rejected
  const calls = [];
  const dropped = [];
  const store = { sent: 0 };
  const events = [1, 2, 3, 4, 5].map(ev);
  const flusher = createFlusher({
    getTargets: () => [{ session_id: "s", instance_id: "i", events, sentSeq: store.sent }],
    onSent: (k, n) => { store.sent = n; return true; },
    onDrop: (k, e) => dropped.push(e.seq),
    getUrl: () => "u",
    fetchFn: async (u, init) => {
      const seqs = JSON.parse(init.body).events.map((e) => e.seq);
      calls.push(seqs);
      if (seqs.includes(bad)) return { ok: false, status: seqs.length > 2 ? 413 : 400 };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const res = await flusher.flush();
  assert.equal(res.ok, true);
  assert.deepEqual(dropped, [3]);
  assert.equal(res.dropped, 1);
  assert.equal(res.sent, 4);
  assert.equal(store.sent, 5);
  assert.deepEqual(calls[0], [1, 2, 3, 4, 5]);
  assert.deepEqual(calls[1], [1, 2, 3]); // first half (ceil(5/2))
  assert.deepEqual(calls.at(-1), [4, 5]);
  assert.equal(flusher.status.failures, 0);
});
test("non-4xx-split errors (500) are still retried, not split", async () => {
  const calls = [];
  const flusher = createFlusher({
    getTargets: () => [{ session_id: "s", instance_id: "i", events: [ev(1), ev(2)], sentSeq: 0 }],
    onSent: () => true,
    getUrl: () => "u",
    fetchFn: async (u, init) => { calls.push(JSON.parse(init.body).events.length); return { ok: false, status: 500 }; },
  });
  const r = await flusher.flush();
  assert.equal(r.ok, false);
  assert.deepEqual(calls, [2]);
});

test("a batch is saved only when the server says ok: true, whatever the status", async () => {
  const env = buildEnvelope("enr-1", "i", []);
  const answers = { "a sign-in page": async () => { throw new SyntaxError("not JSON"); }, nothing: async () => null, text: async () => "ok", list: async () => [], "an empty object": async () => ({}), "ok: false": async () => ({ ok: false }), "ok as text": async () => ({ ok: "true" }), "a backend error": async () => ({ status: false, status_code: 200, message: "no" }) };
  for (const [what, json] of Object.entries(answers)) assert.equal((await postBatch({ fetchFn: async () => ({ ok: true, status: 200, json }), url: "u", envelope: env })).ok, false, what);
  const backend = async () => ({ ok: true, status: 200, json: async () => ({ status: true, status_code: 200, message: "Batch stored.", data: { ok: true, accepted: 1 } }) });
  assert.equal((await postBatch({ fetchFn: backend, url: "u", envelope: env })).ok, true);
});
