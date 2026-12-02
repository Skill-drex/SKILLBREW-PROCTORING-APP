// Keyboard policy for lockdown mode. A classic script (loaded before content.js, which is not a module):
// it publishes globalThis.SBShortcuts. Pure functions on plain event-like objects, so they are unit-testable.
// Privacy: only the combo (modifiers + key name) is ever reported, never typed text.
(() => {
  const MODIFIER_KEYS = ["Control", "Alt", "Shift", "Meta", "OS", "AltGraph", "CapsLock", "NumLock", "Fn"];
  // Keys the browser or OS act on by themselves (no modifier needed).
  const SPECIAL_KEYS = ["PrintScreen", "Escape", "ContextMenu", "Help", "BrowserBack", "BrowserForward", "BrowserRefresh", "BrowserHome", "BrowserSearch", "BrowserFavorites", "BrowserStop"];
  const NAV_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Backspace", "Delete"];
  const COMBO_RE = /^[\w+\-\[\]\\.,/=;:'` ]{1,40}$/;

  function keyLabel(ev) {
    const code = ev.code || "";
    if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
    if (/^Digit\d$/.test(code)) return code.slice(5);
    return ev.key === " " ? "Space" : String(ev.key || code || "Unidentified");
  }

  function comboOf(ev, isMac = false) {
    const parts = [];
    if (ev.ctrlKey) parts.push("Ctrl");
    if (ev.altKey) parts.push(isMac ? "Opt" : "Alt");
    if (ev.shiftKey) parts.push("Shift");
    if (ev.metaKey) parts.push(isMac ? "Cmd" : "Win");
    parts.push(keyLabel(ev));
    return parts.join("+");
  }

  // Allow-list entries like "Mod+Shift+z": "Mod" = Cmd on macOS, Ctrl elsewhere. Modifier order does not matter.
  function normalizeAllowed(entry, isMac) {
    const parts = String(entry).split("+");
    const keyPart = parts.pop().toLowerCase();
    const has = (...names) => parts.some((p) => names.includes(p.toLowerCase()));
    const mods = [];
    if (has("ctrl", "control") || (!isMac && has("mod"))) mods.push("Ctrl");
    if (has("alt", "opt", "option")) mods.push(isMac ? "Opt" : "Alt");
    if (has("shift")) mods.push("Shift");
    if (has("cmd", "meta", "win") || (isMac && has("mod"))) mods.push(isMac ? "Cmd" : "Win");
    return [...mods, keyPart].join("+").toLowerCase();
  }

  function isNavCombo(ev, isMac) {
    if (!NAV_KEYS.includes(ev.key)) return false;
    // The platform's real word/line modifier only; Alt+Arrow on Windows/Linux is history back/forward.
    return isMac ? (ev.altKey || ev.metaKey) && !ev.ctrlKey : ev.ctrlKey && !ev.altKey && !ev.metaKey;
  }

  // -> { block, combo, reason }. `ctx` = { editable, isMac }.
  function decide(ev, ctx = {}, policy = {}) {
    const isMac = !!ctx.isMac;
    const combo = comboOf(ev, isMac);
    const result = (block, reason) => ({ block, combo, reason });
    const key = ev.key;
    if (ev.isComposing || key === "Process" || key === "Dead" || key === "Unidentified" || MODIFIER_KEYS.includes(key)) return result(false, "modifier_only");
    if (/^F\d{1,2}$/.test(key)) return result(true, "function_key");
    if (SPECIAL_KEYS.includes(key)) return result(true, "special_key");
    if ((key === "Insert" && (ev.shiftKey || ev.ctrlKey)) || (key === "Delete" && ev.shiftKey)) return result(true, "clipboard_key");
    const altGraph = typeof ev.getModifierState === "function" && ev.getModifierState("AltGraph");
    const hasMod = ev.ctrlKey || ev.altKey || ev.metaKey;
    // macOS Option is a typing modifier (Option+8 is "{" on a German keyboard, Option+l is "@"): in the editor a key
    // that produced one printable character is typing, as AltGr is on Windows.
    const optionTyping = !!ctx.editable && isMac && !!ev.altKey && !ev.ctrlKey && !ev.metaKey && typeof key === "string" && [...key].length === 1;
    if (!hasMod || (altGraph && ctx.editable) || optionTyping) return result(false, "plain");
    if (ctx.editable) {
      if (policy.editor_allow_mod_nav !== false && isNavCombo(ev, isMac)) return result(false, "editor_nav");
      if ((policy.editor_allow_combos || []).some((c) => normalizeAllowed(c, isMac) === combo.toLowerCase())) return result(false, "editor_allowed");
      return result(true, "editor_modifier");
    }
    return result(true, "modifier");
  }

  const isSafeCombo = (c) => typeof c === "string" && COMBO_RE.test(c);

  // Frozen and non-writable: from the content-script console, `SBShortcuts.decide = () => ({ block: false })` would
  // otherwise switch off every shortcut block.
  Object.defineProperty(globalThis, "SBShortcuts", {
    value: Object.freeze({ comboOf, decide, isSafeCombo, keyLabel, MODIFIER_KEYS, SPECIAL_KEYS }),
    writable: false,
    configurable: false,
  });
})();
