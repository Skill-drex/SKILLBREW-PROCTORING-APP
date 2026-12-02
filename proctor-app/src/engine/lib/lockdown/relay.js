// State persistence and what the test page is told: the persisted lockdown state lives in ctx.ls and is written
// through ctx.save; the page gets publicState (plus its zoom) over chrome.tabs.sendMessage.

export function createRelay(ctx) {
  let lastShown = "";

  const publicState = () => {
    const ls = ctx.ls;
    return {
      active: ls.active,
      session_id: ls.session_id,
      state: ls.server_state,
      action: ls.action,
      strikes: ls.strikes,
      message: ls.message,
      notice: ls.notice,
      policy: ls.policy,
    };
  };

  // The test tab's zoom factor, or null when unknown. The page guard skips its DevTools size probe until it has one
  // (an uncompensated probe reports DevTools on every page zoomed to >= 125 %).
  async function tabZoom() {
    if (ctx.ls.test_tab_id == null) return null;
    const z = await ctx.chrome.tabs.getZoom?.(ctx.ls.test_tab_id).catch(() => null);
    return Number.isFinite(z) && z > 0 ? z : null;
  }
  // State for the test page: publicState plus the zoom (sb:lockdown relay and the page's sb:lockdown-get after a reload).
  const pageState = async () => ({ ...publicState(), zoom: await tabZoom() });

  async function relay(final = false) {
    const ls = ctx.ls;
    const key = JSON.stringify([ls.active, ls.server_state, ls.action, ls.strikes, ls.notice, final]);
    if (key === lastShown) return;
    lastShown = key;
    if (ls.test_tab_id == null) return;
    await ctx.chrome.tabs.sendMessage(ls.test_tab_id, { type: "sb:lockdown", ...(await pageState()) }).catch(() => {});
  }

  return {
    persist: () => ctx.save(ctx.ls),
    publicState,
    pageState,
    relay,
    // A newly adopted test tab has never been shown anything: the next relay must send.
    forget() {
      lastShown = "";
    },
  };
}
