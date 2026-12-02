import test from "node:test";
import assert from "node:assert/strict";
import "../../src/engine/lib/shortcuts.js";

const { decide, comboOf, isSafeCombo } = globalThis.SBShortcuts;
const key = (k, mods = {}, code) => ({ key: k, code: code ?? (k.length === 1 ? `Key${k.toUpperCase()}` : k), ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });
const POLICY = { editor_allow_mod_nav: true, editor_allow_combos: [] };
const blocked = (ev, ctx = {}, policy = POLICY) => decide(ev, ctx, policy).block;

test("comboOf names modifiers per platform and never includes text", () => {
  assert.equal(comboOf(key("c", { metaKey: true }), true), "Cmd+c");
  assert.equal(comboOf(key("c", { ctrlKey: true }), false), "Ctrl+c");
  assert.equal(comboOf(key("i", { metaKey: true, altKey: true }, "KeyI"), true), "Opt+Cmd+i");
  assert.equal(comboOf(key("I", { ctrlKey: true, shiftKey: true }, "KeyI"), false), "Ctrl+Shift+i");
  assert.equal(comboOf(key("1", { metaKey: true }, "Digit1"), true), "Cmd+1");
  assert.equal(comboOf(key(" ", { metaKey: true }, "Space"), true), "Cmd+Space");
  assert.ok(isSafeCombo("Cmd+Space") && isSafeCombo("Ctrl+Shift+i") && !isSafeCombo("a".repeat(41)) && !isSafeCombo("<script>"));
});

test("every shortcut in the lockdown list is blocked outside the editor (Cmd and Ctrl)", () => {
  for (const mod of ["metaKey", "ctrlKey"]) {
    for (const k of ["c", "v", "x", "a", "p", "s", "f", "u", "r", "l", "k", "o", "h", "m", "t", "n", "w", "q", "z", "j", "d", "e", "g", "b", "i"]) {
      assert.ok(blocked(key(k, { [mod]: true })), `${mod}+${k}`);
    }
    for (let d = 1; d <= 9; d++) assert.ok(blocked(key(String(d), { [mod]: true }, `Digit${d}`)), `${mod}+${d}`);
  }
});

test("function keys, PrintScreen, Escape, DevTools combos and history navigation are blocked", () => {
  for (let i = 1; i <= 12; i++) assert.ok(blocked(key(`F${i}`)), `F${i}`);
  assert.ok(blocked(key("PrintScreen")));
  assert.ok(blocked(key("Escape")));
  assert.ok(blocked(key("ContextMenu")));
  assert.ok(blocked(key("F10", { shiftKey: true })));
  assert.ok(blocked(key("i", { metaKey: true, altKey: true }), {}, POLICY)); // Cmd+Opt+I
  assert.ok(blocked(key("I", { ctrlKey: true, shiftKey: true }, "KeyI"))); // Ctrl+Shift+I
  assert.ok(blocked(key("J", { ctrlKey: true, shiftKey: true }, "KeyJ")));
  assert.ok(blocked(key("c", { ctrlKey: true, shiftKey: true })));
  assert.ok(blocked(key("ArrowLeft", { altKey: true })));
  assert.ok(blocked(key("ArrowRight", { altKey: true })));
  assert.ok(blocked(key("[", { metaKey: true }, "BracketLeft")));
  assert.ok(blocked(key("Insert", { shiftKey: true })));
  assert.ok(blocked(key("Insert", { ctrlKey: true })));
  assert.ok(blocked(key("Delete", { shiftKey: true })));
});

test("plain typing, Backspace, arrows and Tab are allowed; lone modifier presses are not logged as blocked", () => {
  for (const k of ["a", "Z", "5", "Backspace", "ArrowLeft", "Tab", "Enter", " ", "Delete"]) assert.equal(blocked(key(k), {}), false, k);
  assert.equal(blocked(key("A", { shiftKey: true }), { editable: true }), false);
  for (const k of ["Control", "Alt", "Shift", "Meta"]) assert.equal(decide(key(k, { metaKey: true }), {}, POLICY).reason, "modifier_only");
  assert.equal(blocked({ ...key("a", { metaKey: true }), isComposing: true }, { editable: true }), false);
});

test("inside the editor: typing allowed, shortcuts blocked, platform word/line navigation allowed", () => {
  const ed = { editable: true, isMac: true };
  assert.equal(blocked(key("a"), ed), false);
  assert.equal(blocked(key("Backspace"), ed), false);
  assert.equal(blocked(key("c", { metaKey: true }), ed), true);
  assert.equal(blocked(key("v", { metaKey: true }), ed), true);
  assert.equal(blocked(key("a", { metaKey: true }), ed), true); // select all
  assert.equal(blocked(key("z", { metaKey: true }), ed), true); // undo is blocked unless allow-listed
  assert.equal(blocked(key("ArrowLeft", { altKey: true }), ed), false); // mac: word left
  assert.equal(blocked(key("ArrowLeft", { metaKey: true }), ed), false); // mac: line start
  assert.equal(blocked(key("ArrowLeft", { ctrlKey: true }), ed), true); // mac: Ctrl+Arrow = Mission Control spaces
  const win = { editable: true, isMac: false };
  assert.equal(blocked(key("ArrowLeft", { ctrlKey: true }), win), false); // win: word left
  assert.equal(blocked(key("ArrowLeft", { altKey: true }), win), true); // win: history back
  assert.equal(blocked(key("F5"), win), true);
  assert.equal(blocked(key("Escape"), win), true);
});

test("policy: editor_allow_mod_nav off, allow-listed combos (Mod = Cmd on mac, Ctrl elsewhere), AltGr in the editor", () => {
  const ed = { editable: true, isMac: true };
  assert.equal(blocked(key("ArrowLeft", { altKey: true }), ed, { editor_allow_mod_nav: false }), true);
  const allow = { editor_allow_mod_nav: true, editor_allow_combos: ["Mod+z", "Mod+Shift+z"] };
  assert.equal(blocked(key("z", { metaKey: true }), ed, allow), false);
  assert.equal(blocked(key("Z", { metaKey: true, shiftKey: true }, "KeyZ"), ed, allow), false);
  assert.equal(blocked(key("z", { ctrlKey: true }), { editable: true, isMac: false }, allow), false);
  assert.equal(blocked(key("z", { ctrlKey: true }), ed, allow), true); // Ctrl+Z on mac is not Mod+z
  assert.equal(blocked(key("c", { metaKey: true }), ed, allow), true);
  const altGr = { ...key("@", { ctrlKey: true, altKey: true }, "KeyQ"), getModifierState: (m) => m === "AltGraph" };
  assert.equal(blocked(altGr, { editable: true }), false);
  assert.equal(blocked(altGr, { editable: false }), true);
});
