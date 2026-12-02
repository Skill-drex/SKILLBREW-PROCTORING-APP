// Quality gates: pre-flight framing / light check and a post-calibration check that the iris really moved with the
// targets (and not just the head). Every failure carries a specific tip; the retry policy falls back to zone-only.
import { FEATURE_IDX } from "./features.js";

export const MIN_IRIS_R = 0.5;
export const MIN_EYE_R = 0.3; // each eye on its own must agree with the other in sign and reach this |r|
export const HEAD_DOMINANT_R = 0.6; // |r(yaw, target x)| above this and above the iris |r| = "moved the head, not the eyes"
export const MAX_FACE_OFFSET = 0.3; // |head x or y| / |z|: how far the face sits from the camera axis
export const MIN_BRIGHTNESS = 70; // mean luma 0..255 of the face area
export const MAX_FAILURES = 2;

export const TIP_TEXT = {
  no_face: "No face found. Look at the camera and make sure your whole face is in view.",
  off_centre: "Centre your face in the camera view, then try again.",
  dark: "Not enough light on your face. Face a window or lamp, avoid light only from behind you.",
  head_moved: "Move your eyes, not your head. Keep your head still and only look at each dot.",
  weak_iris: "The eyes barely moved with the dots. Sit 50-70 cm from the screen, light your face evenly, avoid reflective glasses and look right at the centre of each dot.",
  validation_failed: "The check dots were not followed closely enough. Keep your head still, light your face evenly, avoid reflective glasses and look right at the centre of each dot.",
  no_data: "Too few usable frames were captured. Keep your face in view and avoid long blinks.",
};

export function pearson(a, b) {
  const n = a.length;
  if (n < 3) return NaN;
  const ma = a.reduce((s, v) => s + v, 0) / n;
  const mb = b.reduce((s, v) => s + v, 0) / n;
  let c = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    c += (a[i] - ma) * (b[i] - mb);
    va += (a[i] - ma) ** 2;
    vb += (b[i] - mb) ** 2;
  }
  return va > 0 && vb > 0 ? c / Math.sqrt(va * vb) : 0;
}

/**
 * Before the dots start. pose: { x, y, z } head translation (null = no face), brightness: mean luma 0..255 or null.
 * Returns { ok, reasons, tip }.
 */
export function checkFraming({ pose, brightness = null }) {
  const reasons = [];
  if (!pose) {
    reasons.push("no_face");
  } else {
    const z = Math.abs(pose.z) || 1;
    if (Math.abs(pose.x) / z > MAX_FACE_OFFSET || Math.abs(pose.y) / z > MAX_FACE_OFFSET) reasons.push("off_centre");
  }
  if (brightness != null && brightness < MIN_BRIGHTNESS) reasons.push("dark");
  return verdict(reasons);
}

/**
 * After the calibration dots. points: [{ target: [x, y], median: feature vector }] (per-dot medians).
 * Passes when |r(mean iris x, target x)| > MIN_IRIS_R, both eyes agree on the direction of that correlation, and the
 * head did not do the work (see HEAD_DOMINANT_R).
 */
export function evaluateCalibrationQuality(points, { minIrisR = MIN_IRIS_R } = {}) {
  const usable = points.filter((p) => p.median?.length >= 4);
  if (usable.length < 4) return { ...verdict(["no_data"]), metrics: {} };
  const tx = usable.map((p) => p.target[0]);
  const irisR = pearson(usable.map((p) => (p.median[0] + p.median[2]) / 2), tx);
  const leftR = pearson(usable.map((p) => p.median[0]), tx);
  const rightR = pearson(usable.map((p) => p.median[2]), tx);
  const eyesAgree = Math.sign(leftR) === Math.sign(rightR) && Math.min(Math.abs(leftR), Math.abs(rightR)) >= MIN_EYE_R;
  const yawR = usable[0].median.length > FEATURE_IDX.yaw ? pearson(usable.map((p) => p.median[FEATURE_IDX.yaw]), tx) : 0;
  const reasons = [];
  if (Math.abs(yawR) > HEAD_DOMINANT_R && Math.abs(yawR) > Math.abs(irisR)) reasons.push("head_moved");
  else if (!(Math.abs(irisR) > minIrisR) || !eyesAgree) reasons.push("weak_iris");
  return { ...verdict(reasons), metrics: { iris_x_r: irisR, iris_left_r: leftR, iris_right_r: rightR, yaw_x_r: yawR } };
}

function verdict(reasons) {
  return { ok: reasons.length === 0, reasons, tip: reasons.map((r) => TIP_TEXT[r]).join(" ") };
}

/** Counts failed calibrations: retry once with the tip, then fall back to zone-only mode. */
export function createRetryPolicy({ maxFailures = MAX_FAILURES } = {}) {
  let failures = 0;
  return {
    get failures() {
      return failures;
    },
    /** -> { action: "start" | "retry" | "zone_only", tip, failures } */
    record(result) {
      if (result.ok) {
        failures = 0;
        return { action: "start", tip: "", failures };
      }
      failures++;
      return { action: failures >= maxFailures ? "zone_only" : "retry", tip: result.tip, failures };
    },
  };
}
