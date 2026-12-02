// Tab / window / navigation enforcement: fullscreen, no other tabs or windows, no navigating the test tab away,
// and adopting the test tab again after it was lost (crash restore, Cmd+Shift+T).
import { redactUrl } from "../events.js";
import { ADOPT_GRACE_MS, LOCKDOWN_EVENT, MAX_REVERT_ATTEMPTS, SPLIT_FRACTION, WINDOW_TAB_DEDUP_MS } from "./constants.js";

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

export function createWindowEnforcement(ctx) {
  const { chrome } = ctx;
  const blockedWindows = new Set();
  const blockedTabAt = new Map(); // window id -> time of its last blocked tab

  const enforceFullscreen = () => chrome.windows.update(ctx.ls.window_id, { state: "fullscreen" }).catch(() => {});

  // macOS Split View (and window tiling) keeps the window in the "fullscreen" state but shares the screen: the
  // window is then clearly narrower or shorter than the display it is on.
  async function isSplitScreen(w) {
    if (w?.state !== "fullscreen" || !Number.isFinite(w.width) || !Number.isFinite(w.height)) return false;
    const displays = (await chrome.system?.display?.getInfo?.().catch(() => null)) ?? [];
    const cx = (w.left ?? 0) + w.width / 2;
    const cy = (w.top ?? 0) + w.height / 2;
    const d = displays.find((x) => x.bounds && cx >= x.bounds.left && cx < x.bounds.left + x.bounds.width && cy >= x.bounds.top && cy < x.bounds.top + x.bounds.height) ?? displays[0];
    if (!d?.bounds) return false;
    return w.width < d.bounds.width * SPLIT_FRACTION || w.height < d.bounds.height * SPLIT_FRACTION;
  }

  // Leaving Split View needs a real state change: back to a normal window, then fullscreen on its own Space.
  async function restoreFullscreen() {
    await chrome.windows.update(ctx.ls.window_id, { state: "normal" }).catch(() => {});
    await chrome.windows.update(ctx.ls.window_id, { state: "fullscreen", focused: true }).catch(() => {});
  }

  // One fullscreen exit episode is recorded once. A Chrome bounds event (a user action) is always recorded, its
  // duplicates marked no_strike; the polling paths (focus pull-back several times a second, the heartbeat) only record
  // when no exit is open yet, so a window that cannot be put back does not log an exit (or strike) per poll.
  async function recordFullscreenExit(payload, polled) {
    if (polled && ctx.ls.fs_exit_open) return;
    ctx.ls.fs_exit_open = true;
    await ctx.record(LOCKDOWN_EVENT.fullscreenExit, { flagged: true, ...payload, ...(ctx.strikes.isDuplicateFullscreenExit() && { no_strike: true }) });
  }

  // `polled`: called from pullBack / the heartbeat rather than from chrome.windows.onBoundsChanged.
  async function onBoundsChanged(w, { polled = false } = {}) {
    if (!ctx.ls.active || w?.id !== ctx.ls.window_id) return;
    if (w.state === "fullscreen") {
      if (!(await isSplitScreen(w))) {
        ctx.ls.fs_exit_open = false;
        return;
      }
      await restoreFullscreen();
      await recordFullscreenExit({ window_id: w.id, state: "split_screen", width: w.width, height: w.height }, polled);
      return;
    }
    if (w.state === "minimized") await restoreFullscreen();
    else await enforceFullscreen();
    await recordFullscreenExit({ window_id: w.id, state: w.state }, polled);
  }

  async function checkFullscreen() {
    const w = await chrome.windows.get(ctx.ls.window_id).catch(() => null);
    if (w) await onBoundsChanged(w, { polled: true });
  }

  function isAllowedUrl(url) {
    try {
      return new URL(url).origin === ctx.ls.allowed_origin;
    } catch {
      return false;
    }
  }

  // Tabs and windows opened before the test would otherwise stay one click away (the tab strip shows on hover in
  // fullscreen, a Picture-in-Picture video keeps floating). The gate tells the candidate this happens.
  async function closeEverythingElse() {
    const tabs = (await chrome.tabs.query({}).catch(() => [])) ?? [];
    const others = tabs.filter((t) => t.id !== ctx.ls.test_tab_id);
    const hosts = [...new Set(others.map((t) => hostOf(t.url || t.pendingUrl)).filter(Boolean))].slice(0, 30);
    for (const t of others) await chrome.tabs.remove(t.id).catch(() => {});
    const wins = (await chrome.windows.getAll({}).catch(() => [])) ?? [];
    const otherWins = wins.filter((w) => w.id !== ctx.ls.window_id);
    for (const w of otherWins) await chrome.windows.remove(w.id).catch(() => {});
    if (others.length || otherWins.length) await ctx.record(LOCKDOWN_EVENT.preLockdownClosed, { tabs: others.length, windows: otherWins.length, hosts });
  }

  // A test tab id that no longer exists (browser crash, restart) means the tab must be adopted again.
  async function checkTestTab() {
    if (ctx.ls.test_tab_id == null) return;
    const tab = await chrome.tabs.get(ctx.ls.test_tab_id).catch(() => null);
    if (!tab) await loseTestTab();
  }

  async function loseTestTab() {
    const tabId = ctx.ls.test_tab_id;
    ctx.ls.test_tab_id = null;
    await ctx.relayState.persist();
    await ctx.record(LOCKDOWN_EVENT.testTabClosed, { flagged: true, tab_id: tabId });
  }

  // The first tab that appears while the test tab is gone becomes the test tab (sent to the test URL if needed).
  async function adoptTab(tab) {
    const ls = ctx.ls;
    ls.test_tab_id = tab.id;
    ls.window_id = tab.windowId;
    ls.adopted_at = ctx.now();
    const url = tab.pendingUrl || tab.url || "";
    if (!isAllowedUrl(url)) await chrome.tabs.update(tab.id, { url: ls.test_url }).catch(() => {});
    await enforceFullscreen();
    await ctx.relayState.persist();
    await ctx.record(LOCKDOWN_EVENT.testTabAdopted, { tab_id: tab.id, window_id: tab.windowId, url_was_test: isAllowedUrl(url) });
    ctx.relayState.forget();
    await ctx.relayState.relay();
  }

  // Bringing any other tab of the window forward (the hover tab strip in fullscreen): back to the test tab, one strike.
  // A tab that was just blocked (and activated on creation) already cost its strike.
  async function onTabActivated({ tabId } = {}) {
    const ls = ctx.ls;
    if (!ls.active || ls.test_tab_id == null || tabId === ls.test_tab_id) return;
    const noStrike = ctx.strikes.recentBlock() || ctx.strikes.within(ls.adopted_at, ADOPT_GRACE_MS);
    await chrome.tabs.update(ls.test_tab_id, { active: true }).catch(() => {});
    await ctx.record(LOCKDOWN_EVENT.tabSwitch, { flagged: true, tab_id: tabId, ...(noStrike && { no_strike: true }) });
  }

  async function onTabCreated(tab) {
    const ls = ctx.ls;
    if (!ls.active || tab?.id === ls.test_tab_id) return;
    if (ls.test_tab_id == null) return adoptTab(tab);
    const url = redactUrl(tab.pendingUrl || tab.url || "");
    if (ctx.strikes.within(ls.adopted_at, ADOPT_GRACE_MS)) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      await ctx.record(LOCKDOWN_EVENT.tabBlocked, { flagged: true, tab_id: tab.id, url, no_strike: true, restore: true });
      return;
    }
    // Decided before the first await: the window / fullscreen events of the same Ctrl+T run while this one waits.
    const windowAlreadyBlocked = blockedWindows.has(tab.windowId);
    if (!windowAlreadyBlocked) blockedTabAt.set(tab.windowId, ctx.now());
    const noStrike = ctx.strikes.blockNoStrike(windowAlreadyBlocked);
    await chrome.tabs.remove(tab.id).catch(() => {});
    await ctx.record(LOCKDOWN_EVENT.tabBlocked, { flagged: true, tab_id: tab.id, url, ...(noStrike && { no_strike: true }) });
  }

  async function onWindowCreated(w) {
    const ls = ctx.ls;
    if (!ls.active || w?.id === ls.window_id) return;
    // While the test tab is gone the new window may be the one bringing it back: its first tab is adopted instead.
    if (ls.test_tab_id == null) return;
    blockedWindows.add(w.id);
    const tabAt = blockedTabAt.get(w.id);
    blockedTabAt.delete(w.id);
    const noStrike = ctx.strikes.blockNoStrike(ctx.strikes.within(tabAt, WINDOW_TAB_DEDUP_MS));
    await chrome.windows.remove(w.id).catch(() => {});
    await ctx.record(LOCKDOWN_EVENT.windowBlocked, { flagged: true, window_id: w.id, type: w.type, ...(noStrike && { no_strike: true }) });
  }

  async function onBeforeNavigate(d) {
    const ls = ctx.ls;
    if (!ls.active || d?.frameId !== 0 || d.tabId !== ls.test_tab_id) return;
    if (isAllowedUrl(d.url)) {
      ls.test_url = d.url;
      return;
    }
    // Leaving the page also ends its fullscreen: one action, one strike. Decided before the first await.
    const noStrike = ctx.strikes.blockNoStrike(false);
    await chrome.tabs.update(d.tabId, { url: ls.test_url }).catch(() => {});
    await ctx.record(LOCKDOWN_EVENT.navBlocked, { flagged: true, tab_id: d.tabId, blocked_url: redactUrl(d.url), returned_to: redactUrl(ls.test_url), ...(noStrike && { no_strike: true }) });
  }

  // Safety net for onBeforeNavigate: when the revert was overtaken by the navigation (e.g. a beforeunload prompt
  // delayed it), a committed foreign page in the test tab is sent back. Bounded so an unreachable server cannot loop.
  async function onNavCommitted(d) {
    const ls = ctx.ls;
    if (!ls.active || d?.frameId !== 0 || d.tabId !== ls.test_tab_id || String(d.url).startsWith("chrome-error:")) return;
    if (isAllowedUrl(d.url)) {
      ls.revert_attempts = 0;
      return;
    }
    if ((ls.revert_attempts ?? 0) >= MAX_REVERT_ATTEMPTS) return;
    ls.revert_attempts = (ls.revert_attempts ?? 0) + 1;
    await chrome.tabs.update(d.tabId, { url: ls.test_url }).catch(() => {});
  }

  // Chrome swaps a tab for a new one (discard, prerender) and reports it only through onReplaced: the id is carried over.
  async function onTabReplaced(addedTabId, removedTabId) {
    if (!ctx.ls.active || removedTabId !== ctx.ls.test_tab_id) return;
    ctx.ls.test_tab_id = addedTabId;
    await ctx.relayState.persist();
  }

  // Cmd+W cannot be blocked. The sitting is held (heartbeat test_tab:false) until the tab is reopened and adopted.
  async function onTabRemoved(tabId) {
    if (!ctx.ls.active || tabId !== ctx.ls.test_tab_id) return;
    await loseTestTab();
  }

  return {
    enforceFullscreen,
    isSplitScreen,
    onBoundsChanged,
    checkFullscreen,
    closeEverythingElse,
    checkTestTab,
    onTabActivated,
    onTabCreated,
    onWindowCreated,
    onBeforeNavigate,
    onNavCommitted,
    onTabReplaced,
    onTabRemoved,
  };
}
