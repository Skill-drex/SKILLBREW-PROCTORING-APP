// The calibration result as the worker stores it (background.js saveCalibration). calibrate.html is an extension
// page, but a candidate with DevTools on it can send anything as "sb:calibration-result": nothing in the message is
// taken at its word. Pure, so it is unit-tested.
// - env and display (screens, mirroring, incognito, extensions) are measured again by the worker itself;
// - camera / face / gaze / second person / typing warm-up can only be measured by the page: they are shape-checked
//   (finite numbers, bounded strings and arrays, a gaze model that can actually be evaluated) and marked as
//   client-measured, so ingest and the reviewer know which parts are self-reported;
// - `passed` is recomputed from those measurements, never copied from the page.
import "./build-config.js";
import "./origins.js";
import { evaluateEnvironment, MIC_MIN_LEVEL, GAZE_SKIP_AFTER_RUNS } from "./calibcheck.js";
import { sanitizeWarmup } from "./warmup.js";
import { MODEL_KINDS, expandFeatures } from "../vendor/gaze/regression.js";
import { ERROR_THRESHOLD_PCT, FAILED_ERROR_PCT } from "../vendor/gaze/calibration.js";

export const CLIENT_MEASURED = ["camera", "face", "gaze", "second_person", "typing_warmup", "screen"];
export const EXTENSION_MEASURED = ["env", "display"];
const MAX_FEATURES = 32;
const MAX_ATTEMPTS = 10;
// "unavailable": the candidate could not calibrate and continued without eye tracking (only after enough tries).
const GAZE_MODES = ["point", "zones", "unavailable"];
// A second person on camera this long during calibration fails it (the in-test detector uses the same second).
export const SECOND_PERSON_FAIL_MS = 1000;

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v, lo = -1e9, hi = 1e9) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const int = (v, lo = 0, hi = 1e9) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
const str = (v, max = 200) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max) : null);
const KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;

// A flat object of finite numbers / booleans (head pose, drift, gate metrics): anything else is dropped.
function flatNumbers(o, maxKeys = 12) {
  if (!isObj(o)) return null;
  const out = {};
  for (const [k, v] of Object.entries(o).slice(0, 40)) {
    if (Object.keys(out).length >= maxKeys) break;
    if (!KEY_RE.test(k)) continue;
    if (typeof v === "boolean") out[k] = v;
    else if (num(v) !== null) out[k] = v;
  }
  return out;
}
const size = (o, max = 100000) => (isObj(o) ? { w: int(o.w, 0, max), h: int(o.h, 0, max) } : null);
const intList = (a, max = 32) => (Array.isArray(a) ? a.slice(0, max).map((v) => int(v, 0, 1e6) ?? 0) : null);

/** A ridge gaze model ({kind, mean, std, coef ...}) that predict() can evaluate, or null. */
export function sanitizeGazeModel(m) {
  if (!isObj(m) || !MODEL_KINDS.includes(m.kind)) return null;
  const d = Array.isArray(m.mean) ? m.mean.length : 0;
  if (d < 1 || d > MAX_FEATURES || !Array.isArray(m.std) || m.std.length !== d) return null;
  if (!m.mean.every((v) => num(v) !== null) || !m.std.every((v) => num(v) !== null && v !== 0)) return null;
  const p = expandFeatures(m.kind, new Array(d).fill(0)).length;
  if (!Array.isArray(m.coef) || m.coef.length !== p) return null;
  if (!m.coef.every((c) => Array.isArray(c) && c.length === 2 && num(c[0]) !== null && num(c[1]) !== null)) return null;
  return {
    type: str(m.type, 40),
    kind: m.kind,
    lambda: num(m.lambda, 0),
    lambda_mult: num(m.lambda_mult, 0),
    cv_error_pct: num(m.cv_error_pct, 0, 1000),
    n: int(m.n),
    mean: [...m.mean],
    std: [...m.std],
    coef: m.coef.map((c) => [c[0], c[1]]),
  };
}

function sanitizeAttempt(a) {
  if (!isObj(a)) return null;
  const gate = isObj(a.gate)
    ? { reasons: Array.isArray(a.gate.reasons) ? a.gate.reasons.slice(0, 10).map((r) => str(r, 40)).filter(Boolean) : [], metrics: flatNumbers(a.gate.metrics, 20) }
    : null;
  return { dot_samples: intList(a.dot_samples) ?? [], check_samples: intList(a.check_samples), gate, model_built: a.model_built === true, error_pct: num(a.error_pct, 0, 1000) };
}

/** The page's gaze summary, made consistent: "point" needs an error within the threshold, a model only when usable. */
export function sanitizeGaze(g) {
  if (!isObj(g)) return null;
  const error_pct = num(g.error_pct, 0, 1000);
  let mode = GAZE_MODES.includes(g.mode) ? g.mode : null;
  if (mode === "point" && !(error_pct !== null && error_pct <= ERROR_THRESHOLD_PCT)) mode = "zones";
  const usable = mode === "point" || (mode === "zones" && error_pct !== null && error_pct <= FAILED_ERROR_PCT);
  const model = usable ? sanitizeGazeModel(g.model) : null;
  return {
    mode,
    error_pct,
    attempts: int(g.attempts, 1, MAX_ATTEMPTS),
    viewport: size(g.viewport),
    model_kind: model?.kind ?? null,
    model,
    head_drift: num(g.head_drift) ?? flatNumbers(g.head_drift),
    attempts_detail: Array.isArray(g.attempts_detail) ? g.attempts_detail.slice(0, MAX_ATTEMPTS).map(sanitizeAttempt).filter(Boolean) : [],
    screen: isObj(g.screen) ? { ...size(g.screen), extended: typeof g.screen.extended === "boolean" ? g.screen.extended : null } : null,
  };
}

export function sanitizeCamera(c) {
  if (!isObj(c)) return null;
  return { label: str(c.label), width: int(c.width, 0, 100000), height: int(c.height, 0, 100000), mic: str(c.mic), mic_peak: num(c.mic_peak, 0, 1) };
}

export function sanitizeFace(f) {
  if (!isObj(f)) return null;
  return { faces: int(f.faces, 0, 10), brightness: num(f.brightness, 0, 255), pose: flatNumbers(f.pose, 8) };
}

function sanitizeSecondPerson(sp) {
  if (!isObj(sp)) return null;
  const episodes = int(sp.episodes, 0, 1e6) ?? 0;
  if (!episodes) return null;
  return { episodes, max_faces: int(sp.max_faces, 0, 100), total_ms: num(sp.total_ms, 0), first_at: num(sp.first_at, 0), last_at: num(sp.last_at, 0) };
}

const sanitizeFailures = (list) =>
  Array.isArray(list)
    ? list.slice(0, 20).filter(isObj).map((f) => ({ step: str(f.step, 20), reason: str(f.reason, 40), error_pct: num(f.error_pct, 0, 1000) }))
    : [];

/**
 * result: the page's message; envCheck: the worker's own environmentCheck() (extensions, windows, incognito, displays).
 * -> the record that is stored, relayed to the test page (calibrationStatus) and sent to ingest.
 */
export function buildCalibration(result, envCheck, { now = Date.now() } = {}) {
  const r = isObj(result) ? result : {};
  const verdict = evaluateEnvironment(envCheck);
  const env = {
    ok: verdict.ok,
    windows: envCheck?.windows ?? null,
    tabs: envCheck?.tabs ?? null,
    incognito_windows: envCheck?.incognito_windows ?? null,
    incognito_access: envCheck?.incognito_access ?? null,
    blocking_extensions: verdict.blocking_extensions,
    warning_extensions: verdict.warning_extensions,
  };
  const pageDisplay = isObj(r.display) ? r.display : {};
  const display = {
    count: envCheck?.display?.count ?? null,
    mirroring: !!envCheck?.display?.mirroring,
    screen: size(pageDisplay.screen),
    device_pixel_ratio: num(pageDisplay.device_pixel_ratio, 0, 16),
  };
  const camera = sanitizeCamera(r.camera);
  const face = sanitizeFace(r.face);
  const gaze = sanitizeGaze(r.gaze);
  const secondPerson = sanitizeSecondPerson(r.second_person);
  const checks = {
    env: verdict.ok,
    camera: !!camera && (camera.width ?? 0) > 0 && camera.mic !== null && (camera.mic_peak ?? 0) >= MIC_MIN_LEVEL,
    face: face?.faces === 1,
    gaze:
      gaze?.mode === "unavailable"
        ? (gaze.attempts ?? 0) >= GAZE_SKIP_AFTER_RUNS
        : GAZE_MODES.includes(gaze?.mode) && gaze.error_pct !== null && gaze.error_pct <= FAILED_ERROR_PCT,
    alone: !((secondPerson?.total_ms ?? 0) >= SECOND_PERSON_FAIL_MS),
  };
  return {
    session_id: typeof r.session_id === "string" && globalThis.SBOrigins.isSessionId(r.session_id) ? r.session_id : "",
    passed: Object.values(checks).every(Boolean),
    checks,
    at: now,
    display,
    camera,
    face,
    gaze,
    env,
    failures: sanitizeFailures(r.failures),
    second_person: secondPerson,
    typing_warmup: sanitizeWarmup(r.typing_warmup),
    // Which parts the extension measured itself and which only the calibration page could (self-reported).
    client_measured: CLIENT_MEASURED,
    extension_measured: EXTENSION_MEASURED,
  };
}
