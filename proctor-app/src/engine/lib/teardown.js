// After the sitting: send everything, then have the app remove itself. Only after the server confirmed the end.
//   1. drain      every recorded event (the last strikes, SESSION_STOP) acknowledged by ingest, up to DRAIN_MAX_MS
//   2. agent      POST /uninstall to the desktop app, 409s retried (lib/agent.js requestUninstall)
//   3. event      agent_uninstall_requested {status, ...} recorded and drained to ingest before the extension goes
//   4. setUninstallURL(UNINSTALL_URL) so Chrome opens "sitting complete, tools removed" after the removal
//   5. chrome.management.uninstallSelf({showConfirmDialog: false})
// Guard rails (teardownBlocker): never in a dev build unless DEV_SELF_UNINSTALL; not when the lockdown policy says
// remove_tools_after_sitting: false; never while a lockdown is active; only for an end the server confirmed (the
// unlock reason is "ended" / "terminated" AND the server state is final: a crash, a restart, a dropped stale lockdown
// or a heartbeat rejection never qualifies). Every sitting's end counts: one failed removal must not keep the app.
// Everything is injected (chrome, the drain, the agent client, recording, the marker store), so it runs under node.
import { FINAL } from "./lockdown/constants.js";

export const DRAIN_MAX_MS = 30000;
export const DRAIN_RETRY_MS = 1000;
export const CONFIRMED_REASONS = Object.freeze(["ended", "terminated"]);
export const MAX_RUNS = 2; // the first run plus one resume after a worker restart mid-teardown
export const EVENT = "agent_uninstall_requested";

/** Why the teardown must not run (a string), or null when it may. */
export function teardownBlocker({ dev, devSelfUninstall, reason, prev, lockdownActive }) {
  if (dev && devSelfUninstall !== true) return "dev_build";
  if (prev?.policy?.remove_tools_after_sitting === false) return "policy_disabled";
  if (lockdownActive) return "mid_sitting";
  if (!CONFIRMED_REASONS.includes(reason) || !FINAL.includes(prev?.server_state)) return "unconfirmed_end";
  return null;
}

/**
 * Flushes until nothing is pending or maxMs passed. -> true when everything recorded was acknowledged.
 * hasPending() -> bool; flush() -> Promise (lib/sender.js flusher via background.js flush).
 */
export async function drainOutbox({ hasPending, flush, sleep, now = Date.now, maxMs = DRAIN_MAX_MS, retryMs = DRAIN_RETRY_MS }) {
  const deadline = now() + maxMs;
  for (;;) {
    if (!hasPending()) return true;
    await Promise.resolve()
      .then(flush)
      .catch(() => {});
    if (!hasPending()) return true;
    if (now() + retryMs > deadline) return false;
    await sleep(retryMs);
  }
}

// The uninstall page URL with the outcome (no session id or other identifier in it).
export function uninstallPageUrl(base, agentStatus) {
  try {
    const u = new URL(base);
    if (u.protocol !== "https:") return null;
    u.searchParams.set("agent", String(agentStatus ?? "unknown"));
    return u.toString();
  } catch {
    return null;
  }
}

// A stored marker removes the app only when it says what run() wrote: a confirmed end, in progress.
const isMarker = (m) => !!m && typeof m === "object" && ["drain", "agent", "self"].includes(m.phase) && CONFIRMED_REASONS.includes(m.reason) && FINAL.includes(m.server_state);

export function createTeardown({ chrome, dev, devSelfUninstall, uninstallUrl, isLockdownActive, loadMarker, saveMarker, drain, agent, record, now = Date.now, log = () => {} }) {
  let running = null;

  async function proceed(marker) {
    const drained = await drain(marker.auth);
    // The next test may have started meanwhile: it needs the system checks, and its own end removes the app.
    if (isLockdownActive()) {
      await saveMarker(null);
      return { ok: false, skipped: "mid_sitting" };
    }
    await saveMarker({ ...marker, phase: "agent", drained });
    const res = await agent.requestUninstall().catch((err) => ({ status: "error", http_status: null, reason: String(err?.message || err), attempts: 0 }));
    await record(EVENT, { status: res.status, http_status: res.http_status ?? null, reason: res.reason ?? null, attempts: res.attempts ?? 0, drained, session_id: marker.session_id });
    const eventSent = await drain(marker.auth);
    return removeSelf(marker, { drained, agent: res.status, event_sent: eventSent });
  }

  async function removeSelf(marker, outcome) {
    await saveMarker({ ...marker, auth: null, phase: "self", ...outcome });
    const url = uninstallPageUrl(typeof uninstallUrl === "function" ? uninstallUrl(marker) : uninstallUrl, outcome.agent);
    if (url) await Promise.resolve(chrome.runtime.setUninstallURL?.(url)).catch((err) => log("setUninstallURL failed", err));
    try {
      await chrome.management.uninstallSelf({ showConfirmDialog: false });
    } catch (err) {
      log("uninstallSelf failed", err);
      return { ok: false, error: "uninstall_self_failed", agent: outcome.agent };
    }
    // Only now: the app has saved that it must be removed (main.mjs). Until then a restart runs this again.
    await saveMarker({ ...marker, auth: null, phase: "done", ...outcome, done_at: now() });
    return { ok: true, ...outcome };
  }

  // Called with the unlock reason and the lockdown state as it was just before the unlock (lib/lockdown/session.js).
  async function run(reason, prev) {
    if (running) return running;
    running = (async () => {
      const blocked = teardownBlocker({ dev, devSelfUninstall, reason, prev, lockdownActive: isLockdownActive() });
      if (blocked) return { ok: false, skipped: blocked };
      const m = {
        session_id: prev.session_id ?? null,
        reason,
        server_state: prev.server_state,
        started_at: now(),
        runs: 1,
        phase: "drain",
        base: prev.base ?? null,
        // the sitting's ingest base and client key: the drain after the unlock still sends authenticated batches
        auth: prev.base && prev.client_key ? { base: prev.base, client_key: prev.client_key } : null,
      };
      await saveMarker(m);
      return proceed(m);
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  // Worker start: a teardown the worker was killed in the middle of is finished (once more at most).
  async function resume() {
    const marker = await loadMarker();
    if (!isMarker(marker)) return null;
    if (dev && devSelfUninstall !== true) return { ok: false, skipped: "dev_build" };
    if (isLockdownActive()) return { ok: false, skipped: "mid_sitting" };
    // Interrupted again and again: stop trying to send, but the app still has to go.
    if ((marker.runs ?? 1) >= MAX_RUNS) return removeSelf(marker, { drained: false, agent: marker.agent ?? "unknown", event_sent: false });
    const m = { ...marker, runs: (marker.runs ?? 1) + 1 };
    await saveMarker(m);
    return proceed(m);
  }

  return { run, resume };
}
