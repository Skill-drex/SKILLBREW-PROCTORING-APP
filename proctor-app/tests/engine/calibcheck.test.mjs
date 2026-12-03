import test from "node:test";
import assert from "node:assert/strict";
import { evaluateEnvironment, evaluateMedia, evaluateFaceFrame, gazeOutcome, usableDots, FACE_STABLE_FRAMES, MIC_MIN_LEVEL } from "../../src/engine/lib/calibcheck.js";

const env = (over = {}) => ({ display: { count: 1, mirroring: false }, incognito_windows: 0, extensions_flagged: [], ...over });

test("environment passes with one screen, no incognito, no risky extensions", () => {
  const v = evaluateEnvironment(env());
  assert.equal(v.ok, true);
  assert.ok(v.items.every((i) => i.status === "ok"));
});

test("environment fails on a second screen, mirroring or incognito", () => {
  assert.equal(evaluateEnvironment(env({ display: { count: 2, mirroring: false } })).ok, false);
  assert.equal(evaluateEnvironment(env({ display: { count: 1, mirroring: true } })).ok, false);
  assert.equal(evaluateEnvironment(env({ incognito_windows: 1 })).ok, false);
  // Without incognito access the extension cannot see incognito windows, so a 0 count proves nothing.
  assert.equal(evaluateEnvironment(env({ incognito_access: false })).ok, false);
  assert.equal(evaluateEnvironment(env({ incognito_access: true })).ok, true);
});

test("remote / recording extensions block, AI assistants only warn", () => {
  const blocking = evaluateEnvironment(env({ extensions_flagged: [{ id: "a", name: "AnyDesk", reasons: ["remote_access"] }] }));
  assert.equal(blocking.ok, false);
  assert.deepEqual(blocking.blocking_extensions, ["a"]);
  const warn = evaluateEnvironment(env({ extensions_flagged: [{ id: "b", name: "Claude", reasons: ["ai_assistant"] }] }));
  assert.equal(warn.ok, true);
  assert.deepEqual(warn.warning_extensions, ["b"]);
  assert.ok(warn.items.some((i) => i.status === "warn"));
});

test("unreadable display count warns but does not block", () => {
  const v = evaluateEnvironment(env({ display: null }));
  assert.equal(v.ok, true);
  assert.equal(v.items[0].status, "warn");
});

test("media needs live camera, live mic and a heard sound", () => {
  assert.equal(evaluateMedia({ videoLive: true, audioLive: true, peakLevel: MIC_MIN_LEVEL }).ok, true);
  assert.equal(evaluateMedia({ videoLive: false, audioLive: true, peakLevel: 1 }).ok, false);
  assert.equal(evaluateMedia({ videoLive: true, audioLive: true, peakLevel: 0 }).ok, false);
});

test("face passes only after enough consecutive good frames", () => {
  const good = { faces: 1, framing: { ok: true, reasons: [] } };
  let stable = 0;
  let v;
  for (let i = 0; i < FACE_STABLE_FRAMES; i++) {
    v = evaluateFaceFrame(good, stable);
    stable = v.stableFrames;
  }
  assert.equal(v.ok, true);
  const reset = evaluateFaceFrame({ faces: 2, framing: null }, stable);
  assert.equal(reset.ok, false);
  assert.equal(reset.stableFrames, 0);
});

test("face reports the specific problem", () => {
  const labels = (f) => evaluateFaceFrame(f, 0).items.filter((i) => i.status === "bad").map((i) => i.label);
  assert.match(labels({ faces: 0 })[0], /No face/);
  assert.match(labels({ faces: 2 })[0], /More than one face/);
  assert.match(labels({ faces: 1, framing: { reasons: ["off_centre"] } })[0], /centre/);
  assert.match(labels({ faces: 1, framing: { reasons: ["dark"] } })[0], /dark/i);
});

test("gaze: accurate -> point mode; first failure retries; a rough second try -> zone mode", () => {
  assert.deepEqual(gazeOutcome({ errorPct: 8, qualityOk: true, failures: 0 }), { mode: "point", passed: true, retry: false });
  const first = gazeOutcome({ errorPct: 25, qualityOk: true, failures: 0 });
  assert.equal(first.retry, true);
  assert.equal(first.reason, "inaccurate");
  const rough = gazeOutcome({ errorPct: 30, qualityOk: true, failures: 1 });
  assert.deepEqual([rough.mode, rough.passed, rough.retry], ["zones", true, false]);
});

test("gaze: eye tracking that never calibrated does not pass, it stops for the candidate to try again", () => {
  const failed = gazeOutcome({ errorPct: null, qualityOk: false, failures: 1 });
  assert.deepEqual([failed.mode, failed.passed, failed.retry, failed.reason], [null, false, false, "failed"]);
  const tooFar = gazeOutcome({ errorPct: 55, qualityOk: true, failures: 1 });
  assert.deepEqual([tooFar.passed, tooFar.retry], [false, false]);
});

test("second person during calibration is remembered after they leave", async () => {
  const { createSecondPersonTracker } = await import("../../src/engine/lib/calibcheck.js");
  let wall = 1000;
  const t = createSecondPersonTracker(() => wall);
  t.update(1, 0);
  assert.equal(t.seen(), false);
  t.update(2, 100); wall = 1100;
  t.update(2, 600); wall = 1600;
  t.update(1, 900);
  t.update(1, 2000);
  assert.equal(t.seen(), true);
  const s = t.summary(2000);
  assert.deepEqual({ episodes: s.episodes, max_faces: s.max_faces, total_ms: s.total_ms, first_at: s.first_at }, { episodes: 1, max_faces: 2, total_ms: 800, first_at: 1000 });
  t.update(3, 3000);
  assert.equal(t.summary(3500).episodes, 2);
  assert.equal(t.summary(3500).max_faces, 3);
  assert.equal(t.summary(3500).total_ms, 1300);
});

test("pickFallbackMic prefers a real built-in mic, skips tried ones and leaves aliases for last", async () => {
  const { pickFallbackMic } = await import("../../src/engine/lib/calibcheck.js");
  const mic = (deviceId, label) => ({ kind: "audioinput", deviceId, label });
  const devices = [
    mic("default", "Default - Drex Microphone"),
    mic("iphone", "Drex Microphone"),
    mic("usb", "USB Audio"),
    mic("mac", "MacBook Air Microphone (Built-in)"),
    { kind: "videoinput", deviceId: "cam", label: "MacBook Air Camera" },
  ];
  assert.equal(pickFallbackMic(devices, new Set(["iphone"])).deviceId, "mac");
  assert.equal(pickFallbackMic(devices, new Set(["iphone", "mac"])).deviceId, "usb");
  assert.equal(pickFallbackMic(devices, new Set(["iphone", "mac", "usb"])).deviceId, "default");
  assert.equal(pickFallbackMic(devices, new Set(["iphone", "mac", "usb", "default"])), null);
});

test("usableDots drops a few starved dots but rejects a run that lost too many", () => {
  const dot = (n) => ({ target: [0.5, 0.5], feats: Array.from({ length: n }, () => [0]) });
  assert.equal(usableDots([dot(6), dot(1), dot(6)], 4, 1).length, 2);
  assert.equal(usableDots([dot(6), dot(1), dot(0)], 4, 1), null);
  assert.equal(usableDots([], 4, 3), null);
});
