// Addressing the proctoring API. Two server flavours, told apart by the configured ingest URL alone (so the one
// ingest URL setting - Options / the build default - is the whole API base: origin + path prefix):
//   lab ingest service   https://host/ingest                                    routes at the root, no trailing slash
//   SkillBrew backend    https://host/api/v1/cheating-detector/proctor/ingest/   Django routes (trailing slash); replies
//                        come in the {status, status_code, message, data} envelope
// The pinned base (lockdown state `base`) keeps the flavour: a lab base is a bare origin (as before, so a lockdown
// persisted by an older version still works), a backend base ends with "/".

const LAB_PATHS = Object.freeze({
  ingest: "/ingest",
  verify: "/lockdown/verify",
  heartbeat: "/lockdown/heartbeat",
  end: "/lockdown/end",
  sourceKeys: "/lockdown/source-keys",
});
const BE_PATHS = Object.freeze({
  ingest: "ingest/",
  verify: "lockdown/verify/",
  heartbeat: "lockdown/heartbeat/",
  end: "lockdown/end/",
  sourceKeys: "lockdown/source-keys/",
});

/** The API base of an ingest URL: ".../ingest" -> the part before it (lab), ".../ingest/" -> the part before "ingest/"
 *  ending in "/" (backend); any other path -> the origin. null for an unparsable URL. */
export function apiBaseOf(ingestUrl) {
  let u;
  try {
    u = new URL(ingestUrl);
  } catch {
    return null;
  }
  const p = u.pathname;
  if (p.endsWith("/ingest/")) return u.origin + p.slice(0, -"ingest/".length);
  if (p.endsWith("/ingest")) return u.origin + p.slice(0, -"/ingest".length);
  return u.origin;
}

export const isBackendBase = (base) => typeof base === "string" && base.endsWith("/");

/** The URL of a named route (ingest, verify, heartbeat, end, sourceKeys) under a pinned base. */
export function apiUrl(base, name) {
  const path = (isBackendBase(base) ? BE_PATHS : LAB_PATHS)[name];
  if (!path) throw new Error(`unknown API route: ${name}`);
  return base + path;
}

/** True when `url` is one of the base's routes. */
export const isUnderBase = (url, base) => typeof url === "string" && typeof base === "string" && url.startsWith(isBackendBase(base) ? base : `${base}/`);

/** A reply in the lab's flat shape: a backend envelope becomes its data (an error one {ok: false, error: message}). */
export function unwrapEnvelope(body) {
  if (!body || typeof body !== "object" || typeof body.status !== "boolean" || !("status_code" in body)) return body;
  const data = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : {};
  return body.status ? { ...data } : { ok: false, error: body.message, ...data };
}
