// Lockdown lifecycle: start (verify with the server, pin the ingest base, lock the browser), the heartbeat that
// carries the local checks to the server and applies its decision, end, unlock, and restoring state at startup.
import "../build-config.js";
import "../origins.js";
import { FINAL, HB_REJECT_LIMIT, LOCKDOWN_EVENT, MAX_LOCKDOWN_AGE_MS, freshLockdown, isRejection } from "./constants.js";

const SERVER_STATES = ["active", "hold", "suspended", ...FINAL];

// A stored lockdown that can really be continued. Anything less could lock the window with no way to heartbeat or end.
const isUsable = (ls) =>
  globalThis.SBOrigins.isSessionId(ls.session_id) && [ls.token, ls.base, ls.allowed_origin, ls.test_url].every((v) => typeof v === "string" && v !== "") &&
  globalThis.SBOrigins.isAllowedIngestUrl(ls.base) && globalThis.SBOrigins.isAllowedUrl(ls.test_url);

export function createSession(ctx) {
  const { chrome } = ctx;
  const O = globalThis.SBOrigins;
  let starting = null; // in-flight start(): a second start must not overwrite its token and key
  // The client key the server issued to a start that then failed here (a check after verify, recording): the server
  // binds the sitting to it on the first verify, so a retry with the same token must send it, or it is refused forever.
  let issued = null; // { token, client_key }
  let beating = false;

  async function unlock(reason) {
    if (!ctx.ls.active) return;
    ctx.focus.stop();
    const windowId = ctx.ls.window_id;
    const prev = ctx.ls.prev_window_state;
    await ctx.record(LOCKDOWN_EVENT.end, { reason, strikes: ctx.ls.strikes, server_state: ctx.ls.server_state });
    ctx.ls.active = false;
    await ctx.relayState.relay(true);
    await ctx.relayState.persist();
    await chrome.windows.update(windowId, { state: prev }).catch(() => {});
    chrome.power?.releaseKeepAwake?.();
    const ls = ctx.ls;
    ctx.ls = { ...freshLockdown(), session_id: ls.session_id, server_state: ls.server_state, action: ls.action, strikes: ls.strikes, message: ls.message };
    await ctx.relayState.persist();
    // The state as it was before the reset (policy, server state, ingest base and client key) for what follows the
    // sitting: the final drain stays authenticated and the post-sitting teardown checks the confirmed end.
    await ctx.onUnlocked(reason, ls);
  }

  // Applies the server's decision ({state, strikes, action|decision, message}) and relays it to the test page.
  async function applyDecision(d) {
    const ls = ctx.ls;
    if (!ls.active || !d) return;
    if (d.state !== undefined && !SERVER_STATES.includes(d.state)) return; // not a decision this app knows
    ls.server_state = d.state ?? ls.server_state;
    ls.strikes = Number.isFinite(d.strikes) ? d.strikes : ls.strikes;
    ls.action = d.action ?? d.decision ?? ls.action;
    ls.message = d.message ?? "";
    await ctx.relayState.persist();
    await ctx.relayState.relay();
    if (FINAL.includes(ls.server_state)) await unlock(ls.server_state === "ended" ? "ended" : "terminated");
  }

  async function start(args) {
    if (starting) return starting.token === args?.token ? starting.promise : { ok: false, error: "lockdown start in progress" };
    const promise = startOnce(args);
    starting = { token: args?.token, promise };
    try {
      return await promise;
    } finally {
      starting = null;
    }
  }

  async function startOnce({ token, sender }) {
    const { post } = ctx.transport;
    if (ctx.ls.active) return ctx.ls.token === token ? { ok: true, ...ctx.relayState.publicState() } : { ok: false, error: "lockdown already active" };
    const tabId = sender?.tab?.id;
    const windowId = sender?.tab?.windowId;
    const origin = sender?.origin ?? (sender?.url ? new URL(sender.url).origin : null);
    if (tabId == null || windowId == null || !origin) return { ok: false, error: "lockdown must be started from a tab" };
    // Without "Allow in Incognito" Chrome hides incognito windows from the extension: they could not be closed or seen.
    const incognito = await chrome.extension?.isAllowedIncognitoAccess?.().catch(() => null);
    if (incognito === false) return { ok: false, error: "incognito_access_required" };
    const base = await ctx.getBaseUrl(origin); // the server of the site the test page is on
    // The base is pinned for the whole sitting (strikes, heartbeats, the client key go there): never a host the build
    // does not trust, whatever Options says.
    if (!O.isAllowedIngestUrl(base)) return { ok: false, error: "ingest server not allowed in this build" };
    const kept = issued?.token === token ? issued.client_key : null;
    ctx.ls = { ...freshLockdown(), base, token, client_key: kept };
    const verified = await post("verify", ctx.transport.withKey({ token }));
    if (!verified.ok) {
      ctx.ls = freshLockdown();
      return { ok: false, error: verified.body?.error || `verify failed (${verified.status})` };
    }
    const v = verified.body;
    // The server issues the key once, on the first verify; a retry gets none back and keeps the one it sent.
    const clientKey = typeof v.client_key === "string" ? v.client_key : kept;
    if (clientKey) issued = { token, client_key: clientKey };
    if (!O.isSessionId(v.session_id) || (v.allowed_origin && v.allowed_origin !== origin) || FINAL.includes(v.state)) {
      ctx.ls = freshLockdown();
      return { ok: false, error: FINAL.includes(v.state) ? `session is ${v.state}` : "token not valid for this page" };
    }
    // The key is set before recording starts so the first batches (SESSION_START, snapshots) already carry it;
    // without it the server stores them as unauthenticated.
    ctx.ls.client_key = clientKey;
    try {
      await ctx.beginRecording(v.session_id);
    } catch (err) {
      ctx.ls = freshLockdown();
      throw err;
    }
    const win = await chrome.windows.get(windowId).catch(() => null);
    ctx.ls = {
      ...ctx.ls,
      active: true,
      session_id: v.session_id,
      allowed_origin: origin,
      test_tab_id: tabId,
      window_id: windowId,
      test_url: sender.tab.url || sender.url,
      prev_window_state: win?.state && win.state !== "fullscreen" ? win.state : "normal",
      server_state: v.state,
      action: v.action ?? "none",
      strikes: v.strikes ?? 0,
      started_at: ctx.now(),
      policy: v.policy ?? null,
    };
    await ctx.windows.closeEverythingElse();
    await ctx.windows.enforceFullscreen();
    chrome.power?.requestKeepAwake?.("display");
    await ctx.record(LOCKDOWN_EVENT.start, { session_id: ctx.ls.session_id, allowed_origin: origin, test_tab_id: tabId, window_id: windowId });
    await ctx.integrity.checkDisplays().catch(() => {});
    if (ctx.ls.policy?.audit_extensions) await ctx.integrity.flagExtensions().catch(() => {});
    await ctx.relayState.persist();
    await ctx.relayState.relay();
    return { ok: true, ...ctx.relayState.publicState() };
  }

  // "End test": the server sets `ended`; only then does the extension unlock.
  async function end({ token }) {
    if (!ctx.ls.active) return { ok: false, error: "no active lockdown" };
    if (token !== ctx.ls.token) return { ok: false, error: "bad token" };
    const res = await ctx.transport.post("end", ctx.transport.withKey({ token }));
    if (!res.ok) return { ok: false, error: res.body?.error || `end failed (${res.status})` };
    await applyDecision(res.body);
    return { ok: true, ...ctx.relayState.publicState() };
  }

  // The sitting's app / agent keys again, for a test page that lost them (reopened as a new tab). Only the extension
  // can ask: the server re-issues them against this extension's client key.
  async function sourceKeys(sessionId) {
    if (!ctx.ls.active || ctx.ls.session_id !== sessionId) return { ok: false, error: "no active lockdown for this session" };
    const res = await ctx.transport.post("sourceKeys", ctx.transport.withKey({ token: ctx.ls.token }));
    if (!res.ok || !res.body?.app_key || !res.body?.agent_key) return { ok: false, error: res.body?.error || `source keys failed (${res.status})` };
    return { ok: true, app_key: res.body.app_key, agent_key: res.body.agent_key };
  }

  // The interval and the keep-alive alarm both tick: two overlapping beats would count one moment twice towards the
  // CONFIRM_BEATS of a panel / missing-guard strike.
  async function heartbeat() {
    if (!ctx.ls.active) return null;
    if (beating) return { ok: true, skipped: "in-flight" };
    beating = true;
    try {
      return await beat();
    } finally {
      beating = false;
    }
  }

  async function beat() {
    // A local check that throws (storage full, a Chrome API rejecting) must not stop the heartbeat itself: a missed
    // beat is what suspends an honest candidate's sitting.
    const guarded = (fn) => fn().catch((err) => console.warn("[sb] lockdown check failed", err));
    await guarded(ctx.focus.checkFocusGrace);
    await guarded(ctx.windows.checkFullscreen);
    // The server holds the sitting while a second screen (or mirroring) is connected and resumes it once removed.
    const list = await chrome.system?.display?.getInfo?.().catch(() => null);
    const displays = Array.isArray(list) ? { count: list.length, mirroring: list.some((d) => d.mirroringSourceId) } : undefined;
    await guarded(ctx.windows.checkTestTab);
    await guarded(ctx.integrity.checkPageIntegrity);
    const { post, withKey } = ctx.transport;
    const res = await post("heartbeat", withKey({ token: ctx.ls.token, test_tab: ctx.ls.test_tab_id != null, ...(displays && { displays }) }));
    const ls = ctx.ls;
    if (!res.ok) {
      ls.hb_failures += 1;
      ls.hb_rejections = isRejection(res.status) ? (ls.hb_rejections ?? 0) + 1 : 0;
      if (ls.hb_rejections >= HB_REJECT_LIMIT) {
        await unlock("server_rejected");
        return { ok: false, status: res.status, unlocked: true };
      }
      return { ok: false, status: res.status };
    }
    ls.hb_failures = 0;
    ls.hb_rejections = 0;
    await applyDecision(res.body);
    return { ok: true };
  }

  async function init() {
    const stored = await ctx.load();
    if (stored?.active === true) ctx.ls = { ...freshLockdown(), ...stored };
    // A lockdown without a token can never heartbeat or end, and a very old one is a leftover: either would keep
    // closing every window. Drop it.
    const ls = ctx.ls;
    if (ls.active && (!isUsable(ls) || (Number.isFinite(ls.started_at) && ctx.now() - ls.started_at > MAX_LOCKDOWN_AGE_MS))) {
      ctx.ls = freshLockdown();
      await ctx.relayState.persist();
    }
    // After a browser crash or restart the stored tab id is stale; adopt the restored tab instead of closing it.
    if (ctx.ls.active) {
      await ctx.windows.checkTestTab().catch(() => {});
      chrome.power?.requestKeepAwake?.("display");
    }
    return ctx.ls.active;
  }

  return { start, end, sourceKeys, heartbeat, applyDecision, unlock, init };
}
