// Finding 2: the guard's capture listeners exist from document_start (before any page script), and a malformed
// policy fails closed instead of making a handler throw.
import test from "node:test";
import assert from "node:assert/strict";
import "../../src/engine/lib/shortcuts.js";
import "../../src/engine/lib/guard.js";

const POLICY = {
  block_shortcuts: true, block_context_menu: true, block_clipboard: true, block_selection: true, block_drag_drop: true,
  beforeunload_prompt: true, detect_devtools: false, editor_selector: "textarea", editor_allow_mod_nav: true, editor_allow_combos: [],
};

function page() {
  const win = new EventTarget();
  Object.assign(win, { outerWidth: 1200, innerWidth: 1200, outerHeight: 800, innerHeight: 800, top: win });
  const doc = Object.assign(new EventTarget(), {
    fullscreenElement: null,
    documentElement: { appendChild: (e) => (doc.style = e) },
    createElement: () => ({ remove() {} }),
    querySelector: (sel) => {
      if (/^\[|\[$|:::/.test(sel)) throw new SyntaxError("bad selector");
      return null;
    },
  });
  const reports = [];
  const guard = globalThis.SBGuard.create({ win, doc, report: (kind, data) => reports.push({ kind, data }), isMac: true, setTimer: () => 1, clearTimer: () => {} });
  const fire = (type, props = {}, target = { closest: () => null }) => {
    const ev = new Event(type, { cancelable: true, bubbles: true });
    Object.assign(ev, { composedPath: () => [target], ...props });
    win.dispatchEvent(ev);
    return ev;
  };
  const key = (k, mods = {}, target) => fire("keydown", { key: k, code: `Key${k.toUpperCase()}`, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods }, target);
  return { win, doc, guard, reports, fire, key };
}

test("a page capture listener registered before the policy arrives cannot hide events from the guard", () => {
  const t = page();
  // the candidate, from the console before Start (or during the post-reload state round trip)
  const pageSaw = [];
  for (const type of ["keydown", "copy", "paste", "contextmenu", "fullscreenchange"]) {
    t.win.addEventListener(type, (e) => {
      pageSaw.push(type);
      e.stopImmediatePropagation();
    }, true);
  }
  t.guard.setPolicy(POLICY);
  const ev = t.key("c", { metaKey: true });
  assert.equal(ev.defaultPrevented, true, "the guard ran first and blocked Cmd+C");
  assert.equal(t.fire("copy").defaultPrevented, true);
  assert.equal(t.fire("paste").defaultPrevented, true);
  assert.equal(t.fire("contextmenu").defaultPrevented, true);
  assert.deepEqual(pageSaw, [], "the page listener never saw the blocked events");
  assert.deepEqual(t.reports.map((r) => r.data.source ?? r.kind), ["key", "clipboard", "clipboard", "mouse"]);
  // leaving fullscreen is still reported although the page stops the event
  t.doc.fullscreenElement = {};
  t.win.dispatchEvent(new Event("fullscreenchange"));
  t.doc.fullscreenElement = null;
  t.win.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(t.reports.at(-1).kind, "page_fullscreen_exit");
});

test("listeners stay registered (inert) across unlock and a new lockdown, still ahead of page listeners", () => {
  const t = page();
  t.guard.setPolicy(POLICY);
  t.guard.setPolicy(null);
  assert.equal(t.key("c", { metaKey: true }).defaultPrevented, false, "inert without a policy");
  t.win.addEventListener("keydown", (e) => e.stopImmediatePropagation(), true);
  t.guard.setPolicy(POLICY);
  assert.equal(t.key("c", { metaKey: true }).defaultPrevented, true);
});

test("a bad editor_selector fails closed: no throw, editor shortcuts stay blocked, no CSS injection", () => {
  for (const editor_selector of ["[", "textarea{}*{user-select:text}", 42, null, "", "x".repeat(2000)]) {
    const t = page();
    t.guard.setPolicy({ ...POLICY, editor_selector });
    const editor = { closest: () => ({}) }; // would count as an editor for any selector
    assert.equal(t.key("v", { metaKey: true }, editor).defaultPrevented, true, String(editor_selector));
    assert.ok(!String(t.doc.style?.textContent).includes("{}"), "no injected rule");
  }
});

test("a selector that throws in closest() at event time still blocks", () => {
  const t = page();
  t.guard.setPolicy(POLICY);
  const hostile = { closest: () => { throw new SyntaxError("x"); } };
  assert.equal(t.key("v", { metaKey: true }, hostile).defaultPrevented, true);
  assert.equal(t.fire("selectstart", {}, hostile).defaultPrevented, true);
});

test("policy shape: non-boolean flags count as on, junk allow-list entries are dropped", () => {
  const p = globalThis.SBGuard.sanitizePolicy({ block_shortcuts: "yes", block_clipboard: 0, block_context_menu: false, editor_selector: "textarea", editor_allow_combos: ["Mod+z", { x: 1 }, "<bad>"], editor_allow_mod_nav: "no" }, { querySelector: () => null });
  assert.equal(p.block_shortcuts, true);
  assert.equal(p.block_clipboard, true);
  assert.equal(p.block_context_menu, false);
  assert.equal(p.block_drag_drop, false, "absent = off, as the server always sends every flag");
  assert.deepEqual(p.editor_allow_combos, ["Mod+z"]);
  assert.equal(p.editor_allow_mod_nav, true);
  assert.equal(Object.isFrozen(p), true);
  assert.equal(globalThis.SBGuard.sanitizePolicy("junk", {}).editor_selector, null);
});
