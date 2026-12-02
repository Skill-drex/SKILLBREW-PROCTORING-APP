// Page <-> extension bridge over window.postMessage. Lets a web page (the SkillBrew assessment) find and drive the
// extension without knowing its id. Classic script (like lib/guard.js): loaded as a content script after
// lib/build-config.js and lib/origins.js (the trusted origins and the session id format live there), and
// side-effect-imported by the service worker and tests. Publishes globalThis.SBBridge.
(() => {
  // Not the extension's "skillbrew-page": a SkillBrew browser extension still installed must not act on the app's requests.
  const PAGE_SOURCE = "skillbrew-app-page";
  const EXT_SOURCE = "skillbrew-ext";
  const BRIDGE_TYPES = ["hello", "open_calibration", "calibration_status", "source_keys", "lockdown_start", "lockdown_end", "page_violation", "agent_status", "install_agent", "agent_request"];
  // Routes of the app's system checks a page may use, and the fields each takes (everything else is dropped).
  const AGENT_ROUTES = ["status", "session", "guard", "guard_pull", "browser"];
  const AGENT_KEY_RE = /^[A-Za-z0-9._~+/=-]{1,128}$/;
  // The text in the test window's title: the agent keeps that window and closes the others.
  const MARKER_RE = /^[A-Za-z0-9-]{6,40}$/;
  const markerOf = (b) => (typeof b.marker === "string" && MARKER_RE.test(b.marker) ? { marker: b.marker } : {});
  const agentBody = {
    status: () => ({}),
    guard_pull: () => ({}),
    guard: (b) => (typeof b.enabled === "boolean" ? { enabled: b.enabled, ...markerOf(b) } : null),
    browser: (b) => (b.action === "check" || b.action === "close" ? { action: b.action, ...markerOf(b) } : null),
    session: (b) => (O.isSessionId(b.session_id) && (b.key === undefined || (typeof b.key === "string" && AGENT_KEY_RE.test(b.key))) ? { session_id: b.session_id, ...(b.key && { key: b.key }) } : null),
  };
  const CALIBRATION_TTL_MS = 30 * 60 * 1000;
  const O = globalThis.SBOrigins;
  const TOKEN_RE = /^[\w.-]{10,2048}$/;
  const CHEAT_TYPE_RE = /^[A-Z_]{2,40}$/;

  // The real SkillBrew sites (skillbrew.ai and its subdomains, HTTPS only); localhost too in a dev build.
  const isAllowedOrigin = (origin) => O.isAllowedOrigin(origin);

  /** A page message is relayed only when it comes from the page itself, from an allowed origin, in our format. */
  function parsePageMessage(event, win) {
    if (!event || event.source !== win || !isAllowedOrigin(event.origin)) return null;
    const d = event.data;
    if (!d || typeof d !== "object" || d.source !== PAGE_SOURCE) return null;
    if (typeof d.id !== "string" || d.id.length > 64 || !BRIDGE_TYPES.includes(d.type)) return null;
    return { id: d.id, type: d.type, payload: d.payload && typeof d.payload === "object" ? d.payload : {} };
  }

  const sessionIdOf = (p) => (O.isSessionId(p.session_id) ? p.session_id : null);
  const idOf = (v) => (Number.isInteger(v) || (typeof v === "string" && /^\d{1,20}$/.test(v)) ? String(v) : null);

  /** Validates the payload of each bridge type; -> { ok:true, value } or { ok:false, error }. */
  function validatePayload(type, payload = {}) {
    switch (type) {
      case "source_keys": {
        const session_id = sessionIdOf(payload);
        return session_id ? { ok: true, value: { session_id } } : { ok: false, error: "session_id must match ^[\\w-]{1,64}$" };
      }
      case "hello":
      case "calibration_status":
      case "open_calibration": {
        const session_id = sessionIdOf(payload);
        // hello may omit the id, but a malformed one is an error, not "any session".
        if ((type !== "hello" || payload.session_id !== undefined) && !session_id) {
          return { ok: false, error: "session_id must match ^[\\w-]{1,64}$" };
        }
        // open_calibration with embed: the page shows calibrate.html in a frame instead of a new tab.
        return { ok: true, value: type === "open_calibration" && payload.embed === true ? { session_id, embed: true } : { session_id } };
      }
      // The desktop app setup gate: no payload; anything the page sends is dropped.
      case "agent_status":
      case "install_agent":
        return { ok: true, value: {} };
      case "agent_request": {
        const raw = payload.body && typeof payload.body === "object" ? payload.body : {};
        const body = AGENT_ROUTES.includes(payload.route) ? agentBody[payload.route](raw) : null;
        return body ? { ok: true, value: { route: payload.route, body } } : { ok: false, error: "agent route or body not allowed" };
      }
      case "lockdown_start":
      case "lockdown_end":
        return typeof payload.token === "string" && TOKEN_RE.test(payload.token)
          ? { ok: true, value: { token: payload.token } }
          : { ok: false, error: "token missing or malformed" };
      case "page_violation":
        if (typeof payload.cheating_type !== "string" || !CHEAT_TYPE_RE.test(payload.cheating_type)) {
          return { ok: false, error: "cheating_type missing" };
        }
        return {
          ok: true,
          value: {
            cheating_type: payload.cheating_type,
            test_id: idOf(payload.test_id),
            enroll_id: idOf(payload.enroll_id),
            submission_id: idOf(payload.submission_id),
            flagged: true,
          },
        };
      default:
        return { ok: false, error: "unknown bridge type" };
    }
  }

  /** Calibration result as the page sees it: valid only when passed, for this session, and recent. */
  function calibrationStatus(result, sessionId, now = Date.now()) {
    if (!result || (sessionId && result.session_id !== sessionId)) return { valid: false, at: null, passed: false, expired: false, gaze_mode: null, gaze_model: null, gaze_error_pct: null, head_ref: null };
    const fresh = now - (result.at || 0) <= CALIBRATION_TTL_MS;
    // The per-candidate gaze model goes to the test page, which predicts where they look during the test.
    // Zone-mode results carry a model only when its error was still usable; the page uses it for the heat map only.
    const gazeModel = result.gaze?.model ?? null;
    const gazeErrorPct = Number.isFinite(result.gaze?.error_pct) ? result.gaze.error_pct : null;
    // Head pose while looking at the screen during calibration: the test measures head turns from it.
    const pose = result.face?.pose;
    const headRef = Number.isFinite(pose?.yaw) && Number.isFinite(pose?.pitch) ? { yaw: pose.yaw, pitch: pose.pitch } : null;
    return { valid: !!result.passed && fresh, at: result.at || null, passed: !!result.passed, expired: !fresh, gaze_mode: result.gaze?.mode ?? null, gaze_model: gazeModel, gaze_error_pct: gazeErrorPct, head_ref: headRef };
  }

  globalThis.SBBridge = {
    PAGE_SOURCE,
    EXT_SOURCE,
    BRIDGE_TYPES,
    CALIBRATION_TTL_MS,
    isAllowedOrigin,
    parsePageMessage,
    validatePayload,
    calibrationStatus,
  };
})();
