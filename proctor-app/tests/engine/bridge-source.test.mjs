// The app's page script answers only requests labelled for the app. A SkillBrew browser extension that is still
// installed listens for the extension's label: it must never act on the app's requests (seen live: it answered first).
import assert from "node:assert/strict";
import test from "node:test";
import "../../src/engine/lib/origins.js";
import "../../src/engine/lib/bridge.js";

const win = {};
const event = (source) => ({ source: win, origin: "http://localhost:3001", data: { source, id: "r1", type: "lockdown_start", payload: {} } });

test("only requests labelled for the app are read", () => {
  const { parsePageMessage, PAGE_SOURCE } = globalThis.SBBridge;
  assert.equal(PAGE_SOURCE, "skillbrew-app-page");
  assert.equal(parsePageMessage(event("skillbrew-app-page"), win)?.type, "lockdown_start");
  assert.equal(parsePageMessage(event("skillbrew-page"), win), null, "the extension's label");
});
