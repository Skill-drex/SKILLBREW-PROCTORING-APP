// Copy-typing warm-up of the calibration wizard (calibrate.js). The candidate copies a short neutral passage for
// WARMUP_MS; the profile of HOW they type (latency, pauses, burst lengths, corrections) goes to the ingest server as a
// `typing_warmup` event. The verdict's behaviour analysis compares later answers with it: someone transcribing an answer
// from another screen types like they did here (steady bursts, no rewrites), someone composing does not.
// Pure and unit-tested. Only numbers leave this module: never the typed text, never a key.

export const WARMUP_MS = 60000;
export const WARMUP_MIN_CHARS = 120; // fewer typed characters and the profile is not worth sending
export const PAUSE_MIN_MS = 2000; // a gap this long between key presses is a pause (reading ahead, thinking)
export const PAUSE_MAX_MS = 60000; // longer is the candidate being away, not a pause
export const FLIGHT_MAX_MS = 1500; // a longer gap is not part of the typing flow
export const WARMUP_TEXT =
  "A good habit is easy to describe and hard to keep. Pick one small thing, do it at the same time each day, and let it " +
  "grow slowly. Progress that feels too small to matter usually adds up faster than a big plan that is dropped by the " +
  "end of the week. When a day goes badly, start again the next morning without making a story out of it. Over a few " +
  "months the habit stops feeling like effort and becomes part of an ordinary day, like making tea or locking the door.";

const BOUNDARY_KEYS = new Set([" ", ".", ",", ";", ":", "!", "?", "Enter", ")"]);
const round = (x, d = 3) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo);
};

/**
 * keys: [{ t, key }] key-down samples in ms (auto-repeat and bare modifiers already left out), time order.
 * Returns the compact profile or null when too little was typed.
 */
export function warmupProfile(keys, { minChars = WARMUP_MIN_CHARS } = {}) {
  const ks = (keys ?? []).filter((k) => k && Number.isFinite(k.t) && typeof k.key === "string").sort((a, b) => a.t - b.t);
  const printable = ks.filter((k) => k.key.length === 1);
  const deletes = ks.filter((k) => k.key === "Backspace" || k.key === "Delete").length;
  if (printable.length < minChars) return null;
  const flights = [];
  const pauses = [];
  let boundaryPauses = 0;
  const bursts = [];
  let burst = 0;
  for (let i = 0; i < ks.length; i++) {
    if (ks[i].key.length === 1) burst++;
    const n = ks[i + 1];
    if (!n) break;
    const gap = n.t - ks[i].t;
    if (gap > 0 && gap <= FLIGHT_MAX_MS) flights.push(gap);
    if (gap >= PAUSE_MIN_MS && gap <= PAUSE_MAX_MS) {
      pauses.push(gap);
      if (BOUNDARY_KEYS.has(ks[i].key)) boundaryPauses++;
    }
    if (gap >= PAUSE_MIN_MS) { if (burst) bursts.push(burst); burst = 0; }
  }
  if (burst) bursts.push(burst);
  const chars = printable.length;
  return {
    chars,
    duration_ms: Math.round(ks.at(-1).t - ks[0].t),
    flight_median_ms: round(quantile(flights, 0.5), 1),
    flight_p25_ms: round(quantile(flights, 0.25), 1),
    flight_p75_ms: round(quantile(flights, 0.75), 1),
    pauses_per_100: round((pauses.length / chars) * 100, 2),
    pause_median_ms: round(quantile(pauses, 0.5), 0),
    pause_boundary_share: pauses.length ? round(boundaryPauses / pauses.length, 2) : null,
    burst_len_median: round(quantile(bursts, 0.5), 1),
    burst_len_p75: round(quantile(bursts, 0.75), 1),
    deletion_ratio: round(deletes / chars, 3),
  };
}

/** The extension worker keeps only finite numbers of this fixed shape (the page's message is untrusted). */
export const WARMUP_FIELDS = ["chars", "duration_ms", "flight_median_ms", "flight_p25_ms", "flight_p75_ms", "pauses_per_100", "pause_median_ms", "pause_boundary_share", "burst_len_median", "burst_len_p75", "deletion_ratio"];
export function sanitizeWarmup(p) {
  if (!p || typeof p !== "object") return null;
  const out = {};
  for (const k of WARMUP_FIELDS) {
    const v = Number(p[k]);
    out[k] = Number.isFinite(v) && v >= 0 && v < 1e7 ? v : null;
  }
  return out.chars >= WARMUP_MIN_CHARS ? out : null;
}

/** Policy flag: on by default; the calibration page is opened with ?warmup=0 to turn it off. */
export const warmupEnabled = (search) => new URLSearchParams(search || "").get("warmup") !== "0";
