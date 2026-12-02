// The side panel / docked DevTools rule: an honest candidate must never get its strike.
import assert from "node:assert/strict";
import test from "node:test";
import { createIntegrity } from "../src/engine/lib/lockdown/integrity.js";

async function strikes({ toolbars, innerWidth, innerHeight, zoom = 1 }) {
  const recorded = [];
  const ctx = {
    ls: { test_tab_id: 1, window_id: 1, allowed_origin: "https://app.skillbrew.ai", server_state: "active", guard_misses: 0, panel_beats: 0 },
    chrome: {
      permissions: { contains: async () => true },
      tabs: { getZoom: async () => zoom, sendMessage: async () => ({ ok: true, w: innerWidth, h: innerHeight }) },
      windows: { get: async () => ({ state: "fullscreen", width: 1440, height: 900, toolbars }) },
    },
    record: async (type) => recorded.push(type),
  };
  const integrity = createIntegrity(ctx);
  for (let i = 0; i < 4; i++) await integrity.checkPageIntegrity();
  return recorded;
}

test("a toolbar that stays in window fullscreen (F11) is not a panel", async () => {
  assert.deepEqual(await strikes({ toolbars: true, innerWidth: 1440, innerHeight: 740 }), []);
});
test("a side panel is one strike in both kinds of fullscreen", async () => {
  for (const toolbars of [true, false]) assert.deepEqual(await strikes({ toolbars, innerWidth: 1040, innerHeight: 900 }), ["panel_open"]);
});
test("DevTools docked at the bottom of a fullscreen page are a strike", async () => {
  assert.deepEqual(await strikes({ toolbars: false, innerWidth: 1440, innerHeight: 500 }), ["panel_open"]);
});
test("zoom alone is never a strike", async () => {
  assert.deepEqual(await strikes({ toolbars: false, innerWidth: 1152, innerHeight: 720, zoom: 1.25 }), []);
});
