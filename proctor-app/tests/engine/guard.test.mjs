import test from "node:test";
import assert from "node:assert/strict";
import "../../src/engine/lib/shortcuts.js";
import "../../src/engine/lib/guard.js";

const POLICY = {
  block_shortcuts: true, block_context_menu: true, block_clipboard: true, block_selection: true, block_drag_drop: true,
  beforeunload_prompt: true, detect_devtools: true, editor_selector: "textarea", editor_allow_mod_nav: true, editor_allow_combos: [],
};

function setup({ policy = POLICY, isMac = true, probe = () => null } = {}) {
  const win = new EventTarget();
  Object.assign(win, { outerWidth: 1200, innerWidth: 1200, outerHeight: 800, innerHeight: 800, top: win });
  const style = { remove() { this.removed = true; } };
  const doc = Object.assign(new EventTarget(), { fullscreenElement: null, documentElement: { appendChild: (e) => (e.appended = true) }, createElement: () => style });
  const reports = [];
  let clock = 1000;
  const timers = [];
  const guard = globalThis.SBGuard.create({ win, doc, isMac, report: (kind, data) => reports.push({ kind, data }), now: () => clock, probe, setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimer: () => {} });
  guard.setPolicy(policy);
  const pageSaw = [];
  // Registered AFTER the guard, like a page script: it must never see a blocked event.
  for (const t of ["keydown", "keyup", "contextmenu", "copy", "cut", "paste", "dragstart", "drop", "beforeinput"]) win.addEventListener(t, (e) => pageSaw.push(t + ":" + (e.key ?? "")));
  const fire = (type, props = {}, target = { closest: () => null }) => {
    const ev = new Event(type, { cancelable: true, bubbles: true });
    Object.assign(ev, { composedPath: () => [target], ...props });
    win.dispatchEvent(ev);
    return ev;
  };
  const key = (k, mods = {}, props = {}, target) => fire("keydown", { key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods, ...props }, target);
  return { win, doc, guard, reports, pageSaw, fire, key, advance: (ms) => (clock += ms), timers, style };
}
const editor = { closest: (sel) => (sel === "textarea" ? {} : null) };

test("blocked shortcut: preventDefault, never reaches page handlers, logged as shortcut_blocked {combo}", () => {
  const t = setup();
  const ev = t.key("c", { metaKey: true });
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(t.pageSaw, []);
  assert.deepEqual(t.reports, [{ kind: "shortcut_blocked", data: { combo: "Cmd+c", source: "key" } }]);
  t.fire("keyup", { key: "c", code: "KeyC", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
  assert.equal(t.reports.length, 1); // keyup is swallowed but not logged again
  assert.deepEqual(t.pageSaw, []);
});

test("typing is not touched or logged; the page sees it", () => {
  const t = setup();
  const ev = t.key("a");
  assert.equal(ev.defaultPrevented, false);
  assert.deepEqual(t.pageSaw, ["keydown:a"]);
  assert.deepEqual(t.reports, []);
  const bs = t.key("Backspace", {}, {}, editor);
  assert.equal(bs.defaultPrevented, false);
});

test("editor allow-list from the policy: paste key blocked inside the editor, word-nav allowed", () => {
  const t = setup();
  assert.equal(t.key("v", { metaKey: true }, {}, editor).defaultPrevented, true);
  assert.equal(t.key("ArrowLeft", { altKey: true }, {}, editor).defaultPrevented, false);
  const t2 = setup({ policy: { ...POLICY, editor_allow_combos: ["Mod+z"] } });
  assert.equal(t2.key("z", { metaKey: true }, {}, editor).defaultPrevented, false);
});

test("repeat of the same combo is throttled in the log (250 ms) but still blocked", () => {
  const t = setup();
  for (let i = 0; i < 5; i++) assert.equal(t.key("v", { metaKey: true }).defaultPrevented, true);
  assert.equal(t.reports.length, 1);
  t.advance(300);
  t.key("v", { metaKey: true });
  assert.equal(t.reports.length, 2);
});

test("context menu, copy / cut / paste events, drag and drop are blocked and logged without content", () => {
  const t = setup();
  for (const type of ["contextmenu", "copy", "cut", "paste", "dragstart", "drop"]) assert.equal(t.fire(type, { clipboardData: { getData: () => "secret text" } }).defaultPrevented, true, type);
  assert.deepEqual(t.pageSaw, []);
  assert.deepEqual(t.reports.map((r) => r.data.combo), ["contextmenu", "copy_event", "cut_event", "paste_event", "dragstart", "drop"]);
  assert.ok(!JSON.stringify(t.reports).includes("secret"));
});

test("paste through the Edit menu / drop into the editor is stopped via beforeinput", () => {
  const t = setup();
  assert.equal(t.fire("beforeinput", { inputType: "insertFromPaste" }).defaultPrevented, true);
  assert.equal(t.fire("beforeinput", { inputType: "insertFromDrop" }).defaultPrevented, true);
  assert.equal(t.fire("beforeinput", { inputType: "insertText" }).defaultPrevented, false);
});

test("text selection is blocked outside the editor only; style element injected", () => {
  const t = setup();
  assert.equal(t.fire("selectstart").defaultPrevented, true);
  assert.equal(t.fire("selectstart", {}, editor).defaultPrevented, false);
  assert.equal(t.style.appended, true);
  assert.match(t.style.textContent, /user-select:none/);
});

test("beforeunload prompt is requested while locked", () => {
  const t = setup();
  const ev = t.fire("beforeunload");
  assert.equal(ev.defaultPrevented, true);
});

test("policy flags switch each blocker off independently", () => {
  const t = setup({ policy: { ...POLICY, block_shortcuts: false, block_context_menu: false, block_clipboard: false, block_drag_drop: false, block_selection: false, beforeunload_prompt: false } });
  assert.equal(t.key("c", { metaKey: true }).defaultPrevented, false);
  for (const type of ["contextmenu", "copy", "paste", "drop", "selectstart", "beforeunload"]) assert.equal(t.fire(type).defaultPrevented, false, type);
  assert.deepEqual(t.reports, []);
});

test("setPolicy(null) removes everything; nothing is blocked after unlock", () => {
  const t = setup();
  assert.equal(t.guard.active, true);
  t.guard.setPolicy(null);
  assert.equal(t.guard.active, false);
  assert.equal(t.style.removed, true);
  assert.equal(t.key("c", { metaKey: true }).defaultPrevented, false);
  assert.equal(t.fire("contextmenu").defaultPrevented, false);
});

test("leaving page fullscreen is reported once; never-fullscreen pages report nothing", () => {
  const t = setup();
  // fullscreenchange bubbles from the element through the document to window, where the guard listens (capture)
  t.win.dispatchEvent(new Event("fullscreenchange"));
  assert.deepEqual(t.reports, []);
  t.doc.fullscreenElement = {};
  t.win.dispatchEvent(new Event("fullscreenchange"));
  t.doc.fullscreenElement = null;
  t.win.dispatchEvent(new Event("fullscreenchange"));
  t.win.dispatchEvent(new Event("fullscreenchange"));
  assert.deepEqual(t.reports, [{ kind: "page_fullscreen_exit", data: {} }]);
});

test("DevTools detection: reported on open (once), re-armed after close; disabled by policy", () => {
  let via = null;
  const t = setup({ probe: () => via });
  assert.equal(t.timers[0].ms, 2000);
  t.timers[0].fn();
  assert.deepEqual(t.reports, []);
  via = "size";
  t.timers[0].fn();
  t.timers[0].fn();
  assert.deepEqual(t.reports, [{ kind: "devtools_open", data: { via: "size" } }]);
  via = null;
  t.timers[0].fn();
  via = "debugger";
  t.timers[0].fn();
  assert.equal(t.reports.length, 2);
  const off = setup({ policy: { ...POLICY, detect_devtools: false }, probe: () => "size" });
  off.timers[0].fn();
  assert.deepEqual(off.reports, []);
});

test("default probe: window-size gap flags docked DevTools; a normal fullscreen window does not", () => {
  const perf = { now: () => 0 };
  assert.equal(globalThis.SBGuard.defaultProbe({ outerWidth: 1440, innerWidth: 1440, outerHeight: 900, innerHeight: 900, performance: perf }, perf), null);
  assert.equal(globalThis.SBGuard.defaultProbe({ outerWidth: 1440, innerWidth: 1000, outerHeight: 900, innerHeight: 900 }, perf), "size");
  assert.equal(globalThis.SBGuard.defaultProbe({ outerWidth: 1440, innerWidth: 1440, outerHeight: 900, innerHeight: 500 }, perf), "size");
});

test("a whole passage inserted by Writing Tools / text replacement is stopped; typing, typo fixes and IME are not", () => {
  const t = setup();
  const long = "function solve(arr) { return arr.sort((a, b) => a - b); }";
  assert.equal(t.fire("beforeinput", { inputType: "insertReplacementText", data: long }, editor).defaultPrevented, true);
  assert.equal(t.fire("beforeinput", { inputType: "insertText", data: long }, editor).defaultPrevented, true);
  assert.equal(t.reports.at(-1).data.combo, "large_text_insert");
  assert.equal(t.fire("beforeinput", { inputType: "insertText", data: "a" }, editor).defaultPrevented, false);
  assert.equal(t.fire("beforeinput", { inputType: "insertReplacementText", data: "receive" }, editor).defaultPrevented, false);
  assert.equal(t.fire("beforeinput", { inputType: "insertText", data: long, isComposing: true }, editor).defaultPrevented, false);
});

test("the shortcut policy and guard cannot be swapped out from the content-script console", () => {
  const before = globalThis.SBShortcuts.decide;
  assert.throws(() => { "use strict"; globalThis.SBShortcuts.decide = () => ({ block: false }); });
  assert.throws(() => { "use strict"; globalThis.SBShortcuts = {}; });
  assert.equal(globalThis.SBShortcuts.decide, before);
  const t = setup();
  assert.equal(t.key("c", { metaKey: true }).defaultPrevented, true);
});
