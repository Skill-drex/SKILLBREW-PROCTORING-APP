// Arms lib/guard.js inside iframes of the test page (an embedded document viewer, an editor in a frame), where
// content.js does not run. The top frame is armed by content.js; the worker's lockdown state reaches every frame.
// The DevTools size probe never runs here (lib/guard.js skips it outside the top frame: a frame is narrower than the window).
(() => {
  if (globalThis.top === globalThis) return;
  const guard = globalThis.SBGuard?.create({
    win: globalThis,
    doc: document,
    isMac: /Mac/i.test(navigator.platform),
    report: (kind, data) => {
      try {
        chrome.runtime.sendMessage({ type: "sb:lockdown-signal", kind, data }).catch(() => {});
      } catch {
        /* extension context invalidated */
      }
    },
  });
  const apply = (s) => guard?.setPolicy(s?.active ? s.policy : null);
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "sb:lockdown") apply(msg);
    });
    chrome.runtime.sendMessage({ type: "sb:lockdown-get" }).then(apply).catch(() => {});
  } catch {
    /* extension context invalidated */
  }
})();
