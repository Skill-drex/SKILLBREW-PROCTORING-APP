// Calibration wizard (app page, opened from the assessment through the page bridge).
// Steps: screen & browser -> camera & microphone -> face -> eye tracking -> done. The result goes to the worker
// (sb:calibration-result), which stores it, records it into the test session and returns to the test tab.
import "./lib/build-config.js";
import "./lib/origins.js";
import { FaceLandmarker } from "./vendor/mediapipe/vision_bundle.mjs";
import { computeFrameFeatures } from "./vendor/gaze/features.js";
import { checkFraming, evaluateCalibrationQuality, TIP_TEXT } from "./vendor/gaze/qualityGate.js";
import {
  Calibrator, SampleCollector, runDotSequence, FULL_POINTS, VALIDATION_POINTS,
  ERROR_THRESHOLD_PCT, FAILED_ERROR_PCT, MIN_SAMPLES_PER_POINT, TIPS,
} from "./vendor/gaze/calibration.js";
import { warmupProfile, warmupEnabled, WARMUP_MS, WARMUP_TEXT } from "./lib/warmup.js";
import { createWithFallback, createSecondPersonTracker, evaluateEnvironment, evaluateMedia, evaluateFaceFrame, gazeOutcome, pickFallbackMic, GAZE_SKIP_AFTER_RUNS, usableDots, DEAD_MIC_MS } from "./lib/calibcheck.js";

const $ = (id) => document.getElementById(id);
// Read from the address when needed (not once at load) so start() can be run again, e.g. by a test.
const sessionId = () => {
  const id = new URLSearchParams(location.search).get("session") || "";
  return globalThis.SBOrigins.isSessionId(id) ? id : null;
};
const DETECT_INTERVAL_MS = 55;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

const result = { env: null, display: null, camera: null, face: null, gaze: null, failures: [], second_person: null, typing_warmup: null };
// Policy flag, on by default (?warmup=0 turns the typing step off).
const warmupOn = () => warmupEnabled(location.search);
const secondPerson = createSecondPersonTracker();
let stream = null;
let landmarker = null;
let detVideo = null;
let latest = null; // { faces, pose, vector, blink, t }
let collector = null;
let faceStable = 0;
let faceDone = false;
let audioCtx = null;
let peakLevel = 0;
const deadMics = new Set(); // microphones that only delivered silence; never picked again
let micNote = "";
let gazeRunsFailed = 0; // eye-calibration runs that failed, over every press of the button
let mustRestart = false; // the app did not pass the saved run: the button starts calibration again

// ---------- UI helpers ----------
function show(step) {
  for (const s of ["env", "media", "face", "gaze", "warmup", "done"]) {
    $(`step-${s}`).hidden = s !== step;
    const li = document.querySelector(`#steps li[data-step="${s}"]`);
    li.classList.toggle("active", s === step);
  }
}
const markDone = (step) => document.querySelector(`#steps li[data-step="${step}"]`).classList.add("done");
function renderChecks(listId, items) {
  const ul = $(listId);
  ul.textContent = "";
  for (const i of items) {
    const li = document.createElement("li");
    li.className = i.status;
    li.textContent = i.label;
    ul.appendChild(li);
  }
}

// ---------- 1. screen & browser ----------
async function checkEnvironment() {
  renderChecks("env-list", [{ label: "Checking...", status: "wait" }]);
  // A worker that cannot answer must not leave "Checking..." on screen forever: evaluate as "unknown" instead.
  const env = await chrome.runtime.sendMessage({ type: "sb:calibration-env" }).catch(() => null);
  const verdict = evaluateEnvironment(env);
  renderChecks("env-list", verdict.items);
  $("env-next").disabled = !verdict.ok;
  result.env = {
    ok: verdict.ok,
    windows: env?.windows ?? null,
    tabs: env?.tabs ?? null,
    incognito_windows: env?.incognito_windows ?? null,
    incognito_access: env?.incognito_access ?? null,
    blocking_extensions: verdict.blocking_extensions,
    warning_extensions: verdict.warning_extensions,
  };
  result.display = {
    count: env?.display?.count ?? null,
    mirroring: !!env?.display?.mirroring,
    screen: { w: screen.width, h: screen.height },
    device_pixel_ratio: devicePixelRatio,
  };
}

// ---------- 2. camera & microphone ----------
async function startMedia() {
  stopStream();
  const camId = $("cam-select").value;
  const micId = $("mic-select").value;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, ...(camId ? { deviceId: { exact: camId } } : { facingMode: "user" }) },
      audio: micId ? { deviceId: { exact: micId } } : true,
    });
  } catch (err) {
    renderChecks("media-list", [{ label: `Camera/microphone blocked: ${err.message}. Allow them for SkillBrew Proctor in your system privacy settings and try again.`, status: "bad" }]);
    return;
  }
  $("video").srcObject = stream;
  $("video-face").srcObject = stream;
  detVideo ||= Object.assign(document.createElement("video"), { muted: true, playsInline: true });
  detVideo.srcObject = stream;
  await detVideo.play().catch(() => {});
  await fillDevices();
  startMicMeter();
  $("media-start").textContent = "Restart camera & microphone";
  refreshMedia();
}

async function fillDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const current = (kind) => stream?.getTracks().find((t) => t.kind === kind)?.getSettings().deviceId;
  for (const [select, kind, trackKind] of [["cam-select", "videoinput", "video"], ["mic-select", "audioinput", "audio"]]) {
    const el = $(select);
    el.textContent = "";
    for (const d of devices.filter((x) => x.kind === kind)) {
      el.appendChild(Object.assign(document.createElement("option"), { value: d.deviceId, textContent: d.label || kind }));
    }
    el.value = current(trackKind) || "";
  }
}

function startMicMeter() {
  audioCtx?.close().catch(() => {});
  audioCtx = new AudioContext();
  audioCtx.resume().catch(() => {});
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 1024;
  audioCtx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const ctx = audioCtx;
  const startedAt = performance.now();
  let heardSignal = false;
  const tick = () => {
    if (ctx !== audioCtx || ctx.state === "closed") return;
    analyser.getFloatTimeDomainData(buf);
    const rms = Math.sqrt(buf.reduce((a, v) => a + v * v, 0) / buf.length);
    peakLevel = Math.max(peakLevel, rms);
    if (rms > 0) heardSignal = true;
    if (!heardSignal && ctx.state === "running" && performance.now() - startedAt > DEAD_MIC_MS) {
      void switchFromDeadMic();
      return;
    }
    $("mic-level").style.width = `${Math.min(100, Math.round(rms * 400))}%`;
    refreshMedia();
    requestAnimationFrame(tick);
  };
  tick();
}

// The selected microphone only sends silence: move to another one (built-in first) and tell the candidate.
async function switchFromDeadMic() {
  const track = stream?.getAudioTracks()[0];
  const deadId = track?.getSettings().deviceId;
  if (deadId) deadMics.add(deadId);
  const devices = await navigator.mediaDevices.enumerateDevices();
  const next = pickFallbackMic(devices, deadMics);
  if (!next) {
    micNote = `"${track?.label ?? "This microphone"}" sends no sound and no other microphone is available. Connect one and press Restart.`;
    refreshMedia();
    return;
  }
  micNote = `"${track?.label ?? "The selected microphone"}" sent no sound, so the test switched to "${next.label || "another microphone"}".`;
  peakLevel = 0;
  $("mic-select").value = next.deviceId;
  await startMedia();
}

function refreshMedia() {
  const live = (kind) => !!stream?.getTracks().some((t) => t.kind === kind && t.readyState === "live");
  const verdict = evaluateMedia({ videoLive: live("video"), audioLive: live("audio"), peakLevel });
  renderChecks("media-list", micNote ? [...verdict.items, { label: micNote, status: "warn" }] : verdict.items);
  $("media-next").disabled = !verdict.ok;
  const vt = stream?.getVideoTracks()[0];
  const s = vt?.getSettings() ?? {};
  result.camera = { label: vt?.label ?? null, width: s.width ?? null, height: s.height ?? null, mic: stream?.getAudioTracks()[0]?.label ?? null, mic_peak: round(peakLevel, 3) };
}

function stopStream() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
}

// ---------- 3. face (MediaPipe, bundled in vendor/) ----------
// The engine (11 MB wasm) and the face model (3.7 MB) take seconds to load and compile, so loading starts with the
// page, in the background, while the candidate does the screen and camera steps. A failed preload is retried here.
let landmarkerLoading = null;
let faceLoopStarted = false;
function prepareLandmarker() {
  if (!landmarkerLoading) {
    const fileset = {
      wasmLoaderPath: chrome.runtime.getURL("vendor/mediapipe/wasm/vision_wasm_internal.js"),
      wasmBinaryPath: chrome.runtime.getURL("vendor/mediapipe/wasm/vision_wasm_internal.wasm"),
    };
    const options = (delegate) => ({
      baseOptions: { modelAssetPath: chrome.runtime.getURL("vendor/models/face_landmarker.task"), delegate },
      runningMode: "VIDEO",
      numFaces: 2, // two, so a second person is seen
      outputFacialTransformationMatrixes: true,
    });
    landmarkerLoading = createWithFallback((o) => FaceLandmarker.createFromOptions(fileset, o), options).then(
      (loaded) => (landmarker = loaded),
      (err) => {
        landmarkerLoading = null;
        throw err;
      },
    );
  }
  return landmarkerLoading;
}

async function loadLandmarker() {
  if (faceLoopStarted) return;
  if (!landmarker) $("face-msg").textContent = "Loading face model...";
  await prepareLandmarker();
  $("face-msg").textContent = "";
  faceLoopStarted = true;
  requestAnimationFrame(loop);
}

let lastDetect = 0;
let lastVideoTime = -1;
function loop() {
  requestAnimationFrame(loop);
  const now = performance.now();
  if (!detVideo || now - lastDetect < DETECT_INTERVAL_MS || detVideo.readyState < 2 || detVideo.currentTime === lastVideoTime) return;
  lastDetect = now;
  lastVideoTime = detVideo.currentTime;
  const res = landmarker.detectForVideo(detVideo, now);
  const faces = res.faceLandmarks?.length ?? 0;
  secondPerson.update(faces, now);
  if (faces === 0) {
    latest = { faces, pose: null, vector: null, blink: false, t: now };
  } else {
    const f = computeFrameFeatures(res.faceLandmarks[0], res.facialTransformationMatrixes?.[0]?.data, detVideo.videoWidth / detVideo.videoHeight);
    latest = { faces, pose: f.pose, vector: f.vector, blink: f.blink, t: now };
    if (faces === 1 && !f.blink && f.vector) collector?.push(f.vector, now);
  }
  if (!$("step-face").hidden && !faceDone) updateFace();
}

function measureBrightness() {
  if (!detVideo?.videoWidth) return null;
  const c = (measureBrightness.canvas ||= Object.assign(document.createElement("canvas"), { width: 32, height: 24 }));
  const ctx = c.getContext("2d", { willReadFrequently: true });
  const v = detVideo;
  ctx.drawImage(v, v.videoWidth / 4, v.videoHeight / 4, v.videoWidth / 2, v.videoHeight / 2, 0, 0, c.width, c.height);
  const px = ctx.getImageData(0, 0, c.width, c.height).data;
  let sum = 0;
  for (let i = 0; i < px.length; i += 4) sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  return sum / (px.length / 4);
}

function updateFace() {
  const brightness = measureBrightness();
  // `latest` is always set by loop() before it calls this.
  const framing = latest.faces === 1 ? checkFraming({ pose: latest.pose, brightness }) : null;
  const verdict = evaluateFaceFrame({ faces: latest.faces, framing }, faceStable);
  faceStable = verdict.stableFrames;
  const notice = secondPerson.seen()
    ? [{ label: "A second person was seen on camera. This is recorded for the reviewer.", status: "warn" }]
    : [];
  renderChecks("face-list", [...verdict.items, ...notice]);
  if (verdict.ok) {
    faceDone = true;
    $("face-next").disabled = false;
    result.face = { faces: 1, brightness: round(brightness, 1), pose: latest.pose && Object.fromEntries(Object.entries(latest.pose).map(([k, v]) => [k, round(v, 2)])) };
  }
}

// ---------- 4. eye tracking (gaze-heatmap timed calibration) ----------
function showDot(target) {
  const dot = $("dot");
  dot.style.display = "block";
  dot.style.left = `${target[0] * innerWidth}px`;
  dot.style.top = `${target[1] * innerHeight}px`;
}
const overlay = (text) => {
  $("overlay-msg").textContent = text;
  $("dot").style.display = "none";
};
// Up to 3 of the 13 dots (and 1 of the 4 check dots) may be lost to a blink or a glance.
const MAX_LOST_DOTS = 3;
const MAX_LOST_CHECK_DOTS = 1;
const samplesOf = (pts) => pts.map((p) => p?.feats?.length ?? 0);

async function runGaze() {
  $("gaze-start").disabled = true;
  $("overlay").hidden = false;
  try {
    await document.documentElement.requestFullscreen();
  } catch {
    /* calibrate in the window */
  }
  let failures = 0;
  const attempts = [];
  let outcome = null;
  let detail = null;
  const calibrator = new Calibrator();
  try {
    // Until it passes, or it failed every try (then the candidate starts it again with the button).
    while (outcome === null || outcome.retry) {
      overlay(`Look at each red dot until it moves. Move your eyes, not your head.\nStarting in 3 s...\n\n${TIPS}`);
      await sleep(3000);
      overlay("");
      collector = new SampleCollector();
      // 13 dots (3x3 grid + 4 inner), not the 5-dot quick set: with only centre + corners the model barely knows the
      // screen edges, and the held-out check dots sit exactly there (measured ~20 % error on a MacBook camera).
      const base = await runDotSequence({ points: FULL_POINTS, collector, showDot, sleep, now: () => performance.now() });
      let qualityOk = false;
      let errorPct = null;
      let tip = TIP_TEXT.no_data;
      const attempt = { dot_samples: samplesOf(base), check_samples: null, gate: null, model_built: false };
      const baseDots = usableDots(base, MIN_SAMPLES_PER_POINT, MAX_LOST_DOTS);
      if (baseDots) {
        calibrator.setBase(baseDots, { width: innerWidth, height: innerHeight });
        const gate = evaluateCalibrationQuality(calibrator.pointStats);
        attempt.gate = { reasons: gate.reasons, metrics: gate.metrics };
        attempt.model_built = !!calibrator.model;
        qualityOk = gate.ok && !!calibrator.model;
        tip = gate.ok && !calibrator.model ? TIP_TEXT.validation_failed : gate.tip;
        if (qualityOk) {
          overlay(`Now ${VALIDATION_POINTS.length} check dots.`);
          await sleep(1200);
          const val = await runDotSequence({ points: VALIDATION_POINTS, collector, showDot, sleep, now: () => performance.now() });
          attempt.check_samples = samplesOf(val);
          const checkDots = usableDots(val, MIN_SAMPLES_PER_POINT, MAX_LOST_CHECK_DOTS);
          if (checkDots) {
            detail = calibrator.evaluateDetail(checkDots, innerWidth, innerHeight);
            errorPct = detail.mean_error_pct;
          } else {
            qualityOk = false;
            tip = "Your face was lost during the check dots.";
          }
        }
      }
      attempts.push({ ...attempt, error_pct: round(errorPct) });
      collector = null;
      outcome = gazeOutcome({ errorPct, qualityOk, failures, thresholdPct: ERROR_THRESHOLD_PCT, failedPct: FAILED_ERROR_PCT });
      result.gaze = {
        mode: outcome.mode,
        error_pct: round(errorPct),
        attempts: failures + 1,
        viewport: { w: innerWidth, h: innerHeight },
        model_kind: calibrator.model?.kind ?? null,
        // Zone mode keeps the model too when the error is still usable (<= FAILED_ERROR_PCT): webcam calibration
        // typically lands at 15-30 %, and without a model the test logs no gaze points and the heat map stays empty.
        model: outcome.mode === "point" || (Number.isFinite(errorPct) && errorPct <= FAILED_ERROR_PCT) ? calibrator.model : null, // a finite error means the model exists
        head_drift: detail?.head_drift ?? null,
        // Why each attempt passed or failed, so a reviewer (and we) can tell no-face from weak-iris from head-moved.
        attempts_detail: attempts,
        screen: { w: screen.width, h: screen.height, extended: screen.isExtended ?? null },
      };
      if (outcome.retry) {
        failures += 1;
        result.failures.push({ step: "gaze", reason: outcome.reason, error_pct: round(errorPct) });
        overlay(`Calibration was not accurate enough. ${tip}\nTrying again in 4 s...`);
        await sleep(4000);
      }
    }
  } finally {
    collector = null;
    $("overlay").hidden = true;
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  }
  // Precise vs zone accuracy is for the reviewer (it is in the report), not something the candidate can act on.
  // Without a model the test logs no gaze points, so say so instead of "set up" and offer another try.
  // Eye tracking that never calibrated cannot be skipped: without it the test cannot tell where the candidate looks.
  const usable = !!outcome?.passed && !!result.gaze?.model;
  if (!usable) gazeRunsFailed += attempts.length;
  const canSkip = !usable && gazeRunsFailed >= GAZE_SKIP_AFTER_RUNS;
  $("gaze-msg").textContent = usable
    ? "Eye tracking is set up. You can continue."
    : canSkip
      ? "Eye tracking could not be calibrated. You can try again, or continue without it: the test still checks your face, camera and screen, and your recruiter will see that eye tracking was not available."
      : "Eye tracking could not be calibrated. Sit 50-70 cm away, light your face from the front, keep your head still and try again.";
  $("gaze-start").textContent = usable ? "Start eye calibration" : "Try again";
  $("gaze-start").disabled = usable;
  $("gaze-next").disabled = !usable;
  $("gaze-skip").hidden = !canSkip;
}

// ---------- 5. typing warm-up (copy a short passage for 60 s) ----------
// Only timing numbers leave this page (lib/warmup.js): never the typed text. Skipping is never a failure.
let warmupTimer = null;
function startWarmup() {
  const box = $("warmup-text");
  const ta = $("warmup-input");
  box.textContent = WARMUP_TEXT;
  ta.value = "";
  const keys = [];
  let startedAt = null;
  const finishWarmup = () => {
    clearInterval(warmupTimer);
    ta.disabled = true;
    result.typing_warmup = warmupProfile(keys);
    $("warmup-msg").textContent = result.typing_warmup ? "Thanks, typing check recorded." : "Not enough typed to record; that is fine.";
    $("warmup-next").disabled = false;
  };
  ta.addEventListener("keydown", (e) => {
    if (ta.disabled || e.repeat || e.isComposing || ["Shift", "Control", "Alt", "Meta", "CapsLock", "Tab"].includes(e.key)) return;
    if (e.metaKey || e.ctrlKey) { e.preventDefault(); return; } // no paste / select-all shortcuts here
    const t = performance.now();
    if (startedAt == null) {
      startedAt = t;
      warmupTimer = setInterval(() => {
        const left = Math.max(0, Math.ceil((WARMUP_MS - (performance.now() - startedAt)) / 1000));
        $("warmup-msg").textContent = `${left} s left`;
        if (left <= 0) finishWarmup();
      }, 500);
    }
    keys.push({ t, key: e.key });
  });
  ta.addEventListener("paste", (e) => e.preventDefault());
  ta.addEventListener("drop", (e) => e.preventDefault());
  ta.focus();
}

// ---------- 6. done ----------
function showSummary() {
  const g = result.gaze;
  renderChecks("done-list", [
    { label: `Screen: ${result.display?.count ?? "?"} display, ${result.display?.screen.w}x${result.display?.screen.h}`, status: "ok" },
    { label: `Camera: ${result.camera?.label || "on"}`, status: "ok" },
    { label: `Microphone: ${result.camera?.mic || "on"}`, status: "ok" },
    { label: "Face: one person, centred, lit", status: "ok" },
    { label: g?.model ? "Eye tracking: set up" : "Eye tracking: not calibrated (no gaze heat map)", status: g?.model ? "ok" : "warn" },
    ...(result.env?.warning_extensions?.length ? [{ label: `${result.env.warning_extensions.length} extension(s) will be logged during the test`, status: "warn" }] : []),
  ]);
}

async function finish() {
  $("finish").disabled = true;
  stopStream();
  audioCtx?.close().catch(() => {});
  const reply = await chrome.runtime.sendMessage({
    type: "sb:calibration-result",
    // No "passed" here: the worker measures the environment again and decides pass / fail itself (lib/calibresult.js).
    result: { ...result, second_person: secondPerson.summary(performance.now()), session_id: sessionId(), return_tab_id: new URLSearchParams(location.search).get("return") },
  });
  // The worker answers {ok:false} when it refuses or fails to store the result: say so instead of going silent.
  if (reply?.ok === false) throw new Error(reply.error || "the app refused the result");
  // The app recomputes pass / fail; a failed run is started again from the beginning.
  if (reply?.passed === false) {
    const why = [];
    if (reply.checks?.alone === false) why.push("another person was on camera: make sure you are alone");
    if (reply.checks?.gaze === false) why.push("eye tracking was not accurate enough");
    if (reply.checks?.face === false) why.push("your face was not found clearly");
    if (reply.checks?.camera === false) why.push("the camera or microphone did not work");
    if (reply.checks?.env === false) why.push("the screen or browser check failed");
    $("done-title").textContent = `Calibration not passed: ${why.join("; ") || "please try again"}.`;
    $("finish").textContent = "Start calibration again";
    $("finish").disabled = false;
    mustRestart = true;
  }
}

// ---------- wiring ----------
$("env-recheck").addEventListener("click", checkEnvironment);
$("env-next").addEventListener("click", () => { markDone("env"); show("media"); });
$("media-start").addEventListener("click", startMedia);
$("cam-select").addEventListener("change", startMedia);
$("mic-select").addEventListener("change", () => {
  // A level heard on the previous microphone must not let a silent one pass.
  peakLevel = 0;
  micNote = "";
  void startMedia();
});
$("media-next").addEventListener("click", async () => {
  markDone("media");
  show("face");
  try {
    await loadLandmarker();
  } catch (err) {
    $("face-msg").textContent = `Face model failed to load: ${err.message}`;
  }
});
$("face-next").addEventListener("click", () => { markDone("face"); show("gaze"); });
$("gaze-start").addEventListener("click", () => runGaze().catch((err) => {
  $("gaze-msg").textContent = `Eye calibration error: ${err.message}`;
  $("gaze-start").disabled = false;
}));
$("gaze-skip").addEventListener("click", () => {
  result.gaze = { ...result.gaze, mode: "unavailable", model: null, model_kind: null, attempts: Math.min(gazeRunsFailed, 10) };
  $("gaze-skip").hidden = true;
  $("gaze-next").disabled = false;
  $("gaze-next").click();
});
$("gaze-next").addEventListener("click", () => {
  markDone("gaze");
  if (warmupOn()) { show("warmup"); startWarmup(); return; }
  showSummary();
  show("done");
});
$("warmup-next").addEventListener("click", () => { markDone("warmup"); showSummary(); show("done"); });
$("warmup-skip").addEventListener("click", () => {
  // The running countdown must not fill the profile in after the candidate skipped.
  clearInterval(warmupTimer);
  $("warmup-input").disabled = true;
  result.typing_warmup = null;
  markDone("warmup");
  showSummary();
  show("done");
});
$("finish").addEventListener("click", () => {
  if (mustRestart) return location.reload();
  return finish().catch((err) => {
    $("done-title").textContent = `Could not save: ${err.message}`;
    $("finish").disabled = false;
  });
});

export function start() {
  if (new URLSearchParams(location.search).get("embed") === "1") {
    $("intro").textContent = "Finish every step once. Your assessment continues automatically when you are done.";
    // Tells the test page this frame loaded and started; it opens the calibration again otherwise. Nothing else is sent.
    if (globalThis.parent !== globalThis) globalThis.parent.postMessage({ source: "skillbrew-calibration", type: "ready" }, "*");
  }
  if (!sessionId()) {
    document.body.textContent = "Open calibration from your assessment page.";
  } else {
    show("env");
    checkEnvironment();
    prepareLandmarker().catch(() => {}); // the face step shows the error if it still fails there
  }
}
start();
