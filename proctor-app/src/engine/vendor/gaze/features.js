// Per-frame feature extraction from MediaPipe FaceLandmarker output. Pure functions.

// Eye naming follows the task spec. Corner order runs image-left -> image-right for both eyes,
// so iris x = 0 means "iris at the image-left corner".
export const EYES = {
  left: { iris: 468, cornerA: 33, cornerB: 133, upper: 159, lower: 145 },
  right: { iris: 473, cornerA: 362, cornerB: 263, upper: 386, lower: 374 },
};

export const BLINK_EAR_THRESHOLD = 0.2;

// Regression vector layout. Per-eye iris (not the mean) lets the model see convergence / asymmetry,
// head translation lets it correct for the user leaning or shifting.
export const FEATURE_NAMES = ["irisLx", "irisLy", "irisRx", "irisRy", "yaw", "pitch", "headX", "headY", "headZ"];
export const FEATURE_IDX = { yaw: 4, pitch: 5, headX: 6, headY: 7, headZ: 8 };
export const FEATURE_COUNT = FEATURE_NAMES.length;

// Head moved from the calibration pose by more than this = warn (degrees, percent of |z|).
export const HEAD_MOVE_DEG = 8;
export const HEAD_MOVE_Z_PCT = 15;

// Landmarks are normalised by image width/height; multiply x by aspect (w/h) to get isotropic units.
function scaled(p, aspect) {
  return { x: p.x * aspect, y: p.y };
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Iris centre relative to the corners (x, 0..1) and eyelids (y, 0 = top lid, 1 = bottom lid). */
export function irisPosition(lm, eye, aspect = 1) {
  const iris = scaled(lm[eye.iris], aspect);
  const a = scaled(lm[eye.cornerA], aspect);
  const b = scaled(lm[eye.cornerB], aspect);
  const up = scaled(lm[eye.upper], aspect);
  const lo = scaled(lm[eye.lower], aspect);
  const hx = b.x - a.x;
  const hy = b.y - a.y;
  const vx = lo.x - up.x;
  const vy = lo.y - up.y;
  const x = ((iris.x - a.x) * hx + (iris.y - a.y) * hy) / (hx * hx + hy * hy || 1);
  const y = ((iris.x - up.x) * vx + (iris.y - up.y) * vy) / (vx * vx + vy * vy || 1);
  return { x, y };
}

/** Simplified EAR: lid gap / corner distance. ~0.25-0.4 open, ~0 closed. */
export function eyeAspectRatio(lm, eye, aspect = 1) {
  const gap = dist(scaled(lm[eye.upper], aspect), scaled(lm[eye.lower], aspect));
  const width = dist(scaled(lm[eye.cornerA], aspect), scaled(lm[eye.cornerB], aspect));
  return width > 0 ? gap / width : 0;
}

export function isBlink(earMean, threshold = BLINK_EAR_THRESHOLD) {
  return earMean < threshold;
}

/**
 * Head pose from a MediaPipe 4x4 facial transformation matrix (column-major, 16 numbers).
 * Rotation convention R = Rz(roll) * Ry(yaw) * Rx(pitch). Angles in degrees. x, y, z are the translation (data[12..14]).
 * Sign conventions must be confirmed on a real camera (see README).
 */
export function headPoseFromMatrix(data) {
  const R = (r, c) => data[c * 4 + r];
  const deg = 180 / Math.PI;
  return {
    yaw: Math.atan2(-R(2, 0), Math.hypot(R(0, 0), R(1, 0))) * deg,
    pitch: Math.atan2(R(2, 1), R(2, 2)) * deg,
    roll: Math.atan2(R(1, 0), R(0, 0)) * deg,
    x: data[12],
    y: data[13],
    z: data[14],
  };
}

/**
 * Everything needed for one frame.
 * vector = FEATURE_NAMES layout (per-eye iris x/y, yaw, pitch, head x/y/z); null without a pose.
 */
export function computeFrameFeatures(lm, matrixData, aspect = 1) {
  const left = irisPosition(lm, EYES.left, aspect);
  const right = irisPosition(lm, EYES.right, aspect);
  const earLeft = eyeAspectRatio(lm, EYES.left, aspect);
  const earRight = eyeAspectRatio(lm, EYES.right, aspect);
  const earMean = (earLeft + earRight) / 2;
  const pose = matrixData ? headPoseFromMatrix(matrixData) : null;
  const vector = pose ? [left.x, left.y, right.x, right.y, pose.yaw, pose.pitch, pose.x, pose.y, pose.z] : null;
  return {
    iris: { left, right },
    ear: { left: earLeft, right: earRight, mean: earMean },
    blink: isBlink(earMean),
    pose,
    vector,
  };
}

/** Pose of a feature vector (null for vectors without the pose part). */
export function poseOfVector(v) {
  if (!v || v.length < FEATURE_COUNT) return null;
  return { yaw: v[FEATURE_IDX.yaw], pitch: v[FEATURE_IDX.pitch], x: v[FEATURE_IDX.headX], y: v[FEATURE_IDX.headY], z: v[FEATURE_IDX.headZ] };
}

/** Pose difference from the calibration reference. z_pct is the change in distance relative to the reference |z|. */
export function headDrift(ref, cur) {
  if (!ref || !cur) return null;
  const zScale = Math.abs(ref.z) || 1;
  return { yaw: cur.yaw - ref.yaw, pitch: cur.pitch - ref.pitch, z_pct: ((cur.z - ref.z) / zScale) * 100 };
}

export function isHeadMoved(drift, { deg = HEAD_MOVE_DEG, zPct = HEAD_MOVE_Z_PCT } = {}) {
  if (!drift) return false;
  return Math.abs(drift.yaw) > deg || Math.abs(drift.pitch) > deg || Math.abs(drift.z_pct) > zPct;
}
