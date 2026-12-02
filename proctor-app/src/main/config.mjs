// Which servers the app talks to. One app serves every site in config.json (skillbrew.ai and skillbrew.io). They are
// separate servers with separate accounts and sittings: the site of the test page decides which one a sitting uses.
// A packaged app ignores the environment: a candidate must not be able to point it at their own server. A source
// checkout uses the local stack: SB_APP_URL / SB_API_URL / SB_INGEST_URL, or SB_SITES (JSON, like config.json's list).
import { PAGE_PORT } from "./page-link.mjs";

export const LINK_SCHEME = "skillbrew-proctor";
export const UI_SCHEME = "skillbrew-proctor-ui";
export const UI_URL = `${UI_SCHEME}://app/`;

const localSite = (env) => ({
  id: "local",
  domains: ["localhost", "127.0.0.1"],
  appUrl: env.SB_APP_URL || "http://localhost:3001",
  apiUrl: env.SB_API_URL || "http://localhost:8000/api/",
  ingestUrl: env.SB_INGEST_URL || "http://localhost:8787/ingest",
  uninstallUrl: "",
});

export function resolveConfig({ packaged, built, env = {} }) {
  // `local`: made by package.mjs --local for this computer's own servers (plain http). Release builds never set it.
  if (packaged) return Object.freeze({ dev: built.local === true, pagePort: PAGE_PORT, sites: built.sites });
  return Object.freeze({ dev: true, pagePort: Number(env.SB_PAGE_PORT) || PAGE_PORT, sites: env.SB_SITES ? JSON.parse(env.SB_SITES) : [localSite(env)] });
}

/** The site a URL or origin belongs to, or null. Plain http counts only in a source checkout. */
export function siteOf({ sites, dev }, url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && !(dev && u.protocol === "http:")) return null;
  return sites.find((s) => s.domains.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`))) ?? null;
}

/** Extra request headers for a URL of a site that has them (a named dev build only, e.g. a Cloudflare Access service
 *  token for an internal environment), else {}. Never for a host outside that site. */
export function siteHeaders(config, url) {
  const headers = siteOf(config, url)?.extraHeaders;
  return headers && typeof headers === "object" ? { ...headers } : {};
}

/** The sites' extra headers for the agent: [{domains, headers}], only the sites that have them. */
export const agentSiteHeaders = ({ sites }) =>
  sites.filter((s) => s.extraHeaders && Object.keys(s.extraHeaders).length).map((s) => ({ domains: s.domains, headers: s.extraHeaders }));

const SECRET_RE = /^[A-Za-z0-9_-]{43,128}$/;

/**
 * skillbrew-proctor://open?origin=https://app.skillbrew.io&pair=... -> {origin, site, pair}, or null.
 * The test page in the candidate's browser opens it. `origin` must be one of the app's sites; `pair` is the secret that
 * page made: only a page that knows it can talk to the app (page-link.mjs).
 */
export function parseLink(link, config) {
  let u;
  try {
    u = new URL(link);
  } catch {
    return null;
  }
  if (u.protocol !== `${LINK_SCHEME}:` || u.host !== "open") return null;
  const origin = u.searchParams.get("origin");
  const site = siteOf(config, origin);
  const pair = u.searchParams.get("pair");
  if (!site || new URL(origin).origin !== origin || !SECRET_RE.test(pair ?? "")) return null;
  return { origin, site, pair };
}

export const linkIn = (argv) => argv.find((a) => a.startsWith(`${LINK_SCHEME}://`)) ?? null;

// Chromium / Node switches that would open the test window to automation, a fake camera or a fake server.
export const FORBIDDEN_SWITCHES = Object.freeze([
  "remote-debugging-port", "remote-debugging-pipe", "remote-debugging-address", "remote-allow-origins",
  "inspect", "inspect-brk", "inspect-port", "js-flags", "load-extension", "user-data-dir",
  "disable-web-security", "ignore-certificate-errors", "ignore-certificate-errors-spki-list", "allow-running-insecure-content",
  "host-rules", "host-resolver-rules", "use-fake-device-for-media-stream", "use-fake-ui-for-media-stream",
  "use-file-for-fake-video-capture", "use-file-for-fake-audio-capture", "auto-select-desktop-capture-source",
]);
export const forbiddenSwitch = (has) => FORBIDDEN_SWITCHES.find((s) => has(s)) ?? null;
