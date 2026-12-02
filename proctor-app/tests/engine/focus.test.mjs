import test from "node:test";
import assert from "node:assert/strict";
import { initialFocus, focusChanged, focusDebounceElapsed, FOCUS_DEBOUNCE_MS } from "../../src/engine/lib/focus.js";
import { diffWindowStates } from "../../src/engine/lib/windows.js";

test("NONE followed quickly by a real window records no FOCUS_LEFT_CHROME", () => {
  let r = focusChanged(initialFocus(), { none: true, now: 1000 });
  assert.deepEqual(r.action, { arm: true });
  assert.equal(r.focus.pendingNoneAt, 1000);
  // timer has not fired yet; the real window arrives 100 ms later
  r = focusChanged(r.focus, { none: false, windowId: 7, now: 1100 });
  assert.equal(r.action.cancel, true);
  assert.equal(r.action.record.type, "WINDOW_FOCUSED");
  assert.deepEqual(r.focus, initialFocus());
  // a late timer finds nothing pending
  assert.equal(focusDebounceElapsed(r.focus, 1500).action, null);
});

test("NONE with no real window within 400 ms becomes FOCUS_LEFT_CHROME backdated to the NONE time", () => {
  const r1 = focusChanged(initialFocus(), { none: true, now: 5000 });
  assert.equal(focusDebounceElapsed(r1.focus, 5000 + FOCUS_DEBOUNCE_MS - 1).action, null);
  const r2 = focusDebounceElapsed(r1.focus, 5000 + FOCUS_DEBOUNCE_MS);
  assert.equal(r2.action.record.type, "FOCUS_LEFT_CHROME");
  assert.equal(r2.action.t_wall, 5000);
  assert.equal(r2.action.countLeft, true);
  assert.deepEqual(r2.focus, { pendingNoneAt: null, leftAt: 5000 });
});

test("return after a confirmed leave reports duration from the backdated time; repeated NONE is ignored", () => {
  const left = focusDebounceElapsed(focusChanged(initialFocus(), { none: true, now: 5000 }).focus, 5400).focus;
  assert.equal(focusChanged(left, { none: true, now: 6000 }).action, null);
  const back = focusChanged(left, { none: false, windowId: 3, now: 8000 });
  assert.equal(back.action.record.type, "FOCUS_RETURNED");
  assert.equal(back.action.record.payload.duration_ms, 3000);
  assert.equal(back.action.durationMs, 3000);
  assert.deepEqual(back.focus, initialFocus());
});

test("plain focus change between windows is WINDOW_FOCUSED", () => {
  const r = focusChanged(initialFocus(), { none: false, windowId: 2, now: 1 });
  assert.equal(r.action.record.type, "WINDOW_FOCUSED");
  assert.equal(r.action.cancel, undefined);
});

test("diffWindowStates finds minimize/restore on known windows and lists unseen ones", () => {
  const known = new Map([[1, { state: "normal" }], [2, { state: "maximized" }]]);
  const { changes, unseen } = diffWindowStates(known, [
    { id: 1, state: "minimized" },
    { id: 2, state: "maximized" },
    { id: 3, state: "normal" },
  ]);
  assert.deepEqual(changes.map((c) => [c.window.id, c.previous_state]), [[1, "normal"]]);
  assert.deepEqual(unseen.map((w) => w.id), [3]);
});
