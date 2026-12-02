// Batch building, POSTing and retry/backoff for the ingest service. fetch is injected for tests.
// Delivery works on "targets" (a session run = session_id + instance_id + its events + sent watermark),
// so events of a previous session run are still delivered after a new session started.

import "./build-config.js";
import "./origins.js";
import { unwrapEnvelope } from "./api.js";

// The local ingest server in a dev build, the SkillBrew ingest server in the shipped one (lib/origins.js).
export const DEFAULT_INGEST_URL = globalThis.SBOrigins.DEFAULT_INGEST_URL;
export const SOURCE = "chrome-ext";
// Statuses meaning "this batch is malformed/too big": never retried as-is, the batch is split instead.
export const REJECT_STATUSES = [400, 413];

export function buildEnvelope(sessionId, instanceId, events, now = new Date()) {
  return { source: SOURCE, session_id: sessionId, instance_id: instanceId, sent_at: now.toISOString(), events };
}

// Exponential backoff: base * 2^(failures-1), capped. `jitter` in [0,1] adds up to that fraction.
export function backoffMs(failures, { base = 1000, max = 60000, jitter = 0, random = Math.random } = {}) {
  if (failures <= 0) return 0;
  const raw = Math.min(max, base * 2 ** (failures - 1));
  return Math.round(raw + raw * jitter * random());
}

export function selectPending(events, sentSeq, maxBatch = 200) {
  return events.filter((e) => e.seq > sentSeq).slice(0, maxBatch);
}

// Returns null when the server accepted every event, else {sent, accepted, duplicates}.
export function analyzeAck(body, sentCount) {
  if (!body || typeof body !== "object") return null;
  const duplicates = Number.isFinite(body.duplicates) ? body.duplicates : 0;
  const accepted = Number.isFinite(body.accepted) ? body.accepted : null;
  if (duplicates > 0 || (accepted !== null && accepted < sentCount)) return { sent: sentCount, accepted, duplicates };
  return null;
}

export async function postBatch({ fetchFn, url, envelope, headers = {}, timeoutMs = 8000 }) {
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(envelope),
      signal: ctrl?.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    let body = null;
    if (typeof res.json === "function") {
      try {
        body = unwrapEnvelope(await res.json());
      } catch {
        body = null;
      }
    }
    // Any 200 is not enough: a Wi-Fi sign-in page or a proxy answers 200 too, and the events would be gone.
    if (body?.ok !== true) return { ok: false, status: res.status, error: "the server did not confirm the batch" };
    return { ok: true, status: res.status, body };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// getTargets() -> [{session_id, instance_id, events, sentSeq}], oldest first.
// onSent(key, seq) -> boolean: advance that target's watermark; false = target no longer known (stale).
//   key = {session_id, instance_id, generation}, generation captured when the flush started.
// onDrop(key, event, res): a single event the server keeps rejecting with 400/413 (it is skipped).
// onAnomaly(info): server reported duplicates or accepted < sent.
// onResponse(body): parsed JSON of every accepted batch response (the server piggybacks lockdown decisions).
export function createFlusher({
  getTargets,
  getGeneration = () => 0,
  onSent,
  onDrop = () => {},
  onAnomaly = () => {},
  onResponse = () => {},
  getUrl,
  headersOf = () => ({}), // (target) -> extra headers for its batches
  fetchFn,
  now = Date.now,
  maxBatch = 200,
  backoff = backoffMs,
}) {
  let failures = 0;
  let nextAttemptAt = 0;
  let inFlight = false;
  let lastError = null;

  async function deliver(target, batch, generation, url) {
    const envelope = buildEnvelope(target.session_id, target.instance_id, batch, new Date(now()));
    const res = await postBatch({ fetchFn, url, envelope, headers: headersOf(target) });
    const key = { session_id: target.session_id, instance_id: target.instance_id, generation };
    if (res.ok) {
      await onResponse(res.body, key);
      const anomaly = analyzeAck(res.body, batch.length);
      if (anomaly) await onAnomaly({ ...key, ...anomaly });
      const applied = (await onSent(key, batch[batch.length - 1].seq)) !== false;
      return { ok: true, sent: batch.length, dropped: 0, applied };
    }
    if (!REJECT_STATUSES.includes(res.status)) return { ok: false, sent: 0, dropped: 0, error: res.error };
    if (batch.length === 1) {
      await onDrop(key, batch[0], res);
      const applied = (await onSent(key, batch[0].seq)) !== false;
      return { ok: true, sent: 0, dropped: 1, applied };
    }
    const mid = Math.ceil(batch.length / 2);
    const first = await deliver(target, batch.slice(0, mid), generation, url);
    if (!first.ok || !first.applied) return first;
    const second = await deliver(target, batch.slice(mid), generation, url);
    return { ...second, sent: first.sent + second.sent, dropped: first.dropped + second.dropped };
  }

  return {
    get status() {
      return { failures, nextAttemptAt, lastError, inFlight };
    },
    async flush({ ignoreBackoff = false } = {}) {
      if (inFlight) return { ok: true, sent: 0, skipped: "in-flight" };
      if (!ignoreBackoff && now() < nextAttemptAt) return { ok: false, sent: 0, skipped: "backoff" };
      inFlight = true;
      let sent = 0;
      let dropped = 0;
      try {
        const generation = await getGeneration();
        const url = await getUrl();
        for (;;) {
          const targets = await getTargets();
          const target = targets.find((t) => t.session_id && t.instance_id && selectPending(t.events, t.sentSeq, 1).length);
          if (!target) return { ok: true, sent, dropped };
          const batch = selectPending(target.events, target.sentSeq, maxBatch);
          const res = await deliver(target, batch, generation, url);
          sent += res.sent;
          dropped += res.dropped;
          if (!res.ok) {
            failures += 1;
            lastError = res.error;
            nextAttemptAt = now() + backoff(failures);
            return { ok: false, sent, dropped, error: res.error, failures };
          }
          failures = 0;
          lastError = null;
          nextAttemptAt = 0;
          // A new session started during this flush: stop; the next flush picks up the new state.
          if (!res.applied || (await getGeneration()) !== generation) return { ok: true, sent, dropped, skipped: "stale" };
        }
      } finally {
        inFlight = false;
      }
    },
  };
}
