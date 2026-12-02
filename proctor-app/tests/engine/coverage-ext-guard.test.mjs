import test from "node:test";
import assert from "node:assert/strict";
import "../../src/engine/lib/shortcuts.js";
import "../../src/engine/lib/guard.js";

const { create, defaultProbe } = globalThis.SBGuard;
const POLICY = { block_shortcuts: true, block_context_menu: true, block_clipboard: true, block_selection: true, block_drag_drop: true, beforeunload_prompt: true, detect_devtools: true, editor_selector: "textarea", editor_allow_mod_nav: true, editor_allow_combos: [] };

function setup({ policy = POLICY, doc: docOver, win: winOver, ...rest } = {}) {
  const win = Object.assign(new EventTarget(), { outerWidth: 1200, innerWidth: 1200, outerHeight: 800, innerHeight: 800 }, winOver);
  if (!("top" in win)) win.top = win; // the top frame unless a test says otherwise
  const style = { remove() { this.removed = true; } };
  const doc = Object.assign(new EventTarget(), { fullscreenElement: null, documentElement: { appendChild() {} }, createElement: () => style }, docOver);
  const reports = [];
  const g = create({ win, doc, report: (kind, data) => reports.push({ kind, data }), setTimer: () => 1, clearTimer: () => {}, ...rest });
  if (policy) g.setPolicy(policy);
  const fire = (type, props = {}) => {
    const ev = new Event(type, { cancelable: true, bubbles: true });
    for (const [k, v] of Object.entries(props)) Object.defineProperty(ev, k, { value: v, configurable: true, writable: true });
    win.dispatchEvent(ev);
    return ev;
  };
  return { win, doc, g, reports, fire };
}

test("beforeinput: replacement text from dataTransfer, missing data, composition", () => {
  const t = setup();
  const long = "x".repeat(41);
  assert.equal(t.fire("beforeinput", { inputType: "insertText", data: null, dataTransfer: { getData: () => long } }).defaultPrevented, true);
  assert.equal(t.fire("beforeinput", { inputType: "insertText", data: null, dataTransfer: {} }).defaultPrevented, false); // no getData
  assert.equal(t.fire("beforeinput", { inputType: "insertText", data: null }).defaultPrevented, false); // no dataTransfer
  assert.equal(t.fire("beforeinput", { inputType: "insertReplacementText", data: "a".repeat(40) }).defaultPrevented, false); // exactly the limit
  assert.equal(t.fire("beforeinput", { inputType: "insertText", data: long, isComposing: true }).defaultPrevented, false);
  assert.equal(t.fire("beforeinput", { inputType: "insertFromPaste" }).defaultPrevented, true);
  assert.equal(t.fire("beforeinput", { inputType: "deleteContentBackward" }).defaultPrevented, false);
  assert.deepEqual(t.reports.map((r) => r.data.combo), ["large_text_insert", "insertFromPaste"]);
});

test("each handler is inert when its policy flag is off", () => {
  const off = Object.fromEntries(Object.keys(POLICY).map((k) => [k, k === "editor_selector" ? "textarea" : false]));
  const t = setup({ policy: off });
  const key = { key: "c", code: "KeyC", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, composedPath: () => [{}] };
  assert.equal(t.fire("keydown", key).defaultPrevented, false);
  assert.equal(t.fire("keyup", key).defaultPrevented, false);
  for (const type of ["contextmenu", "copy", "cut", "paste", "dragstart", "drop"]) assert.equal(t.fire(type).defaultPrevented, false, type);
  assert.equal(t.fire("beforeinput", { inputType: "insertFromPaste" }).defaultPrevented, false);
  assert.equal(t.fire("selectstart", { composedPath: () => [{}] }).defaultPrevented, false);
  assert.equal(t.fire("beforeunload").returnValue, true);
  assert.deepEqual(t.reports, []);
});

test("events without composedPath fall back to the target", () => {
  const t = setup();
  const target = { closest: (sel) => (sel === "textarea" ? {} : null) };
  const ev = t.fire("keydown", { key: "Backspace", code: "Backspace", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, target, composedPath: undefined });
  assert.equal(ev.defaultPrevented, false); // allowed editor navigation (Ctrl+Backspace) found through ev.target
  const sel = t.fire("selectstart", { target, composedPath: undefined });
  assert.equal(sel.defaultPrevented, false);
  const outside = t.fire("selectstart", { target: {}, composedPath: undefined });
  assert.equal(outside.defaultPrevented, true);
  assert.equal(t.fire("selectstart", { target: null, composedPath: () => [] }).defaultPrevented, true);
});

test("policy changes: a second setPolicy keeps one set of listeners; clearing twice is harmless; style needs a real document", () => {
  const t = setup({ policy: null });
  t.g.setPolicy(null); // never installed
  assert.equal(t.g.active, false);
  t.g.setPolicy(POLICY);
  t.g.setPolicy({ ...POLICY, block_context_menu: false }); // live update
  assert.equal(t.g.active, true);
  assert.equal(t.fire("contextmenu").defaultPrevented, false);
  t.g.setPolicy(null);
  t.g.setPolicy(null);
  assert.equal(t.g.active, false);
  assert.equal(t.fire("copy").defaultPrevented, false);
  // a document without createElement / documentElement (an XML or detached frame): no style, still guarded
  const bare = setup({ doc: { createElement: undefined, documentElement: undefined } });
  assert.equal(bare.g.active, true);
  const noRoot = setup({ doc: { documentElement: null } });
  assert.equal(noRoot.g.active, true);
  assert.equal(noRoot.fire("copy").defaultPrevented, true);
});

test("a fullscreenchange that arrives after the guard was switched off is ignored", () => {
  let listener;
  const doc = { documentElement: { appendChild() {} }, createElement: () => ({ remove() {} }), fullscreenElement: null };
  const win = { addEventListener: (t, fn) => t === "fullscreenchange" && (listener = fn) };
  const reports = [];
  const g = create({ win, doc, report: (k) => reports.push(k) });
  g.setPolicy(POLICY);
  g.setPolicy(null);
  listener();
  assert.deepEqual(reports, []);
});

test("devtools: default probe reads window gaps and timing; default timer is a real interval that uninstall clears", () => {
  const perf = (...times) => ({ now: () => times.shift() });
  assert.equal(defaultProbe({}, perf(0, 1)), null); // no dimensions at all
  assert.equal(defaultProbe({ outerWidth: 1500, innerWidth: 1200 }, perf(0, 1)), "size");
  assert.equal(defaultProbe({ outerHeight: 1200, innerHeight: 800 }, perf(0, 1)), "size");
  assert.equal(defaultProbe({ outerWidth: 1000, innerWidth: 1000 }, perf(0, 101)), "debugger");
  assert.equal(defaultProbe({ outerWidth: 1000, innerWidth: 1000 }, perf(0, 100)), null); // exactly the threshold
  // guard with the default probe and timer: win.performance, then the global one
  const t = setup({ probe: undefined, setTimer: undefined, clearTimer: undefined, win: { performance: { now: () => 0 } } }); // the real default timer
  t.g.checkDevtools();
  t.g.checkDevtools();
  assert.deepEqual(t.reports, []);
  const t2 = setup({ win: { outerWidth: 2000, innerWidth: 1000, performance: undefined } });
  t2.g.setZoom(1);
  t2.g.checkDevtools();
  t2.g.checkDevtools(); // already open: reported once
  assert.equal(t2.reports.filter((r) => r.kind === "devtools_open").length, 1);
  t2.g.setPolicy({ ...POLICY, detect_devtools: false });
  t2.g.checkDevtools(); // off by policy
  const via = setup({ probe: (win, perf) => (perf.now() >= 0 ? "debugger" : null), win: { performance: undefined } });
  via.g.checkDevtools();
  assert.equal(via.reports[0].data.via, "debugger");
  t.g.setPolicy(null); // clears the real interval
  t2.g.setPolicy(null);
  via.g.setPolicy(null);
});

test("devtools size probe is zoom-compensated: no false positive at 100/125/150/175 %, docked DevTools still found", () => {
  const perf = () => ({ now: () => 0 });
  for (const zoom of [1, 1.25, 1.5, 1.75]) {
    // fullscreen 1440x900 window; the page is 1440/zoom CSS px wide
    const plain = { outerWidth: 1440, outerHeight: 900, innerWidth: 1440 / zoom, innerHeight: 900 / zoom };
    assert.equal(defaultProbe(plain, perf(), zoom), null, `plain ${zoom}`);
    const dockedSide = { ...plain, innerWidth: (1440 - 500) / zoom }; // DevTools docked right, 500 px
    assert.equal(defaultProbe(dockedSide, perf(), zoom), "size", `side ${zoom}`);
    const dockedBottom = { ...plain, innerHeight: (900 - 400) / zoom };
    assert.equal(defaultProbe(dockedBottom, perf(), zoom), "size", `bottom ${zoom}`);
    // without compensation a zoomed page would have looked like open DevTools
    if (zoom > 1.1) assert.equal(defaultProbe(plain, perf()), "size");
  }
});

test("setZoom feeds the probe through the guard; invalid values are ignored", () => {
  const seen = [];
  const t = setup({ probe: (win, p, zoom) => (seen.push(zoom), null) });
  t.g.checkDevtools();
  t.g.setZoom(1.5);
  t.g.setZoom(NaN);
  t.g.setZoom(0);
  t.g.setZoom("2");
  t.g.setZoom(null);
  t.g.checkDevtools();
  assert.deepEqual(seen, [null, 1.5]); // null = not known yet
});

test("zoom unknown: the size probe is skipped (no false devtools_open at 125 % before the relay/heartbeat brings the zoom)", () => {
  const perf = () => ({ now: () => 0 });
  // fullscreen 1440x900 window at 150 % zoom: the page is 960x600 CSS px
  const zoomed = { outerWidth: 1440, outerHeight: 900, innerWidth: 960, innerHeight: 600 };
  assert.equal(defaultProbe(zoomed, perf(), null), null);
  const t = setup({ probe: undefined, win: { ...zoomed, performance: { now: () => 0 } } });
  t.g.checkDevtools(); // lockdown just started; zoom not known
  assert.deepEqual(t.reports, []);
  t.g.setZoom(1.5); // relay / heartbeat: compensated, still clean
  t.g.checkDevtools();
  assert.deepEqual(t.reports, []);
  t.win.innerWidth = 600; // DevTools docked right (~540 px) is still found once the zoom is known
  t.g.checkDevtools();
  assert.deepEqual(t.reports, [{ kind: "devtools_open", data: { via: "size" } }]);
});

test("devtools probe runs only in the top frame: a narrow iframe (or a cross-origin top) never reports devtools_open", () => {
  const frameWin = { outerWidth: 1440, outerHeight: 900, innerWidth: 400, innerHeight: 300, performance: { now: () => 0 } };
  const probes = [];
  const frame = setup({ probe: (...a) => (probes.push(a), "size"), win: { ...frameWin, top: {} } });
  frame.g.setZoom(1);
  frame.g.checkDevtools();
  assert.deepEqual(frame.reports, []);
  assert.equal(probes.length, 0);
  // a cross-origin top throws on access in some cases: treated as a frame
  const xo = setup({ probe: () => "size", win: frameWin });
  Object.defineProperty(xo.win, "top", { get() { throw new Error("SecurityError"); } });
  xo.g.setZoom(1);
  xo.g.checkDevtools();
  assert.deepEqual(xo.reports, []);
  // the same sizes in the top frame are reported
  const top = setup({ probe: undefined, win: frameWin });
  top.g.setZoom(1);
  top.g.checkDevtools();
  assert.deepEqual(top.reports, [{ kind: "devtools_open", data: { via: "size" } }]);
});
