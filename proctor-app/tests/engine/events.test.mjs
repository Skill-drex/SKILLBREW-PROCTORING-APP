import test from "node:test";
import assert from "node:assert/strict";
import { createEventBuilder, severityOf, isFlagged, hostOf, isNewTabUrl } from "../../src/engine/lib/events.js";

test("builder produces the shared envelope with increasing seq", () => {
  const b = createEventBuilder({ startSeq: 10, now: () => 1234 });
  const e1 = b.build("TAB_CREATED", { tab_id: 1 });
  const e2 = b.build("HEARTBEAT");
  assert.deepEqual(e1, { seq: 11, type: "TAB_CREATED", t_wall: 1234, t_mono: null, payload: { tab_id: 1 } });
  assert.equal(e2.seq, 12);
  assert.deepEqual(e2.payload, {});
  assert.equal(b.seq, 12);
  assert.deepEqual(Object.keys(e1), ["seq", "type", "t_wall", "t_mono", "payload"]);
});
test("severity", () => {
  assert.equal(severityOf({ type: "TAB_UPDATED", payload: { flagged: true } }), "high");
  assert.equal(severityOf({ type: "FOCUS_LEFT_CHROME", payload: {} }), "high");
  assert.equal(severityOf({ type: "PAGE_CLIPBOARD", payload: { action: "paste" } }), "high");
  assert.equal(severityOf({ type: "HEARTBEAT", payload: {} }), "info");
  assert.equal(severityOf({ type: "DISPLAY_CHANGED", payload: { count: 2 } }), "high");
  assert.equal(severityOf({ type: "EXTENSIONS_SNAPSHOT", payload: { extensions: [{ development: true }] } }), "high");
});
test("helpers", () => {
  assert.equal(isFlagged({ payload: { flagged: true } }), true);
  assert.equal(isFlagged({ payload: {} }), false);
  assert.equal(hostOf("https://a.b.com/x"), "a.b.com");
  assert.equal(hostOf("garbage"), "");
  assert.equal(isNewTabUrl("chrome://newtab/"), true);
  assert.equal(isNewTabUrl("https://x.com"), false);
});
