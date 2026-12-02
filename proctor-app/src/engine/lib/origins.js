// Trusted origins and id formats, in one place (lib/bridge.js, lib/lockdown.js, background.js, calibrate.js and
// scripts/build.mjs all read them from here). Classic script, like lib/bridge.js: loaded as a content script after
// lib/build-config.js and side-effect-imported by the worker, ES modules and tests. Publishes globalThis.SBOrigins.
// localhost is trusted only in a dev build (lib/build-config.js DEV=true): in the shipped build a candidate could
// otherwise point the Options ingest URL at a local proxy that sees the client key and drops or rewrites strikes.
(() => {
  if (globalThis.SBOrigins) return;
  const SESSION_ID_RE = /^[\w-]{1,64}$/;
  const SKILLBREW_ORIGIN_RE = /^https:\/\/([a-z0-9-]+\.)*skillbrew\.(ai|io)$/;
  // Manifest match patterns for externally_connectable, web_accessible_resources and host_permissions.
  const PROD_MATCHES = ["https://skillbrew.ai/*", "https://*.skillbrew.ai/*", "https://skillbrew.io/*", "https://*.skillbrew.io/*"];
  const PROD_INGEST_URL = "https://api.skillbrew.ai/ingest";
  // The desktop app's local API (lib/agent.js). Its one host permission is in both builds; it is never an ingest
  // server or a trusted page origin.
  const AGENT_ORIGIN = "http://127.0.0.1:8791";
  const AGENT_MATCH = "http://127.0.0.1:8791/*";
  // The block between the dev-only markers is replaced by inert values in the Web Store package (scripts/package.mjs):
  // the shipped zip carries no localhost ingest URL at all.
  // @dev-only-begin
  const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
  const DEV_MATCHES = ["http://localhost/*", "http://127.0.0.1/*"];
  const DEV_INGEST_URL = "http://localhost:8787/ingest";
  const DEV_AGENT_RE = /^http:\/\/(localhost|127\.0\.0\.1):\d{1,5}$/;
  // @dev-only-end

  const originOf = (url) => {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  };

  function forBuild(dev) {
    const isAllowedOrigin = (origin) => typeof origin === "string" && (SKILLBREW_ORIGIN_RE.test(origin) || (dev && LOCAL_ORIGIN_RE.test(origin)));
    // An ingest URL is allowed when its origin is, and it is a plain http(s) URL without credentials.
    const isAllowedIngestUrl = (url) => {
      if (typeof url !== "string" || url.length > 2048) return false;
      let u;
      try {
        u = new URL(url);
      } catch {
        return false;
      }
      return !u.username && !u.password && isAllowedOrigin(u.origin);
    };
    // The desktop app's API base: exactly AGENT_ORIGIN in the shipped build (the only one it has a host permission
    // for), any loopback http port in a dev build (the developer app's NEXT_PUBLIC_PROCTOR_AGENT_URL).
    const isAllowedAgentBase = (base) => typeof base === "string" && (base === AGENT_ORIGIN || (dev && DEV_AGENT_RE.test(base)));
    return Object.freeze({
      DEV: !!dev,
      AGENT_ORIGIN,
      AGENT_MATCH,
      isAllowedAgentBase,
      SESSION_ID_RE,
      isSessionId: (id) => typeof id === "string" && SESSION_ID_RE.test(id),
      isAllowedOrigin,
      isAllowedUrl: (url) => isAllowedOrigin(originOf(url)),
      isAllowedIngestUrl,
      // lib/build-config.js INGEST_URL (scripts/build.mjs SB_INGEST_URL) when set and trusted by this build.
      DEFAULT_INGEST_URL: isAllowedIngestUrl(globalThis.SBBuild?.INGEST_URL) ? globalThis.SBBuild.INGEST_URL : dev ? DEV_INGEST_URL : PROD_INGEST_URL,
      MATCHES: Object.freeze(dev ? [...DEV_MATCHES, ...PROD_MATCHES] : [...PROD_MATCHES]),
    });
  }

  const current = forBuild(globalThis.SBBuild?.DEV === true);
  Object.defineProperty(globalThis, "SBOrigins", {
    value: Object.freeze({ ...current, forBuild, PROD_MATCHES, DEV_MATCHES }),
    writable: false,
    configurable: false,
  });
})();
