// Checks on the test page and the machine, each flagged or a strike once per episode: displays, other extensions,
// site access, the content-script guard answering, side panels / docked DevTools, and the guard's own reports.
import { CONFIRM_BEATS, DEVTOOLS_VIA, FINAL, LOCKDOWN_EVENT, MAX_SHORTCUT_EVENTS, PANEL_MIN_PX, SIGNAL_SOURCES } from "./constants.js";
import "../shortcuts.js";

const isSafeCombo = (c) => globalThis.SBShortcuts.isSafeCombo(c);

export function createIntegrity(ctx) {
  const { chrome } = ctx;

  async function checkDisplays() {
    const list = await chrome.system?.display?.getInfo?.().catch(() => null);
    if (!list || list.length < 2) {
      if (ctx.ls.notice) ctx.ls.notice = "";
      return;
    }
    ctx.ls.notice = `${list.length} displays detected. Use a single display for this test.`;
    await ctx.record(LOCKDOWN_EVENT.multiDisplay, { flagged: true, count: list.length, mirroring: list.some((d) => d.mirroringSourceId) });
  }

  // Other enabled extensions that look like remote-access / capture / AI tools. Flag only.
  async function flagExtensions() {
    const all = (await chrome.management?.getAll?.()) ?? [];
    for (const e of ctx.auditExtensions(all, { ownId: chrome.runtime?.id, allowIds: ctx.ls.policy.extension_allow_ids })) {
      await ctx.record(LOCKDOWN_EVENT.extensionFlagged, { flagged: true, extension_id: e.id, name: e.name, reasons: e.reasons, permissions: e.permissions });
    }
  }

  // Heartbeat checks on the test page itself, each a strike once per episode:
  // - panel_open: DevTools (docked), a side panel, Gemini in Chrome or Lens shrinks the fullscreen page;
  // - guard_missing: the content script stopped answering (site access switched off, scripts blocked for the site);
  // - site_access_removed: the extension lost host access to the test origin.
  async function checkPageIntegrity() {
    const ls = ctx.ls;
    if (ls.test_tab_id == null || FINAL.includes(ls.server_state)) return;
    const access = await chrome.permissions?.contains?.({ origins: [`${ls.allowed_origin}/*`] }).catch(() => null);
    if (access === false && !ls.access_struck) {
      ls.access_struck = true;
      await ctx.record(LOCKDOWN_EVENT.siteAccessRemoved, { flagged: true, severity: "high", via: "heartbeat" });
    } else if (access === true) ls.access_struck = false;

    const zoom = (await chrome.tabs.getZoom?.(ls.test_tab_id).catch(() => null)) || 1;
    const view = await chrome.tabs.sendMessage(ls.test_tab_id, { type: "sb:viewport", zoom }).catch(() => null);
    if (!view?.ok) {
      ls.guard_misses += 1;
      if (ls.guard_misses >= CONFIRM_BEATS && !ls.guard_struck) {
        ls.guard_struck = true;
        await ctx.record(LOCKDOWN_EVENT.guardMissing, { flagged: true, severity: "high", misses: ls.guard_misses });
      }
      return;
    }
    ls.guard_misses = 0;
    ls.guard_struck = false;
    const win = await chrome.windows.get(ls.window_id).catch(() => null);
    if (win?.state !== "fullscreen" || !Number.isFinite(view.w) || !Number.isFinite(view.h)) return;
    const missingW = win.width - view.w * zoom;
    const missingH = win.height - view.h * zoom;
    // A fullscreen browser window (F11) may keep its toolbar above the page; only a panel takes away width.
    const open = missingW > PANEL_MIN_PX || (!win.toolbars && missingH > PANEL_MIN_PX);
    ls.panel_beats = open ? ls.panel_beats + 1 : 0;
    if (!open) ls.panel_struck = false;
    else if (ls.panel_beats >= CONFIRM_BEATS && !ls.panel_struck) {
      ls.panel_struck = true;
      await ctx.record(LOCKDOWN_EVENT.panelOpen, { flagged: true, severity: "high", missing_w: Math.round(missingW), missing_h: Math.round(missingH), zoom });
    }
  }

  // Site access for the test origin revoked from the extension's menu (or chrome://extensions).
  async function onPermissionsRemoved(perms) {
    const ls = ctx.ls;
    if (!ls.active) return;
    const origins = perms?.origins ?? [];
    const hit = origins.some((o) => o === "<all_urls>" || o.startsWith(`${ls.allowed_origin}`) || o === "*://*/*");
    if (!hit || ls.access_struck) return;
    ls.access_struck = true;
    await ctx.relayState.persist();
    await ctx.record(LOCKDOWN_EVENT.siteAccessRemoved, { flagged: true, severity: "high", via: "event", origins: origins.slice(0, 5) });
  }

  // Another extension installed or switched on mid-test is audited like the ones present at the start.
  async function onExtensionChanged() {
    if (!ctx.ls.active || !ctx.ls.policy?.audit_extensions) return;
    await flagExtensions().catch(() => {});
  }

  async function onDisplayChanged() {
    if (!ctx.ls.active) return;
    await checkDisplays();
    await ctx.relayState.persist();
    await ctx.relayState.relay();
  }

  // Signals from the content-script guard on the test tab. Everything is validated: the page world is untrusted.
  async function onPageSignal(kind, data, sender) {
    const ls = ctx.ls;
    if (!ls.active || sender?.tab?.id !== ls.test_tab_id) return { ok: false };
    if (kind === "shortcut_blocked") {
      if (!isSafeCombo(data?.combo) || !SIGNAL_SOURCES.includes(data.source)) return { ok: false };
      ls.shortcut_count += 1;
      if (ls.shortcut_count <= MAX_SHORTCUT_EVENTS) await ctx.record(LOCKDOWN_EVENT.shortcutBlocked, { combo: data.combo, source: data.source, count: ls.shortcut_count });
      return { ok: true };
    }
    if (kind === "devtools_open" && DEVTOOLS_VIA.includes(data?.via)) {
      await ctx.record(LOCKDOWN_EVENT.devtoolsOpen, { flagged: true, via: data.via });
      return { ok: true };
    }
    if (kind === "page_fullscreen_exit") {
      await ctx.record(LOCKDOWN_EVENT.pageFullscreenExit, { flagged: true, ...(ctx.strikes.isDuplicateFullscreenExit() && { no_strike: true }) });
      return { ok: true };
    }
    // File picker / permission prompt of the test page itself: top frame only (content.js), never an iframe.
    if ((kind === "dialog_open" || kind === "dialog_closed") && sender.frameId === 0) return ctx.focus.onDialogSignal(kind, data);
    return { ok: false };
  }

  // Reports from the test page itself (externally_connectable): the outcome of Keyboard Lock / fullscreen requests.
  async function onPageReport(msg, sender) {
    const ls = ctx.ls;
    if (!ls.active || sender?.tab?.id !== ls.test_tab_id || (sender.origin ?? null) !== ls.allowed_origin) return { ok: false };
    if (msg?.kind !== "keyboard_lock" || typeof msg.ok !== "boolean") return { ok: false };
    const error = typeof msg.error === "string" ? msg.error.replace(/[^\w .:-]/g, "").slice(0, 80) : "";
    await ctx.record(LOCKDOWN_EVENT.keyboardLock, { ok: msg.ok, error, fullscreen: msg.fullscreen === true });
    return { ok: true };
  }

  return { checkDisplays, flagExtensions, checkPageIntegrity, onPermissionsRemoved, onExtensionChanged, onDisplayChanged, onPageSignal, onPageReport };
}
