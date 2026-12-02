import test from "node:test";
import assert from "node:assert/strict";
import { createFlusher } from "../../src/engine/lib/sender.js";
import { archiveSession, listTargets, applySent, hasPending } from "../../src/engine/lib/outbox.js";

const ev = (seq) => ({ seq, type: "X", t_wall: 1, t_mono: null, payload: {} });

// Mirrors the wiring in background.js (state, events, outboxes, generation + startSession archiving).
function makeWorld(fetchFn) {
  const w = {
    state: { session: { session_id: "s1" }, instance_id: "i1", sentSeq: 0 },
    events: [ev(1), ev(2), ev(3)],
    outboxes: [],
    generation: 0,
  };
  w.target = () => ({ session_id: w.state.session.session_id, instance_id: w.state.instance_id, events: w.events, sentSeq: w.state.sentSeq });
  w.start = (sid, iid) => {
    w.generation += 1;
    const a = archiveSession(w.outboxes, { ...w.target() });
    w.outboxes = a.outboxes;
    w.state = { session: { session_id: sid }, instance_id: iid, sentSeq: 0 };
    w.events = [];
  };
  w.flusher = createFlusher({
    getTargets: () => listTargets(w.outboxes, w.target()),
    getGeneration: () => w.generation,
    onSent: (key, seq) => {
      const r = applySent({ state: w.state, outboxes: w.outboxes, generation: w.generation }, key, seq);
      w.outboxes = r.outboxes;
      return r.applied !== null;
    },
    getUrl: () => "u",
    fetchFn,
    maxBatch: 200,
  });
  return w;
}

test("batch carries session_id and instance_id of the run it belongs to", async () => {
  const bodies = [];
  const w = makeWorld(async (u, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; });
  await w.flusher.flush();
  assert.deepEqual([bodies[0].session_id, bodies[0].instance_id], ["s1", "i1"]);
});

test("stale flush resolving after a new session started leaves the new watermark untouched", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const bodies = [];
  const w = makeWorld(async (u, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) await gate;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  const inFlight = w.flusher.flush();
  await new Promise((r) => setImmediate(r)); // flush is now awaiting the POST of old events 1..3
  w.start("s2", "i2");
  w.events = [ev(1)]; // new run reuses seq 1 (seq resets per session)
  release();
  const res = await inFlight;
  assert.equal(res.skipped, "stale");
  assert.equal(w.state.sentSeq, 0, "new session watermark must not be advanced by the old ack");
  assert.equal(w.state.instance_id, "i2");
  assert.deepEqual(w.outboxes, [], "old run was fully acked, so its outbox is gone");
});

test("old-session outbox is delivered after a restart, before the new run, with its own ids", async () => {
  const bodies = [];
  const w = makeWorld(async (u, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; });
  w.state.sentSeq = 1; // events 2,3 unsent when the session ends
  w.start("s2", "i2");
  w.events = [ev(1), ev(2)];
  assert.equal(w.outboxes.length, 1);
  assert.deepEqual(w.outboxes[0].events.map((e) => e.seq), [2, 3]);
  const res = await w.flusher.flush();
  assert.equal(res.ok, true);
  assert.deepEqual(bodies.map((b) => [b.session_id, b.instance_id, b.events.map((e) => e.seq)]), [
    ["s1", "i1", [2, 3]],
    ["s2", "i2", [1, 2]],
  ]);
  assert.deepEqual(w.outboxes, []);
  assert.equal(w.state.sentSeq, 2);
});

test("outbox is kept while delivery fails and dropped only once fully sent", async () => {
  let up = false;
  const w = makeWorld(async () => (up ? { ok: true, status: 200, json: async () => ({ ok: true }) } : { ok: false, status: 503 }));
  w.start("s2", "i2");
  assert.equal(w.outboxes.length, 1);
  await w.flusher.flush();
  assert.equal(w.outboxes.length, 1);
  up = true;
  await w.flusher.flush({ ignoreBackoff: true });
  assert.equal(w.outboxes.length, 0);
});

test("archiveSession skips fully-sent runs and evicts the oldest beyond the cap", () => {
  const run = (n, sent) => ({ session_id: `s${n}`, instance_id: `i${n}`, events: [ev(1), ev(2)], sentSeq: sent });
  assert.deepEqual(archiveSession([], run(1, 2)).outboxes, []);
  let boxes = [];
  let dropped = 0;
  for (let n = 1; n <= 4; n++) {
    const r = archiveSession(boxes, run(n, 0), 3);
    boxes = r.outboxes;
    dropped += r.dropped;
  }
  assert.deepEqual(boxes.map((b) => b.session_id), ["s2", "s3", "s4"]);
  assert.equal(dropped, 2);
});

test("applySent ignores unknown runs and partial acks keep the outbox", () => {
  const state = { session: { session_id: "s2" }, instance_id: "i2", sentSeq: 0 };
  const outboxes = [{ session_id: "s1", instance_id: "i1", events: [ev(1), ev(2)], sentSeq: 0 }];
  const unknown = applySent({ state, outboxes, generation: 1 }, { session_id: "x", instance_id: "y", generation: 1 }, 9);
  assert.equal(unknown.applied, null);
  assert.equal(state.sentSeq, 0);
  const partial = applySent({ state, outboxes, generation: 1 }, { session_id: "s1", instance_id: "i1", generation: 0 }, 1);
  assert.equal(partial.applied, "outbox");
  assert.equal(partial.outboxes[0].sentSeq, 1);
  assert.equal(hasPending(partial.outboxes, null), true);
  // same session_id, different instance_id (restart with an externally supplied id) must not match the live run
  const reuse = applySent({ state, outboxes: [], generation: 1 }, { session_id: "s2", instance_id: "OLD", generation: 0 }, 5);
  assert.equal(reuse.applied, null);
  assert.equal(state.sentSeq, 0);
});
