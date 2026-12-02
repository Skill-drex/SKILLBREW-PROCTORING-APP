// Per-session-run outboxes. Pure functions over plain data.
// A session run is identified by (session_id, instance_id). When a new session starts, the unsent
// events of the previous run are archived into an outbox that keeps being flushed until fully sent.

const sameRun = (a, b) => a.session_id === b.session_id && a.instance_id === b.instance_id;

// Returns {outboxes, dropped}. Oldest outboxes beyond maxOutboxes are evicted (dropped = their unsent events).
export function archiveSession(outboxes, run, maxOutboxes = 10) {
  const unsent = (run.events || []).filter((e) => e.seq > run.sentSeq);
  if (!run.session_id || !run.instance_id || !unsent.length) return { outboxes, dropped: 0 };
  let next = [...outboxes, { session_id: run.session_id, instance_id: run.instance_id, ...(run.ingest_url && { ingest_url: run.ingest_url }), ...(run.client_key && { client_key: run.client_key }), events: unsent, sentSeq: run.sentSeq }];
  let dropped = 0;
  while (next.length > maxOutboxes) {
    dropped += next[0].events.filter((e) => e.seq > next[0].sentSeq).length;
    next = next.slice(1);
  }
  return { outboxes: next, dropped };
}

// Delivery targets, oldest first: outboxes, then the live session run.
export function listTargets(outboxes, current) {
  return current?.session_id && current?.instance_id ? [...outboxes, current] : [...outboxes];
}

export const hasPending = (outboxes, current) =>
  listTargets(outboxes, current).some((t) => t.events.some((e) => e.seq > t.sentSeq));

// ctx = {state, outboxes, generation} where state = {session:{session_id}, instance_id, sentSeq}.
// key = {session_id, instance_id, generation} captured when the flush started.
// Mutates state.sentSeq only if key still names the live run AND the generation is unchanged.
// Otherwise the ack is applied to the matching outbox (removed once fully sent), or ignored if unknown.
// Returns {applied: "current" | "outbox" | null, outboxes}.
export function applySent(ctx, key, seq) {
  const { state, outboxes, generation } = ctx;
  const live = { session_id: state.session?.session_id, instance_id: state.instance_id };
  if (sameRun(key, live) && key.generation === generation) {
    if (seq > state.sentSeq) state.sentSeq = seq;
    return { applied: "current", outboxes };
  }
  const i = outboxes.findIndex((o) => sameRun(o, key));
  if (i < 0) return { applied: null, outboxes };
  const box = { ...outboxes[i], sentSeq: Math.max(outboxes[i].sentSeq, seq) };
  const next = outboxes.slice();
  if (box.events.every((e) => e.seq <= box.sentSeq)) next.splice(i, 1);
  else next[i] = box;
  return { applied: "outbox", outboxes: next };
}
