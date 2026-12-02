// Calibration targets, sample collection, validation maths and the Calibrator model holder.
import { fitRidge, predict, MODEL_KINDS } from "./regression.js";
import { FEATURE_COUNT, poseOfVector, headDrift } from "./features.js";

export const GRID_FRACTIONS = [0.1, 0.5, 0.9];
// 3x3 grid plus 4 inner points: the inner points constrain the curvature the corners alone cannot.
export const INNER_POINTS = [
  [0.3, 0.3],
  [0.7, 0.3],
  [0.3, 0.7],
  [0.7, 0.7],
];
export const FULL_POINTS = [...GRID_FRACTIONS.flatMap((y) => GRID_FRACTIONS.map((x) => [x, y])), ...INNER_POINTS];
// Quick calibration: centre + 4 corners. The heat map is zone based, so this is enough to start; clicks refine it.
export const QUICK_POINTS = [
  [0.5, 0.5],
  [0.15, 0.15],
  [0.85, 0.15],
  [0.15, 0.85],
  [0.85, 0.85],
];
export const CALIBRATION_POINTS = QUICK_POINTS;
// Never a training point, so the check is a real held-out measurement.
export const VALIDATION_POINTS = [
  [0.2, 0.5],
  [0.8, 0.5],
  [0.5, 0.2],
  [0.5, 0.8],
];
// Larger multipliers shrink every prediction toward the mean (the dot "gives the same output every time").
// Raised from 1 to 3 after a real run whose CV curve was still falling at the cap; the variance check below
// is what actually catches the collapse.
export const MAX_LAMBDA_MULT = 3;
export const LAMBDA_MULTS = [0.01, 0.1, 1, 3];
// A model whose predictions barely vary compared with the targets is stuck on a constant and is rejected.
export const MIN_PRED_VARIANCE_RATIO = 0.05;
export const NONLINEAR_MIN_TARGETS = 13;
export const NONLINEAR_MIN_GAIN = 0.2; // relative CV improvement over the best linear model a non-linear one must show
export const NONLINEAR_MIN_LAMBDA_MULT = 0.1;
// Predictions are clamped to this range (normalised viewport units) before they are shown, scored or counted.
export const PREDICTION_MIN = -0.2;
export const PREDICTION_MAX = 1.2;
export const FAILED_ERROR_PCT = 40; // a validation error above this is a failed calibration, not a number to show
export const OUTLIER_MADS = 3.5;
export const MIN_KEEP_FRACTION = 0.6;
export const TIPS = "Tips: sit 50-70 cm from the screen, keep your face evenly lit, keep your head still, and avoid strongly reflective glasses.";
export const DRIFT_POINT = [0.5, 0.5];
export const DOT_MS = 2500;
export const SAMPLE_WINDOW_MS = 1800; // only the last part of each dot is sampled, the eye needs time to land
export const SETTLE_MS = DOT_MS - SAMPLE_WINDOW_MS;
export const ERROR_THRESHOLD_PCT = 15;
export const MIN_SAMPLES_PER_POINT = 4;

export function clampPoint(p, lo = PREDICTION_MIN, hi = PREDICTION_MAX) {
  return [Math.min(hi, Math.max(lo, p[0])), Math.min(hi, Math.max(lo, p[1]))];
}

/** Mean distance between predictions and targets as % of screen width (pixel-correct for non-square screens). */
export function meanErrorPct(predictions, targets, width, height) {
  if (!predictions.length) return NaN;
  let sum = 0;
  for (let i = 0; i < predictions.length; i++) {
    sum += Math.hypot((predictions[i][0] - targets[i][0]) * width, (predictions[i][1] - targets[i][1]) * height);
  }
  return (sum / predictions.length / width) * 100;
}

export function median(values) {
  if (!values.length) return NaN;
  const a = [...values].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/**
 * Per-point robust cleaning. Takes the per-dimension median of the frames and scores every frame by its largest
 * deviation from it in units of `k` scaled MADs (x 1.4826 so MAD ~ sigma); frames scoring above 1 are dropped.
 * Dimensions with ~zero spread are ignored. At least `minKeepFraction` of the frames (and `minKeep`) always
 * survive: when the filter would drop more, the closest frames are kept instead, so a point is never emptied.
 * Returns { feats, median, n_raw, n_kept }; median is of the raw frames.
 */
export function filterOutlierFrames(feats, { k = OUTLIER_MADS, minKeep = MIN_SAMPLES_PER_POINT, minKeepFraction = MIN_KEEP_FRACTION } = {}) {
  if (!feats.length) return { feats: [], median: [], n_raw: 0, n_kept: 0 };
  const d = feats[0].length;
  const med = [];
  const scale = [];
  for (let i = 0; i < d; i++) {
    const col = feats.map((f) => f[i]);
    const m = median(col);
    med.push(m);
    scale.push(1.4826 * median(col.map((v) => Math.abs(v - m))));
  }
  const score = feats.map((f) => Math.max(0, ...f.map((v, i) => (scale[i] < 1e-9 ? 0 : Math.abs(v - med[i]) / (k * scale[i])))));
  const need = Math.min(feats.length, Math.max(minKeep, Math.ceil(minKeepFraction * feats.length)));
  const ranked = score.map((sc, i) => [sc, i]).sort((x, y) => x[0] - y[0]);
  const within = ranked.filter(([sc]) => sc <= 1).length;
  const keepIdx = new Set(ranked.slice(0, Math.max(within, need)).map(([, i]) => i));
  const used = feats.filter((_, i) => keepIdx.has(i));
  return { feats: used, median: med, n_raw: feats.length, n_kept: used.length };
}

function variance(values) {
  const m = values.reduce((a, v) => a + v, 0) / values.length;
  return values.reduce((a, v) => a + (v - m) ** 2, 0) / values.length;
}

/** Prediction variance / target variance (x and y summed). ~0 means the model outputs a constant. */
export function predictionVarianceRatio(model, samples) {
  const preds = samples.map((s) => predict(model, s.f));
  const targetVar = variance(samples.map((s) => s.y[0])) + variance(samples.map((s) => s.y[1]));
  if (targetVar < 1e-12) return 1;
  return (variance(preds.map((p) => p[0])) + variance(preds.map((p) => p[1]))) / targetVar;
}

/**
 * Leave-one-point-out model selection. samples: [{ f, y, w?, g? }], g = group key (default: the target).
 * Every candidate (feature expansion x lambda multiplier, lambda = mult * n_train) is scored by holding each target
 * out in turn, fitting on the rest and scoring the held-out frames with meanErrorPct on clamped predictions.
 * - Linear is the default. A non-linear kind (quad-diag / poly2) is only tried with at least NONLINEAR_MIN_TARGETS
 *   distinct targets, with lambda multipliers of at least NONLINEAR_MIN_LAMBDA_MULT, and only wins when its CV error
 *   is at least NONLINEAR_MIN_GAIN (relative) below the best linear one. With few targets a flexible model can fit
 *   them and still extrapolate wildly (a real run: poly2, lambda 0.01 x n, drift-check error of 10963 %).
 * - Lambda multipliers above `maxLambdaMult` are ignored, and a candidate whose predictions have under
 *   `minVarianceRatio` of the target variance is rejected (the old behaviour is maxLambdaMult Infinity,
 *   minVarianceRatio 0). If every candidate is rejected the result carries `stuck: true`.
 * Returns { kind, lambda_mult, cv_error_pct, table, stuck? }; table lists every candidate that was evaluated.
 */
export function selectModel(samples, { width = 1920, height = 1080, kinds = MODEL_KINDS, lambdaMults = LAMBDA_MULTS, maxLambdaMult = MAX_LAMBDA_MULT, minVarianceRatio = MIN_PRED_VARIANCE_RATIO } = {}) {
  const mults = lambdaMults.filter((m) => m <= maxLambdaMult);
  const groups = new Map();
  for (const s of samples) {
    const key = s.g ?? s.y.join(",");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const folds = [...groups.keys()].map((key) => ({
    held: groups.get(key),
    train: samples.filter((s) => (s.g ?? s.y.join(",")) !== key),
  }));
  const table = [];

  function evaluate(kind, mult) {
    let cv = NaN;
    let stuck = false;
    if (folds.length >= 3) {
      let sum = 0;
      for (const { held, train } of folds) {
        try {
          const model = fitRidge(train, { kind, lambda: mult * train.length });
          sum += meanErrorPct(held.map((s) => clampPoint(predict(model, s.f))), held.map((s) => s.y), width, height);
        } catch {
          sum = Infinity;
          break;
        }
      }
      cv = sum / folds.length;
      try {
        stuck = predictionVarianceRatio(fitRidge(samples, { kind, lambda: mult * samples.length }), samples) < minVarianceRatio;
      } catch {
        stuck = true;
      }
    }
    table.push({ kind, lambda_mult: mult, cv_error_pct: cv, ...(stuck && { rejected: "constant" }) });
    return !stuck && Number.isFinite(cv) ? { kind, lambda_mult: mult, cv_error_pct: cv } : null;
  }

  // "Simpler first": a larger lambda only replaces the current best when it is more than 2 % better.
  const pick = (kindList, multList) => {
    let best = null;
    for (const kind of kindList) {
      for (const mult of multList) {
        const c = evaluate(kind, mult);
        if (c && (!best || c.cv_error_pct < best.cv_error_pct * 0.98)) best = c;
      }
    }
    return best;
  };
  const linear = pick(kinds.filter((k) => k === "linear"), mults);
  const nonlinearAllowed = groups.size >= NONLINEAR_MIN_TARGETS;
  const nonlinear = nonlinearAllowed ? pick(kinds.filter((k) => k !== "linear"), mults.filter((m) => m >= NONLINEAR_MIN_LAMBDA_MULT)) : null;
  const best = nonlinear && (!linear || nonlinear.cv_error_pct <= linear.cv_error_pct * (1 - NONLINEAR_MIN_GAIN)) ? nonlinear : linear;
  const allStuck = folds.length >= 3 && !best;
  return { ...(best ?? { kind: "linear", lambda_mult: 0.1, cv_error_pct: null }), ...(allStuck && { stuck: true }), table };
}

/** Keeps only frames inside the [startMs + settleMs, startMs + dotMs] window of the current dot. */
export class SampleCollector {
  constructor() {
    this.active = null;
  }
  begin(target, tMs, settleMs = SETTLE_MS, dotMs = DOT_MS) {
    this.active = { target, from: tMs + settleMs, to: tMs + dotMs, feats: [] };
  }
  push(vector, tMs) {
    const a = this.active;
    if (a && tMs >= a.from && tMs <= a.to) a.feats.push(vector);
  }
  end() {
    const result = this.active ? { target: this.active.target, feats: this.active.feats } : null;
    this.active = null;
    return result;
  }
}

/**
 * Shows each point in turn and returns [{ target, feats }].
 * Frames are pushed into `collector` by the caller's frame loop.
 */
export async function runDotSequence({ points, collector, showDot, sleep, now, signal, dotMs = DOT_MS, settleMs = SETTLE_MS }) {
  const out = [];
  for (const target of points) {
    if (signal?.aborted) throw new Error("aborted");
    showDot(target);
    collector.begin(target, now(), settleMs, dotMs);
    await sleep(dotMs);
    out.push(collector.end());
  }
  return out;
}

export class Calibrator {
  constructor({ fixed = null } = {}) {
    this.fixed = fixed; // { kind, lambda_mult } skips model selection (tests, experiments)
    this.model = null;
    this.selection = null;
    this.base = [];
    this.pointStats = [];
    this.refPose = null;
  }

  /** Cleans each point (median / MAD), picks the model by leave-one-point-out CV and fits it on everything. */
  setBase(pointResults, { width = 1920, height = 1080 } = {}) {
    const cleaned = pointResults.map((r) => ({ target: r.target, ...filterOutlierFrames(r.feats) }));
    this.pointStats = cleaned.map(({ target, median: med, n_raw, n_kept }) => ({ target, median: med, n_raw, n_kept }));
    this.base = cleaned.flatMap((r, g) => r.feats.map((f) => ({ f, y: r.target, w: 1, g })));
    this.refPose = this.base.length && this.base[0].f.length >= FEATURE_COUNT ? medianPose(this.base.map((s) => s.f)) : null;
    this.selection = this.fixed
      ? { ...this.fixed, cv_error_pct: null, table: [] }
      : selectModel(this.base, { width, height });
    this.model = null;
    if (this.selection.stuck) return null;
    return this.refit();
  }

  /** Fit on `extra` (implicit samples) plus the calibration samples. A constant-output fit is rejected and the previous model kept. */
  refit(extra = []) {
    const { kind, lambda_mult, cv_error_pct } = this.selection;
    const samples = [...this.base, ...extra];
    const lambda = lambda_mult * samples.length;
    const model = { ...fitRidge(samples, { kind, lambda }), lambda_mult, cv_error_pct };
    if (predictionVarianceRatio(model, samples) < MIN_PRED_VARIANCE_RATIO) return this.model;
    this.model = model;
    return this.model;
  }

  predict(f) {
    return this.model ? clampPoint(predict(this.model, f)) : null;
  }

  /** Error of the current model on collected point results, as % of screen width. */
  evaluate(pointResults, width, height) {
    const preds = [];
    const targets = [];
    for (const r of pointResults) {
      for (const f of r.feats) {
        preds.push(this.predict(f));
        targets.push(r.target);
      }
    }
    return meanErrorPct(preds, targets, width, height);
  }

  /**
   * Validation with diagnostics. Frames are cleaned like calibration frames. mean_error_pct is the mean of the
   * per-point errors. head_drift compares the median pose of the check frames with the calibration pose.
   */
  evaluateDetail(pointResults, width, height) {
    const points = pointResults.map((r) => {
      const { feats, n_raw, n_kept } = filterOutlierFrames(r.feats);
      const preds = feats.map((f) => this.predict(f));
      const predicted = [0, 1].map((k) => preds.reduce((a, p) => a + p[k], 0) / preds.length);
      return {
        target: r.target,
        predicted,
        error_pct: meanErrorPct(preds, preds.map(() => r.target), width, height),
        n_raw,
        n_kept,
        feats,
      };
    });
    const allFeats = points.flatMap((p) => p.feats);
    const pose = allFeats.length && allFeats[0].length >= FEATURE_COUNT ? medianPose(allFeats) : null;
    return {
      mean_error_pct: points.reduce((a, p) => a + p.error_pct, 0) / points.length,
      points: points.map(({ feats, ...rest }) => rest),
      head_drift: headDrift(this.refPose, pose),
    };
  }
}

function medianPose(feats) {
  const poses = feats.map(poseOfVector);
  const med = (key) => median(poses.map((p) => p[key]));
  return { yaw: med("yaw"), pitch: med("pitch"), x: med("x"), y: med("y"), z: med("z") };
}

/** Mean feature vector of a list (used to turn a short window of frames into one click sample). */
export function meanVector(vectors) {
  const out = new Array(vectors[0].length).fill(0);
  for (const v of vectors) for (let i = 0; i < out.length; i++) out[i] += v[i] / vectors.length;
  return out;
}
