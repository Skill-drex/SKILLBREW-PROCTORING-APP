// Pass/fail rules of the calibration wizard (calibrate.js). Pure, so they are unit-tested.
// Each evaluate* returns { ok, items: [{ label, status: "ok" | "bad" | "warn" }] }.

// Extensions in these classes block the test; the rest (AI assistants, capture permissions, unpacked) only warn,
// because they are common and the lockdown audit keeps logging them during the test.
export const BLOCKING_EXTENSION_REASONS = ["remote_access", "screenshot_or_recording"];
export const FACE_STABLE_FRAMES = 25; // ~1.5 s at the detection rate
export const MIC_MIN_LEVEL = 0.04; // RMS 0..1 that counts as "the microphone hears something"

const item = (label, status) => ({ label, status });

export function evaluateEnvironment(env) {
  const items = [];
  const displays = env?.display?.count ?? null;
  const mirrored = !!env?.display?.mirroring;
  if (displays === null) items.push(item("Screen count could not be read", "warn"));
  else if (displays > 1 || mirrored) items.push(item(`${displays} screens connected: disconnect extra screens (and mirroring)`, "bad"));
  else items.push(item("One screen connected", "ok"));
  if (env?.incognito_access === false) {
    items.push(item('Turn on "Allow in Incognito" for the SkillBrew extension (chrome://extensions > Details)', "bad"));
  }
  const incognito = env?.incognito_windows ?? 0;
  items.push(incognito ? item(`${incognito} incognito window(s) open: close them`, "bad") : item("No incognito windows", "ok"));
  const blocking = [];
  const warning = [];
  for (const e of env?.extensions_flagged ?? []) {
    (e.reasons.some((r) => BLOCKING_EXTENSION_REASONS.includes(r)) ? blocking : warning).push(e);
  }
  for (const e of blocking) items.push(item(`Disable extension "${e.name}" (${e.reasons.join(", ")})`, "bad"));
  for (const e of warning) items.push(item(`Extension "${e.name}" (${e.reasons.join(", ")}) is logged during the test`, "warn"));
  if (!blocking.length && !warning.length) items.push(item("No risky extensions", "ok"));
  return { ok: items.every((i) => i.status !== "bad"), items, blocking_extensions: blocking.map((e) => e.id), warning_extensions: warning.map((e) => e.id) };
}

// A microphone that delivers exact zeros for this long is not connected (an iPhone Continuity or Bluetooth mic that
// is listed but idle, a muted virtual device). A real microphone in a quiet room still has a noise floor above zero.
export const DEAD_MIC_MS = 3000;
const BUILT_IN_MIC_RE = /built-in|internal|macbook/i;
// Chrome's aliases for another device; "default" may be the very microphone that just failed.
const ALIAS_DEVICE_IDS = ["default", "communications"];

/** Next microphone to try after a dead one: a real built-in mic first, aliases last, never one already tried. */
export function pickFallbackMic(devices, triedIds) {
  const candidates = devices.filter((d) => d.kind === "audioinput" && d.deviceId && !triedIds.has(d.deviceId));
  const real = candidates.filter((d) => !ALIAS_DEVICE_IDS.includes(d.deviceId));
  return real.find((d) => BUILT_IN_MIC_RE.test(d.label)) ?? real[0] ?? candidates[0] ?? null;
}

export function evaluateMedia({ videoLive, audioLive, peakLevel }) {
  const items = [
    item(videoLive ? "Camera is on" : "Camera is not available", videoLive ? "ok" : "bad"),
    item(audioLive ? "Microphone is on" : "Microphone is not available", audioLive ? "ok" : "bad"),
    item(peakLevel >= MIC_MIN_LEVEL ? "Microphone hears you" : "Say something so the microphone level moves", peakLevel >= MIC_MIN_LEVEL ? "ok" : "bad"),
  ];
  return { ok: items.every((i) => i.status === "ok"), items };
}

/**
 * Remembers every moment more than one face was on camera during calibration. The face step still passes once
 * the candidate is alone again (it is a setup check, not a verdict), but the episodes travel with the calibration
 * result into the session timeline, where they are flagged for review.
 */
export function createSecondPersonTracker(nowWall = () => Date.now()) {
  const s = { episodes: 0, max_faces: 0, total_ms: 0, first_at: null, last_at: null };
  let since = null;
  return {
    update(faces, nowMs) {
      if (faces >= 2) {
        if (since === null) {
          since = nowMs;
          s.episodes += 1;
          s.first_at ??= nowWall();
        }
        s.max_faces = Math.max(s.max_faces, faces);
        s.last_at = nowWall();
      } else if (since !== null) {
        s.total_ms += nowMs - since;
        since = null;
      }
    },
    seen: () => s.episodes > 0,
    summary(nowMs) {
      const open = since === null ? 0 : nowMs - since;
      return { ...s, total_ms: Math.round(s.total_ms + open) };
    },
  };
}

/** frame: { faces, framing: { ok, reasons } | null }; stableFrames: consecutive good frames so far. */
export function evaluateFaceFrame(frame, stableFrames = 0) {
  const items = [];
  if (!frame || frame.faces === 0) items.push(item("No face found: look at the screen", "bad"));
  else if (frame.faces > 1) items.push(item("More than one face in view: only you may be visible", "bad"));
  else items.push(item("One face found", "ok"));
  const reasons = frame?.framing?.reasons ?? [];
  if (frame?.faces === 1) {
    items.push(item(reasons.includes("off_centre") ? "Move your face to the centre of the camera" : "Face centred", reasons.includes("off_centre") ? "bad" : "ok"));
    items.push(item(reasons.includes("dark") ? "Too dark: add light in front of you" : "Lighting is fine", reasons.includes("dark") ? "bad" : "ok"));
  }
  const good = items.every((i) => i.status === "ok");
  const stable = good ? stableFrames + 1 : 0;
  items.push(item(stable >= FACE_STABLE_FRAMES ? "Holding still" : "Hold still...", stable >= FACE_STABLE_FRAMES ? "ok" : "warn"));
  return { ok: stable >= FACE_STABLE_FRAMES, stableFrames: stable, items };
}

/**
 * Dots that collected enough eye frames, or null when too many were lost (a blink or a glance on one dot used to
 * throw away the whole 13-dot run). At most `maxLost` dots may be dropped.
 */
export function usableDots(points, minSamples, maxLost) {
  const kept = (points ?? []).filter((p) => p?.feats?.length >= minSamples);
  return kept.length && (points.length - kept.length) <= maxLost ? kept : null;
}

/**
 * Gaze outcome. errorPct: validation error in % of screen width (null when not measured).
 * point: errorPct <= thresholdPct. zones: calibration failed retries; zone-level tracking only (still allowed).
 */
// Failed eye-calibration runs after which the candidate may continue without eye tracking (flagged in the report).
export const GAZE_SKIP_AFTER_RUNS = 3;

export function gazeOutcome({ errorPct, qualityOk, failures, thresholdPct = 15, failedPct = 40, maxFailures = 2 }) {
  if (qualityOk && Number.isFinite(errorPct) && errorPct <= thresholdPct) return { mode: "point", passed: true, retry: false };
  const failedHard = !qualityOk || !Number.isFinite(errorPct) || errorPct > failedPct;
  const reason = failedHard ? "failed" : "inaccurate";
  if (failures + 1 < maxFailures) return { mode: null, passed: false, retry: true, reason };
  // Rough but usable (zone accuracy) passes; eye tracking that never calibrated does not: the candidate tries again.
  if (!failedHard) return { mode: "zones", passed: true, retry: false, reason };
  return { mode: null, passed: false, retry: false, reason };
}

/** Creates the face detector on the GPU, or on the CPU when the GPU delegate cannot start. create(options) -> Promise. */
export async function createWithFallback(create, optionsFor) {
  try {
    return await create(optionsFor("GPU"));
  } catch {
    return create(optionsFor("CPU"));
  }
}
