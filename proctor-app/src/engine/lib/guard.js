// Page guard for lockdown mode (classic script, runs in the content-script world on every page and frame; inert
// until setPolicy(policy) is called with the server's policy). Blocks what the page can block (shortcuts, context
// menu, clipboard, selection, drag and drop, unload) and detects what it cannot block (DevTools, leaving page
// fullscreen).
// What is guaranteed: create() registers every listener immediately, in the capture phase on `window`, and the
// manifest runs this at document_start, before any script of the page itself. Capture listeners on window run in
// registration order before any listener on document or an element, so ours run first for every event dispatched
// in this document: a page handler registered later (even a window capture listener calling
// stopImmediatePropagation, registered from the console before Start) cannot hide an event from the guard.
// Not guaranteed: events the page creates itself (dispatchEvent with isTrusted false; they cannot trigger browser
// shortcuts anyway), a frame the parent scripts synchronously before our injection (about:blank written by the
// parent), and anything the browser handles before the page sees the key (OS shortcuts, Cmd+Q, Cmd+Tab).
// Publishes globalThis.SBGuard.create(). All DOM access goes through the injected `win`/`doc`, so it is testable.
(() => {
  const THROTTLE_MS = 250; // key auto-repeat must not flood the log
  const PASTE_INPUTS = ["insertFromPaste", "insertFromPasteAsQuotation", "insertFromDrop", "insertFromYank"];
  // Spellcheck / autocorrect replace a word; macOS Writing Tools, text-replacement shortcuts and some dictation
  // replace whole passages through the same input types. Longer than this is not a typo fix.
  const REPLACE_INPUTS = ["insertReplacementText", "insertText"];
  const MAX_REPLACEMENT_CHARS = 40;
  const insertedText = (ev) => (typeof ev.data === "string" ? ev.data : ev.dataTransfer?.getData?.("text/plain") ?? "");

  // Default DevTools probe: window-size gap (docked DevTools) and `debugger` timing (undocked DevTools pauses it).
  // Chrome's outer size ignores page zoom while the inner size shrinks with it, so the inner size is scaled back by `zoom`.
  // zoom === null means "not known yet": the size check is skipped (at >= 125 % zoom an uncompensated check would report
  // DevTools on every honest page), only the `debugger` timing runs.
  function defaultProbe(win, perf, zoom = 1) {
    if (zoom !== null) {
      const widthGap = (win.outerWidth || 0) - (win.innerWidth || 0) * zoom;
      const heightGap = (win.outerHeight || 0) - (win.innerHeight || 0) * zoom;
      if (widthGap > 160 || heightGap > 300) return "size";
    }
    const t = perf.now();
    (function probe() {
      debugger; // eslint-disable-line no-debugger
    })();
    return perf.now() - t > 100 ? "debugger" : null;
  }

  const BOOLEAN_FLAGS = ["block_shortcuts", "block_context_menu", "block_clipboard", "block_selection", "block_drag_drop", "beforeunload_prompt", "detect_devtools"];
  const MAX_SELECTOR_CHARS = 1000;
  const MAX_ALLOWED_COMBOS = 50;

  // The policy comes from the server through the worker, but is checked here anyway: a malformed field must not make
  // a handler throw (an exception in a listener lets the event through: fail open). Every blocking flag that is
  // present but not a boolean counts as on; a selector that is not a string, contains braces or does not parse is
  // dropped (nothing counts as an editor, so editor shortcuts stay blocked too).
  function validSelector(sel, doc) {
    if (typeof sel !== "string" || !sel.trim() || sel.length > MAX_SELECTOR_CHARS || /[{}<]/.test(sel)) return null;
    try {
      doc.querySelector?.(sel);
    } catch {
      return null;
    }
    return sel;
  }
  function sanitizePolicy(p, doc) {
    const src = p && typeof p === "object" ? p : {};
    const out = {};
    for (const k of BOOLEAN_FLAGS) out[k] = typeof src[k] === "boolean" ? src[k] : src[k] !== undefined;
    out.editor_selector = validSelector(src.editor_selector, doc);
    out.editor_allow_mod_nav = src.editor_allow_mod_nav !== false;
    const S = globalThis.SBShortcuts;
    out.editor_allow_combos = Array.isArray(src.editor_allow_combos) ? src.editor_allow_combos.filter((c) => S.isSafeCombo(c)).slice(0, MAX_ALLOWED_COMBOS) : [];
    return Object.freeze(out);
  }

  function create({ win, doc, report, now = Date.now, isMac = false, probe = defaultProbe, setTimer = (fn, ms) => setInterval(fn, ms), clearTimer = (id) => clearInterval(id) }) {
    const S = globalThis.SBShortcuts;
    let policy = null;
    let installed = false;
    let styleEl = null;
    let timer = null;
    let wasFullscreen = false;
    let devtoolsOpen = false;
    let zoom = null; // unknown until the worker sends it (sb:lockdown relay or sb:viewport heartbeat)
    const lastLogged = new Map();

    const targetOf = (ev) => (typeof ev.composedPath === "function" ? ev.composedPath()[0] : null) ?? ev.target;
    // Fails closed: no (valid) editor selector, or a selector that throws, means "not an editor" (keep blocking).
    const isEditable = (t) => {
      if (!policy?.editor_selector || !t || typeof t.closest !== "function") return false;
      try {
        return !!t.closest(policy.editor_selector);
      } catch {
        return false;
      }
    };
    const swallow = (ev) => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    };
    function logBlocked(combo, source) {
      const key = `${source}:${combo}`;
      const t = now();
      if (t - (lastLogged.get(key) ?? -Infinity) < THROTTLE_MS) return;
      lastLogged.set(key, t);
      if (S.isSafeCombo(combo)) report("shortcut_blocked", { combo, source });
    }

    const handlers = {
      keydown(ev) {
        if (!policy.block_shortcuts) return;
        const d = S.decide(ev, { editable: isEditable(targetOf(ev)), isMac }, policy);
        if (!d.block) return;
        swallow(ev);
        logBlocked(d.combo, "key");
      },
      keyup(ev) {
        if (!policy.block_shortcuts) return;
        if (S.decide(ev, { editable: isEditable(targetOf(ev)), isMac }, policy).block) swallow(ev);
      },
      contextmenu(ev) {
        if (!policy.block_context_menu) return;
        swallow(ev);
        logBlocked("contextmenu", "mouse");
      },
      copy: (ev) => clipboard(ev, "copy"),
      cut: (ev) => clipboard(ev, "cut"),
      paste: (ev) => clipboard(ev, "paste"),
      beforeinput(ev) {
        if (!policy.block_clipboard) return;
        if (PASTE_INPUTS.includes(ev.inputType)) {
          swallow(ev);
          logBlocked(ev.inputType, "input");
          return;
        }
        // A single keystroke is one character; IME composition is excluded (CJK input commits whole words).
        if (REPLACE_INPUTS.includes(ev.inputType) && !ev.isComposing && insertedText(ev).length > MAX_REPLACEMENT_CHARS) {
          swallow(ev);
          logBlocked("large_text_insert", "input");
        }
      },
      selectstart(ev) {
        if (policy.block_selection && !isEditable(targetOf(ev))) ev.preventDefault();
      },
      dragstart: (ev) => drag(ev, "dragstart"),
      drop: (ev) => drag(ev, "drop"),
      beforeunload(ev) {
        if (!policy.beforeunload_prompt) return;
        ev.preventDefault();
        ev.returnValue = ""; // Chrome shows its own generic "Leave site?" prompt; it ignores the text
      },
    };
    function clipboard(ev, action) {
      if (!policy.block_clipboard) return;
      swallow(ev);
      logBlocked(`${action}_event`, "clipboard");
    }
    // No dragover handler on purpose: cancelling dragover would mark the page as a valid drop target.
    function drag(ev, name) {
      if (!policy.block_drag_drop) return;
      swallow(ev);
      logBlocked(name, "drag");
    }
    // fullscreenchange bubbles from the element through the document to window, so the window capture listener sees it.
    const onFullscreenChange = () => {
      if (!policy) return;
      if (doc.fullscreenElement) {
        wasFullscreen = true;
        return;
      }
      if (wasFullscreen) {
        wasFullscreen = false;
        report("page_fullscreen_exit", {});
      }
    };

    // Registered now (document_start), not when the policy arrives: the `policy &&` gate is inside each listener.
    // beforeunload is not stopped with stopImmediatePropagation; all of them are in the capture phase on window.
    const listeners = Object.entries(handlers).map(([type, fn]) => [type, (ev) => policy && fn(ev)]);
    for (const [type, fn] of listeners) win.addEventListener(type, fn, true);
    win.addEventListener("fullscreenchange", onFullscreenChange, true);

    function installStyle() {
      if (!doc.createElement || !doc.documentElement) return;
      styleEl = doc.createElement("style");
      styleEl.id = "sb-lockdown-style";
      // editor_selector was validated (no braces): it cannot close the rule and inject other CSS.
      const editorRule = policy.editor_selector ? `${policy.editor_selector}{-webkit-user-select:text!important;user-select:text!important}` : "";
      styleEl.textContent = `*{-webkit-user-select:none!important;user-select:none!important;-webkit-touch-callout:none!important}${editorRule}`;
      doc.documentElement.appendChild(styleEl);
    }

    // Only the top frame probes: in an iframe outerWidth is the browser window's while innerWidth is the frame's, so any
    // frame narrower than the window would look like docked DevTools. A cross-origin `top` throws: that is a frame too.
    function isTopFrame() {
      try {
        return win.top === win;
      } catch {
        return false;
      }
    }

    function checkDevtools() {
      if (!policy?.detect_devtools || !isTopFrame()) return;
      const via = probe(win, { now: () => (win.performance ?? globalThis.performance).now() }, zoom);
      if (via && !devtoolsOpen) report("devtools_open", { via });
      devtoolsOpen = !!via;
    }

    function install() {
      if (installed) return;
      installed = true;
      timer = setTimer(checkDevtools, 2000);
    }
    // The listeners stay registered (inert without a policy): removing and re-adding them would put them behind any
    // page listener registered in between.
    function uninstall() {
      if (!installed) return;
      installed = false;
      clearTimer(timer);
      styleEl?.remove?.();
      styleEl = null;
      wasFullscreen = false;
      devtoolsOpen = false;
      lastLogged.clear();
    }

    return {
      // policy = the server's policy object while lockdown is active, null otherwise.
      setPolicy(next) {
        if (!next) {
          policy = null;
          uninstall();
          return;
        }
        const first = !policy;
        policy = sanitizePolicy(next, doc);
        install();
        if (first) {
          wasFullscreen = !!doc.fullscreenElement;
          if (policy.block_selection) installStyle();
        }
      },
      get active() {
        return installed;
      },
      // The worker reports the tab's zoom factor (tabs.getZoom) with the sb:lockdown relay and its heartbeat probe.
      setZoom(z) {
        if (Number.isFinite(z) && z > 0) zoom = z;
      },
      checkDevtools,
    };
  }

  Object.defineProperty(globalThis, "SBGuard", { value: Object.freeze({ create, defaultProbe, sanitizePolicy }), writable: false, configurable: false });
})();
