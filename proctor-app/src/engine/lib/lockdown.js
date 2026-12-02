// Lockdown mode controller. Enforces what Chrome lets an extension enforce (fullscreen, no new tabs/windows,
// no navigating the test tab away) and reports everything to the ingest server, which owns the strike policy.
// Page-level restrictions (shortcuts, clipboard, context menu ...) run in content.js / lib/guard.js from the policy this
// controller relays; the guard reports back through onPageSignal. All chrome APIs and I/O are injected, so the
// handlers are testable with mocks. State is persisted through `save`, so it survives service-worker restarts.
//
// This file only composes the parts (lib/lockdown/*.js), which share one context object `ctx`:
//   ctx.ls          the persisted lockdown state (replaced wholesale on start / unlock)
//   relay.js        persistence + what the test page is told        -> ctx.relayState
//   transport.js    POSTs to /lockdown/*                            -> ctx.transport
//   strikes.js      one user action = one strike (no_strike dedup)  -> ctx.strikes
//   windows.js      fullscreen, tab / window / navigation blocking  -> ctx.windows
//   focus.js        focus pull-back, grace strike, dialog exemption -> ctx.focus
//   integrity.js    displays, extensions, page checks, guard reports -> ctx.integrity
//   session.js      start / heartbeat / end / unlock / init         -> ctx.session
import { freshLockdown } from "./lockdown/constants.js";
import { createRelay } from "./lockdown/relay.js";
import { createTransport } from "./lockdown/transport.js";
import { createStrikes } from "./lockdown/strikes.js";
import { createWindowEnforcement } from "./lockdown/windows.js";
import { createFocus } from "./lockdown/focus.js";
import { createIntegrity } from "./lockdown/integrity.js";
import { createSession } from "./lockdown/session.js";

export * from "./lockdown/constants.js";

export function createLockdown({ auditExtensions = () => [], chrome, record, fetchFn, load, save, getBaseUrl, beginRecording, onUnlocked = async () => {}, now = Date.now, timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) } }) {
  const ctx = { auditExtensions, chrome, record, fetchFn, load, save, getBaseUrl, beginRecording, onUnlocked, now, timers, ls: freshLockdown() };
  ctx.relayState = createRelay(ctx);
  ctx.transport = createTransport(ctx);
  ctx.strikes = createStrikes(ctx);
  ctx.windows = createWindowEnforcement(ctx);
  ctx.focus = createFocus(ctx);
  ctx.integrity = createIntegrity(ctx);
  ctx.session = createSession(ctx);
  const { relayState, windows, focus, integrity, session } = ctx;

  return {
    isActive: () => ctx.ls.active,
    publicState: relayState.publicState,
    get state() {
      return ctx.ls;
    },
    init: session.init,
    start: session.start,
    end: session.end,
    sourceKeys: session.sourceKeys,
    heartbeat: session.heartbeat,
    applyDecision: session.applyDecision,
    relay: relayState.relay,
    pageState: relayState.pageState,
    onBoundsChanged: (w) => windows.onBoundsChanged(w),
    onTabCreated: windows.onTabCreated,
    onTabRemoved: windows.onTabRemoved,
    onTabReplaced: windows.onTabReplaced,
    onWindowCreated: windows.onWindowCreated,
    onBeforeNavigate: windows.onBeforeNavigate,
    onNavCommitted: windows.onNavCommitted,
    onTabActivated: windows.onTabActivated,
    onFocusChanged: focus.onFocusChanged,
    pullBack: focus.pullBack,
    checkFocusGrace: focus.checkFocusGrace,
    onDisplayChanged: integrity.onDisplayChanged,
    onPageSignal: integrity.onPageSignal,
    onPageReport: integrity.onPageReport,
    onPermissionsRemoved: integrity.onPermissionsRemoved,
    onExtensionChanged: integrity.onExtensionChanged,
    checkPageIntegrity: integrity.checkPageIntegrity,
  };
}
