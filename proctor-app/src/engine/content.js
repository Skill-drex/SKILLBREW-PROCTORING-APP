// Content script (classic script, all pages). Active only while a session is recording.
// Privacy: clipboard events report text LENGTH only, never content.
(() => {
  let recording = false;
  let port = null;
  let pingTimer = null;

  function send(kind, data) {
    if (!recording) return;
    try {
      chrome.runtime.sendMessage({ type: "sb:page-signal", kind, data }).catch(() => {});
    } catch {
      /* extension context invalidated (reloaded) */
    }
  }

  function selectionLength() {
    const el = document.activeElement;
    if (el && typeof el.selectionStart === "number" && el.selectionEnd > el.selectionStart) {
      return el.selectionEnd - el.selectionStart;
    }
    return String(globalThis.getSelection?.() ?? "").length;
  }

  function connectKeepAlive() {
    try {
      port = chrome.runtime.connect({ name: "sb-keepalive" });
      port.onDisconnect.addListener(() => {
        port = null;
        if (recording) setTimeout(connectKeepAlive, 1000);
      });
    } catch {
      port = null;
    }
  }

  function setRecording(next) {
    if (next === recording) return;
    recording = next;
    clearInterval(pingTimer);
    if (recording) {
      connectKeepAlive();
      pingTimer = setInterval(() => {
        try {
          port?.postMessage({ t: Date.now() });
        } catch {
          port = null;
          connectKeepAlive();
        }
      }, 20000);
    } else {
      try {
        port?.disconnect();
      } catch {
        /* ignore */
      }
      port = null;
    }
  }

  // ---- lockdown overlay (test page only; the service worker sends state, the server decides it) ----
  // Cosmetic: a candidate can remove this element with DevTools. Enforcement is in the worker and on the server.
  let host = null;
  let bannerTimer = null;
  const FULL_OVERLAY_CSS = "position:fixed;inset:0;z-index:2147483647;background:rgb(20,20,20);color:#fff;display:flex;align-items:center;justify-content:center;font:600 24px system-ui;text-align:center;padding:2rem";
  const BANNER_CSS = "position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#b45309;color:#fff;font:600 15px system-ui;text-align:center;padding:10px";

  const lockdownSignal = (kind, data) => {
    try {
      chrome.runtime.sendMessage({ type: "sb:lockdown-signal", kind, data }).catch(() => {});
    } catch {
      /* extension context invalidated */
    }
  };
  // Page restrictions (lib/guard.js): its capture listeners are registered right here, at document_start, before any
  // page script; they act only while lockdown is active, with the server's policy.
  const guard = globalThis.SBGuard?.create({
    win: globalThis,
    doc: document,
    isMac: /Mac/i.test(navigator.platform),
    report: lockdownSignal,
  });

  // ---- page-opened dialogs (lockdown focus exemption, lib/lockdown/focus.js) ----
  // A file picker or a camera / microphone permission prompt the test page opens can take focus from the window; the
  // worker then does not pull focus back or strike for a bounded time. Only signalled while the guard is armed.
  const isFileInput = (el) => el?.tagName === "INPUT" && String(el.type).toLowerCase() === "file";
  globalThis.addEventListener(
    "click",
    (ev) => {
      if (!guard?.active || globalThis.top !== globalThis) return;
      const t = (typeof ev.composedPath === "function" ? ev.composedPath()[0] : null) ?? ev.target;
      const input = isFileInput(t) ? t : t?.closest?.("label")?.control;
      if (!isFileInput(input)) return;
      // Chrome opens a picker only with user activation: a real click, or input.click() from a real click's handler.
      if (!ev.isTrusted && !navigator.userActivation?.isActive) return;
      lockdownSignal("dialog_open", { dialog: "file" });
      const closed = () => {
        input.removeEventListener?.("change", closed);
        input.removeEventListener?.("cancel", closed);
        lockdownSignal("dialog_closed", {});
      };
      input.addEventListener?.("change", closed);
      input.addEventListener?.("cancel", closed);
    },
    true,
  );
  // page-hooks.js (page world) announces getUserMedia. Untrusted, so it only counts while a camera or microphone
  // permission really is undecided: otherwise no prompt can appear.
  globalThis.addEventListener("sb-media-request", async () => {
    if (!guard?.active || globalThis.top !== globalThis || !navigator.permissions?.query) return;
    const statuses = await Promise.all(["camera", "microphone"].map((name) => navigator.permissions.query({ name }).catch(() => null)));
    const pending = statuses.filter((st) => st?.state === "prompt");
    if (!pending.length) return;
    lockdownSignal("dialog_open", { dialog: "media" });
    let done = false;
    for (const st of pending) {
      st.addEventListener?.("change", () => {
        if (done) return;
        done = true;
        lockdownSignal("dialog_closed", {});
      });
    }
  });

  // While the sitting is held or terminated the overlay stops the mouse; this stops the keyboard too (a focused
  // editor would otherwise keep taking typing underneath). These window capture listeners are registered at
  // document_start, before the page's own, so stopImmediatePropagation keeps the page from ever seeing the input.
  let inputFrozen = false;
  const swallowInput = (e) => {
    if (!inputFrozen) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  for (const type of ["keydown", "keypress", "keyup", "beforeinput", "paste", "drop", "compositionstart"]) {
    globalThis.addEventListener(type, swallowInput, true);
  }
  const freezeInput = (frozen) => {
    inputFrozen = frozen;
    if (frozen) document.activeElement?.blur?.();
  };

  function renderLockdown(s) {
    // The relay carries the tab's zoom so the DevTools size probe is zoom-compensated from the first check.
    guard?.setZoom(s?.zoom);
    guard?.setPolicy(s?.active ? s.policy : null);
    if (!s || !s.active) {
      host?.remove();
      host = null;
      freezeInput(s?.state === "terminated_pending_review");
      if (s?.state === "terminated_pending_review") showFinal(s.message);
      return;
    }
    const blocking = s.action === "hold" || s.action === "suspended" || s.action === "terminate";
    freezeInput(blocking);
    const text = blocking || s.action === "warn" ? s.message : "";
    const shown = [text, s.notice].filter(Boolean).join(" | ");
    host ||= document.createElement("div");
    host.id = "sb-lockdown-host";
    host.dataset.state = s.state || "";
    host.dataset.action = s.action || "none";
    host.dataset.strikes = String(s.strikes ?? 0);
    host.textContent = "";
    clearTimeout(bannerTimer);
    if (!shown) {
      host.style.cssText = "display:none";
    } else {
      host.style.cssText = blocking ? FULL_OVERLAY_CSS : BANNER_CSS;
      host.textContent = `${shown}${s.strikes ? ` (strikes: ${s.strikes})` : ""}`;
      if (!blocking) bannerTimer = setTimeout(() => (host.style.cssText = "display:none"), 8000);
    }
    (document.body || document.documentElement).appendChild(host);
    globalThis.postMessage({ source: "sb-lockdown", ...s }, globalThis.location.origin);
  }

  function showFinal(message) {
    host = document.createElement("div");
    host.id = "sb-lockdown-host";
    host.dataset.state = "terminated_pending_review";
    host.style.cssText = FULL_OVERLAY_CSS;
    host.textContent = message || "Test terminated.";
    (document.body || document.documentElement).appendChild(host);
  }

  // ---- page bridge (lib/bridge.js): the assessment page finds and drives the extension without its id ----
  const bridge = globalThis.SBBridge;
  // app: the test page tells these replies from those of a SkillBrew browser extension that is still installed.
  const toPage = (data) => globalThis.postMessage({ source: bridge.EXT_SOURCE, app: true, ...data }, globalThis.location.origin);
  if (bridge?.isAllowedOrigin(globalThis.location.origin)) {
    globalThis.addEventListener("message", (event) => {
      const msg = bridge.parsePageMessage(event, globalThis);
      if (!msg) return;
      try {
        chrome.runtime
          .sendMessage({ type: "sb:bridge", bridgeType: msg.type, payload: msg.payload })
          .then((reply) => toPage({ id: msg.id, reply: reply ?? { ok: false, error: "no reply" } }))
          .catch((err) => toPage({ id: msg.id, reply: { ok: false, error: String(err?.message || err) } }));
      } catch (err) {
        toPage({ id: msg.id, reply: { ok: false, error: "app restarted: refresh this page" } });
      }
    });
    // No marker attribute on <html>: it changed the server-rendered markup before React hydrated (hydration warning
    // on every Next.js page). Pages detect the extension with the bridge "hello" round trip instead.
  }

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      // Heartbeat probe from the worker: proves this script still runs here and reports the page size (a side
      // panel, Gemini or docked DevTools shrinks it). Only the top frame answers.
      if (msg?.type === "sb:viewport" && globalThis.top === globalThis) {
        guard?.setZoom(msg.zoom);
        sendResponse({ ok: true, w: globalThis.innerWidth, h: globalThis.innerHeight });
        return;
      }
      if (msg?.type === "sb:lockdown") renderLockdown(msg);
      if (msg?.type === "sb:bridge-event" && bridge?.isAllowedOrigin(globalThis.location.origin)) {
        toPage({ event: msg.event, data: msg.data });
      }
    });
    // After a reload of the test tab the worker re-sends the current state.
    chrome.runtime.sendMessage({ type: "sb:lockdown-get" }).then((s) => s?.active && renderLockdown(s)).catch(() => {});
  } catch {
    /* extension context invalidated */
  }

  document.addEventListener("visibilitychange", () => send("visibility", { visibility: document.visibilityState }));
  document.addEventListener("copy", () => send("clipboard", { action: "copy", length: selectionLength() }), true);
  document.addEventListener("cut", () => send("clipboard", { action: "cut", length: selectionLength() }), true);
  document.addEventListener(
    "paste",
    (e) => send("clipboard", { action: "paste", length: (e.clipboardData?.getData("text") || "").length }),
    true,
  );
  globalThis.addEventListener("beforeprint", () => send("print", {}));
  document.addEventListener("fullscreenchange", () => send("fullscreen", { fullscreen: !!document.fullscreenElement }));

  try {
    // Only the tiny sb_recording flag is read here; the event log is never in chrome.storage.
    chrome.storage.local.get("sb_recording").then((r) => setRecording(!!r.sb_recording?.on));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.sb_recording) setRecording(!!changes.sb_recording.newValue?.on);
    });
  } catch {
    /* extension context invalidated */
  }
})();
