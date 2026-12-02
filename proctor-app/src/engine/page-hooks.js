// Page-world hook (manifest "world": "MAIN", SkillBrew origins, top frame, document_start). The only thing it does:
// tell the content script that the page is about to ask for the camera / microphone, so the lockdown does not pull
// focus away from (and strike) a browser permission prompt the test page opened itself.
// Untrusted by design: any page script can dispatch the same event or undo the wrap. content.js therefore forwards it
// only while a camera / microphone permission really is in the "prompt" state, and the worker bounds and logs every
// exemption it grants.
(() => {
  const md = globalThis.navigator?.mediaDevices;
  const orig = md?.getUserMedia;
  if (typeof orig !== "function") return;
  md.getUserMedia = function (...args) {
    try {
      globalThis.dispatchEvent(new CustomEvent("sb-media-request"));
    } catch {
      /* never break the page's own call */
    }
    return orig.apply(this, args);
  };
})();
