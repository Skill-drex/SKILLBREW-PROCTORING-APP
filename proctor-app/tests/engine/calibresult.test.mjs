// Finding 5: the calibration result is rebuilt by the worker (lib/calibresult.js), never taken at its word.
import test from "node:test";
import assert from "node:assert/strict";
import { buildCalibration, sanitizeGazeModel, sanitizeGaze, CLIENT_MEASURED, EXTENSION_MEASURED } from "../../src/engine/lib/calibresult.js";
import { predict } from "../../src/engine/vendor/gaze/regression.js";

const LINEAR = { kind: "linear", mean: [0, 0], std: [1, 1], coef: [[0.5, 0.5], [0.1, 0], [0, 0.1]], lambda: 0.01, n: 40 };
const CLEAN_ENV = { ok: true, extensions_flagged: [], windows: 1, incognito_windows: 0, incognito_access: true, tabs: 1, display: { count: 1, mirroring: false } };
const HONEST = {
  session_id: "enr-1",
  display: { screen: { w: 1440, h: 900 }, device_pixel_ratio: 2 },
  camera: { label: "FaceTime HD", width: 1280, height: 720, mic: "MacBook Mic", mic_peak: 0.12 },
  face: { faces: 1, brightness: 120.5, pose: { yaw: 1.2, pitch: -3.4 } },
  gaze: { mode: "point", error_pct: 9.5, attempts: 1, viewport: { w: 1440, h: 800 }, model: LINEAR },
};

test("an honest result passes, and is marked as partly client-measured", () => {
  const c = buildCalibration(HONEST, CLEAN_ENV, { now: 123 });
  assert.equal(c.passed, true);
  assert.deepEqual(c.checks, { env: true, camera: true, face: true, gaze: true, alone: true });
  assert.equal(c.at, 123);
  assert.deepEqual(c.client_measured, CLIENT_MEASURED);
  assert.deepEqual(c.extension_measured, EXTENSION_MEASURED);
  assert.ok(c.client_measured.includes("gaze") && c.extension_measured.includes("env"));
  assert.deepEqual(c.gaze.model.coef, LINEAR.coef);
  assert.ok(Number.isFinite(predict(c.gaze.model, [0.1, 0.2])[0]));
});

test("passed:true from the page is ignored: recomputed from the measurements", () => {
  const forged = { ...HONEST, passed: true, camera: { label: "x" }, face: { faces: 2 } };
  const c = buildCalibration(forged, CLEAN_ENV);
  assert.equal(c.passed, false);
  assert.deepEqual(c.checks, { env: true, camera: false, face: false, gaze: true, alone: true });
  assert.equal(buildCalibration({ passed: true }, CLEAN_ENV).passed, false);
});

test("env and display come from the worker's own check, not from the page", () => {
  const pageLies = { ...HONEST, env: { ok: true, incognito_windows: 0 }, display: { count: 1, mirroring: false, screen: { w: 1, h: 1 } } };
  const c = buildCalibration(pageLies, { ...CLEAN_ENV, incognito_windows: 2, display: { count: 2, mirroring: true } });
  assert.equal(c.passed, false);
  assert.equal(c.env.ok, false);
  assert.equal(c.env.incognito_windows, 2);
  assert.deepEqual([c.display.count, c.display.mirroring], [2, true]);
  assert.deepEqual(c.display.screen, { w: 1, h: 1 }, "the screen size can only be measured by the page");
  const blocked = buildCalibration(HONEST, { ...CLEAN_ENV, extensions_flagged: [{ id: "rd", name: "Remote", reasons: ["remote_access"] }] });
  assert.deepEqual([blocked.passed, blocked.env.blocking_extensions], [false, ["rd"]]);
});

test("a forged gaze model is dropped unless predict() can evaluate it", () => {
  for (const model of [
    { kind: "linear" },
    { ...LINEAR, kind: "neural" },
    { ...LINEAR, coef: [[1, 1]] }, // wrong length for the kind
    { ...LINEAR, std: [1, 0] }, // division by zero
    { ...LINEAR, mean: [0, Infinity] },
    { ...LINEAR, coef: [[0, 0], [0, "1"], [0, 0]] },
    { ...LINEAR, mean: Array(40).fill(0), std: Array(40).fill(1) },
    "model",
    null,
  ]) {
    assert.equal(sanitizeGazeModel(model), null, JSON.stringify(model)?.slice(0, 60));
  }
  const poly = { kind: "poly2", mean: [0, 0], std: [1, 1], coef: Array.from({ length: 6 }, () => [0, 0]) };
  assert.equal(sanitizeGazeModel({ ...poly, extra: "x".repeat(1e5) }).extra, undefined);
  assert.equal(sanitizeGazeModel(poly).coef.length, 6);
});

test("gaze summary is made consistent: 'point' needs a small error, a model needs a usable one", () => {
  assert.equal(sanitizeGaze({ mode: "point", error_pct: 30, model: LINEAR }).mode, "zones");
  assert.equal(sanitizeGaze({ mode: "point", error_pct: null, model: LINEAR }).model, null);
  assert.equal(sanitizeGaze({ mode: "zones", error_pct: 80, model: LINEAR }).model, null);
  assert.ok(sanitizeGaze({ mode: "zones", error_pct: 25, model: LINEAR }).model);
  assert.equal(sanitizeGaze({ mode: "hacked" }).mode, null);
  const big = sanitizeGaze({ mode: "zones", error_pct: 20, attempts: 99, attempts_detail: Array(50).fill({ dot_samples: Array(500).fill(3), gate: { reasons: Array(50).fill("weak_iris"), metrics: { r: 0.4, junk: "x" } } }) });
  assert.equal(big.attempts, null);
  assert.equal(big.attempts_detail.length, 10);
  assert.equal(big.attempts_detail[0].dot_samples.length, 32);
  assert.equal(big.attempts_detail[0].gate.reasons.length, 10);
  assert.deepEqual(big.attempts_detail[0].gate.metrics, { r: 0.4 });
});

test("strings, numbers and lists are bounded; junk fields are dropped", () => {
  const c = buildCalibration({
    ...HONEST,
    session_id: "bad id!",
    camera: { label: "x".repeat(5000), width: 1e12, height: -1, mic: "\u0000mic", mic_peak: 7 },
    face: { faces: 1, brightness: 999, pose: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])), __proto__x: 1 },
    failures: Array.from({ length: 50 }, () => ({ step: "gaze".repeat(20), reason: { r: 1 }, error_pct: "9" })),
    second_person: { episodes: 2, max_faces: "3", total_ms: 10, first_at: 1, last_at: 2, junk: "x" },
    evil: "<script>",
  }, CLEAN_ENV);
  assert.equal(c.session_id, "");
  assert.equal(c.camera.label.length, 200);
  assert.deepEqual([c.camera.width, c.camera.height, c.camera.mic, c.camera.mic_peak], [null, null, "mic", null]);
  assert.equal(c.checks.camera, false);
  assert.equal(c.face.brightness, null);
  assert.equal(Object.keys(c.face.pose).length, 8);
  assert.equal(c.failures.length, 20);
  assert.deepEqual(c.failures[0], { step: "gaze".repeat(5), reason: null, error_pct: null });
  assert.deepEqual(c.second_person, { episodes: 2, max_faces: null, total_ms: 10, first_at: 1, last_at: 2 });
  assert.equal("evil" in c, false);
});

test("zone mode without a measured error, or with an unusable one, does not pass the gaze check", () => {
  const none = buildCalibration({ ...HONEST, gaze: { mode: "zones", error_pct: null } }, CLEAN_ENV);
  assert.deepEqual([none.passed, none.checks.gaze], [false, false]);
  const far = buildCalibration({ ...HONEST, gaze: { mode: "zones", error_pct: 55 } }, CLEAN_ENV);
  assert.deepEqual([far.passed, far.checks.gaze], [false, false]);
  const rough = buildCalibration({ ...HONEST, gaze: { mode: "zones", error_pct: 30, model: LINEAR } }, CLEAN_ENV);
  assert.deepEqual([rough.passed, rough.checks.gaze], [true, true]);
});

test("a second person on camera for a second or more fails calibration; a flicker does not", () => {
  const seen = buildCalibration({ ...HONEST, second_person: { episodes: 2, max_faces: 2, total_ms: 4200 } }, CLEAN_ENV);
  assert.deepEqual([seen.passed, seen.checks.alone], [false, false]);
  const flicker = buildCalibration({ ...HONEST, second_person: { episodes: 1, max_faces: 2, total_ms: 300 } }, CLEAN_ENV);
  assert.deepEqual([flicker.passed, flicker.checks.alone], [true, true]);
});

test("continuing without eye tracking passes only after enough failed tries, and keeps no model", () => {
  const skipped = buildCalibration({ ...HONEST, gaze: { mode: "unavailable", error_pct: null, attempts: 3, model: LINEAR } }, CLEAN_ENV);
  assert.deepEqual([skipped.passed, skipped.checks.gaze, skipped.gaze.mode, skipped.gaze.model], [true, true, "unavailable", null]);
  const tooSoon = buildCalibration({ ...HONEST, gaze: { mode: "unavailable", error_pct: null, attempts: 1 } }, CLEAN_ENV);
  assert.deepEqual([tooSoon.passed, tooSoon.checks.gaze], [false, false]);
});
