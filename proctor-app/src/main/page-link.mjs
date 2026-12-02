// The connection to the test page, which runs in the candidate's own browser (no extension): a small HTTP server on
// 127.0.0.1 only. The website makes a random secret and hands it over in the skillbrew-proctor:// link, so only that
// page knows it. Every request needs a loopback Host (DNS rebinding), the paired site's Origin and that secret:
// a local program can fake an Origin, and another SkillBrew tab has the Origin but not the secret. A duplicated tab does
// have it (browsers copy sessionStorage), so every page load also has its own id and only one page is connected.
//
//   POST /page/message  {msg}             a message for the engine -> its reply
//   POST /page/poll     {state, replies}  waits for messages to the page -> {messages}; the first one answers at once
//   GET  /ui/<token>/<file>               the calibration page, framed by the test page
//   POST /ui/<token>/message              that page's messages
//
// The page always keeps one poll open. Browsers slow down timers in background tabs but not a waiting request, and a
// closed tab or a crashed browser ends the request at once.
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

export const PAGE_PORT = 8795; // not 8791: the separately installed agent may still be running there
export const SECRET_HEADER = "x-sb-page-secret";
export const PAGE_ID_HEADER = "x-sb-page-id";
export const PAGE_ID_RE = /^[\w-]{16,64}$/;
export const SECRET_RE = /^[A-Za-z0-9_-]{43,128}$/;
const MAX_BODY = 256 * 1024; // calibration results carry the gaze model
const POLL_WAIT_MS = 10000;
const GONE_MS = 5000; // between two polls, and while a reload loads the page again
const HOST_RE = /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;

const same = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
};
const num = (v) => (Number.isFinite(v) && v >= 0 && v < 100000 ? v : null);

/** What the page says about itself. It is not trusted: checked here, and its URL must be on the paired site. */
export function cleanState(raw, origin) {
  if (!raw || typeof raw !== "object" || typeof raw.url !== "string" || raw.url.length > 2048) return null;
  try {
    if (new URL(raw.url).origin !== origin) return null;
  } catch {
    return null;
  }
  return {
    url: raw.url,
    title: typeof raw.title === "string" ? raw.title.slice(0, 200) : "",
    userAgent: typeof raw.userAgent === "string" ? raw.userAgent.slice(0, 300) : "",
    focused: raw.focused === true,
    visible: raw.visible === true,
    fullscreen: raw.fullscreen === true, // the page itself, or the browser window (F11)
    pageFullscreen: raw.pageFullscreen === true,
    width: num(raw.width),
    height: num(raw.height),
    innerWidth: num(raw.innerWidth),
    innerHeight: num(raw.innerHeight),
    uploads: num(raw.uploads) ?? 0, // requests that are still sending data
  };
}

/**
 * onMessage(msg, {url, origin}) and onUiMessage(msg) -> reply; onReply(reply); onState(state); onGone(); serveUi(name,
 * {origin, token}) -> Response. isLocked() / lockedOrigin(): the running test.
 */
export function createPageLink({ isAllowedOrigin, isLocked, lockedOrigin, onMessage, onUiMessage, onReply, onState, onGone, serveUi, log = () => {}, pollWaitMs = POLL_WAIT_MS, goneMs = GONE_MS }) {
  let pair = null; // {secret, origin}
  let uiToken = null;
  let state = null;
  let waiting = null; // the open poll: finish(messages)
  let queue = [];
  let goneTimer = null;
  let owner = null; // the connected page's id

  function lost() {
    clearTimeout(goneTimer);
    goneTimer = null;
    owner = null;
    if (!state) return;
    state = null;
    queue = [];
    onGone();
  }
  const expectPoll = () => {
    clearTimeout(goneTimer);
    goneTimer = setTimeout(lost, goneMs);
  };

  /** From the link. While a test runs only its own site may pair again (a tab that was closed and opened again). */
  function setPair({ secret, origin }) {
    if (!SECRET_RE.test(secret ?? "") || !isAllowedOrigin(origin)) return false;
    if (isLocked() && origin !== lockedOrigin()) return false;
    if (pair && same(pair.secret, secret) && pair.origin === origin) return true;
    waiting?.([]);
    lost();
    pair = { secret, origin };
    uiToken = randomBytes(32).toString("base64url");
    return true;
  }

  function send(message) {
    if (!state) return false;
    queue.push(message);
    waiting?.(queue.splice(0));
    return true;
  }

  function reply(res, status, body, origin) {
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (origin) Object.assign(headers, { "Access-Control-Allow-Origin": origin, Vary: "Origin" });
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  }

  async function readJson(req) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return null;
    const parts = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > MAX_BODY) return null;
      parts.push(part);
    }
    try {
      const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
      return body && typeof body === "object" && !Array.isArray(body) ? body : null;
    } catch {
      return null;
    }
  }

  function poll(res, body, origin, pageId) {
    const next = cleanState(body.state, origin);
    if (!next) return reply(res, 400, { ok: false, error: "bad state" }, origin);
    const fresh = !state || owner !== pageId;
    owner = pageId;
    waiting?.([]); // the newest poll of the page wins
    clearTimeout(goneTimer);
    state = next;
    onState(state);
    for (const r of Array.isArray(body.replies) ? body.replies.slice(0, 50) : []) onReply(r);
    let timer = null;
    const finish = (messages) => {
      if (waiting !== finish) return;
      waiting = null;
      clearTimeout(timer);
      expectPoll();
      reply(res, 200, { ok: true, messages }, origin);
    };
    waiting = finish;
    res.on("close", () => {
      if (waiting !== finish) return; // answered, or replaced
      waiting = null;
      owner = null; // the tab was closed or loaded again: its next page may connect
      clearTimeout(timer);
      expectPoll();
    });
    if (fresh || queue.length) return finish(queue.splice(0));
    timer = setTimeout(() => finish([]), pollWaitMs);
    return undefined;
  }

  async function handle(req, res) {
    if (!HOST_RE.test(req.headers.host ?? "")) return reply(res, 403, { ok: false, error: "host not allowed" });
    const { pathname } = new URL(req.url, "http://127.0.0.1");
    const origin = req.headers.origin;

    const ui = /^\/ui\/([\w-]+)\/(.+)$/.exec(pathname);
    if (ui) {
      if (!pair || !uiToken || !same(ui[1], uiToken)) return reply(res, 404, { ok: false, error: "not found" });
      if (req.method === "POST" && ui[2] === "message") {
        if (origin !== `http://${req.headers.host}`) return reply(res, 403, { ok: false, error: "origin not allowed" });
        const body = await readJson(req);
        return body ? reply(res, 200, (await onUiMessage(body)) ?? null) : reply(res, 400, { ok: false, error: "bad request" });
      }
      if (req.method !== "GET") return reply(res, 405, { ok: false, error: "method not allowed" });
      const file = await serveUi(ui[2], { origin: pair.origin, token: uiToken });
      res.writeHead(file.status, Object.fromEntries(file.headers));
      return res.end(Buffer.from(await file.arrayBuffer()));
    }

    if (pathname !== "/page/message" && pathname !== "/page/poll") return reply(res, 404, { ok: false, error: "not found" });
    if (!pair || origin !== pair.origin) return reply(res, 403, { ok: false, error: "open this test in SkillBrew Proctor first" });
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST",
        "Access-Control-Allow-Headers": `Content-Type, ${SECRET_HEADER}, ${PAGE_ID_HEADER}`,
        "Access-Control-Allow-Private-Network": "true", // Chrome asks before a public page may reach this computer
        Vary: "Origin",
      });
      return res.end();
    }
    if (req.method !== "POST") return reply(res, 405, { ok: false, error: "method not allowed" }, origin);
    if (!same(req.headers[SECRET_HEADER], pair.secret)) return reply(res, 401, { ok: false, error: "not paired" }, origin);
    const pageId = req.headers[PAGE_ID_HEADER] ?? "";
    const body = PAGE_ID_RE.test(pageId) ? await readJson(req) : null;
    if (!body) return reply(res, 400, { ok: false, error: "bad request" }, origin);
    if (owner && owner !== pageId) return reply(res, 409, { ok: false, error: "open in another tab" }, origin);
    if (pathname === "/page/poll") return poll(res, body, origin, pageId);
    // Only the page that is there (it polls) can act: its URL is the one the engine locks the test to.
    if (!state || owner !== pageId) return reply(res, 409, { ok: false, error: "page not connected" }, origin);
    return reply(res, 200, (await onMessage(body, { url: state.url, origin })) ?? null, origin);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      log("page link:", err.message);
      if (!res.headersSent) reply(res, 500, { ok: false, error: "internal error" });
      else res.end();
    });
  });
  server.requestTimeout = 15000; // a client that never finishes sending is dropped; a waiting poll is not affected

  return {
    setPair,
    send,
    state: () => state,
    calibrationBase: () => (uiToken ? `http://127.0.0.1:${server.address()?.port}/ui/${uiToken}/` : null),
    /** Loopback only. Another port would not help: the website knows just this one. */
    listen: (port = PAGE_PORT) =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          server.on("error", (err) => log("page link:", err.message));
          resolve(server.address().port);
        });
      }),
    close() {
      clearTimeout(goneTimer);
      waiting?.([]);
      server.close();
      server.closeAllConnections();
    },
  };
}
