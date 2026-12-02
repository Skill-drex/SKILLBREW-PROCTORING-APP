import test from "node:test";
import assert from "node:assert/strict";
import { auditExtensions, classifyExtension } from "../../src/engine/lib/extaudit.js";

const ext = (o) => ({ id: "x".repeat(32), name: "Some tool", enabled: true, type: "extension", installType: "normal", permissions: [], ...o });

test("flags remote access, screenshot/recording, AI assistants, capture permissions, unpacked dev extensions", () => {
  assert.deepEqual(classifyExtension(ext({ name: "Chrome Remote Desktop" })).reasons, ["remote_access"]);
  assert.ok(classifyExtension(ext({ name: "Awesome Screenshot & Screen Recorder" })).reasons.includes("screenshot_or_recording"));
  assert.ok(classifyExtension(ext({ name: "ChatGPT for Google" })).reasons.includes("ai_assistant"));
  assert.ok(classifyExtension(ext({ name: "Homework answer helper" })).reasons.includes("ai_assistant"));
  const cap = classifyExtension(ext({ permissions: ["tabCapture", "storage"] }));
  assert.deepEqual(cap.reasons, ["capture_permission"]);
  assert.deepEqual(cap.permissions, ["tabCapture"]);
  assert.deepEqual(classifyExtension(ext({ installType: "development" })).reasons, ["unpacked_development"]);
  assert.deepEqual(classifyExtension(ext({ name: "uBlock Origin" })).reasons, []);
});

test("auditExtensions skips ourselves, disabled, themes and allow-listed ids", () => {
  const all = [
    ext({ id: "own", name: "SkillBrew ChatGPT" }),
    ext({ id: "a", name: "ChatGPT Sidebar" }),
    ext({ id: "b", name: "Screen Recorder", enabled: false }),
    ext({ id: "c", name: "AI theme", type: "theme" }),
    ext({ id: "d", name: "Copilot helper" }),
    ext({ id: "e", name: "Plain" }),
  ];
  assert.deepEqual(auditExtensions(all, { ownId: "own", allowIds: ["d"] }).map((e) => e.id), ["a"]);
});

test("side-panel extensions and extensions that read every site are flagged even when renamed", async () => {
  const { classifyExtension } = await import("../../src/engine/lib/extaudit.js");
  assert.ok(classifyExtension({ name: "Notes Helper", permissions: ["sidePanel"], hostPermissions: [] }).reasons.includes("side_panel"));
  assert.ok(classifyExtension({ name: "Dark Mode", permissions: [], hostPermissions: ["<all_urls>"] }).reasons.includes("reads_all_sites"));
  assert.ok(classifyExtension({ name: "Dark Mode", permissions: [], hostPermissions: ["*://*/*"] }).reasons.includes("reads_all_sites"));
  assert.deepEqual(classifyExtension({ name: "Shop Coupons", permissions: ["storage"], hostPermissions: ["https://shop.example/*"] }).reasons, []);
});
