// Runs the system checks (proctor-agent) as a child process of the app.
// The app makes a random secret per start and hands it over on the child's stdin, never on the command line or in the
// environment, where other programs could read it. The agent picks a free port and refuses every request without the
// secret. stdin stays open: when the app ends, even by a crash, the agent sees it close and stops too.
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";

export const SECRET_HEADER = "X-SB-App-Secret";
const READY_TIMEOUT_MS = 30000; // the first start of a packaged build can be slow (virus scanners)
const REQUEST_TIMEOUT_MS = 6000;
const BROWSER_TIMEOUT_MS = 45000; // closing browsers waits for each of them
const STOP_TIMEOUT_MS = 8000;
const RESTART_MIN_MS = 1000;
const RESTART_MAX_MS = 30000;
const STATUS_CACHE_MS = 2500;

/** spawn(cmd, args, options); command() -> {cmd, args}; onSession(session): the agent was bound, for resume(). */
export function createAgentProcess({ spawn, command, ingestUrl, fetchFn = (...a) => fetch(...a), log = () => {}, now = Date.now, onSession = () => {}, siteHeaders = [] }) {
  // Sites with extra headers (a named dev build only) reach the agent in its environment, never on its command line.
  const childEnv = siteHeaders.length ? { ...process.env, SB_SITE_HEADERS: JSON.stringify(siteHeaders) } : undefined;
  let child = null;
  let port = null;
  let secret = null;
  let starting = null;
  let stopped = true;
  let failures = 0;
  let restartTimer = null;
  let session = null; // the last accepted /session body: a restarted agent is bound again
  let guard = null; // {origin, marker} of the test page while a test runs
  let cached = { at: -Infinity, value: null };

  function launch() {
    return new Promise((resolve) => {
      const { cmd, args } = command();
      secret = randomBytes(32).toString("base64url");
      let settled = false;
      const settle = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const p = spawn(cmd, [...args, "--embedded", "--ingest", ingestUrl], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(childEnv && { env: childEnv }) });
      child = p;
      const timer = setTimeout(() => {
        log("agent did not become ready");
        p.kill();
        settle(false);
      }, READY_TIMEOUT_MS);
      p.stdin.on("error", () => {});
      p.stdin.write(`${secret}\n`);
      createInterface({ input: p.stdout }).on("line", (line) => {
        if (settled) return;
        try {
          const m = JSON.parse(line);
          if (m.ready === true && Number.isInteger(m.port)) {
            port = m.port;
            failures = 0;
            settle(true);
          }
        } catch {
          /* not the ready line */
        }
      });
      createInterface({ input: p.stderr }).on("line", (line) => log("agent:", line.slice(0, 500)));
      p.on("error", (err) => {
        log("agent failed to start:", err.message);
        gone(p);
        settle(false);
      });
      p.on("exit", (code) => {
        log("agent exited", code);
        gone(p);
        settle(false);
      });
    });
  }

  function gone(p) {
    if (child !== p) return;
    child = null;
    port = null;
    cached = { at: -Infinity, value: null };
    if (stopped) return;
    failures += 1;
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => start().catch(() => {}), Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** (failures - 1)));
    restartTimer.unref?.();
  }

  async function start() {
    stopped = false;
    clearTimeout(restartTimer);
    if (port) return true;
    starting ??= launch().finally(() => {
      starting = null;
    });
    const ok = await starting;
    if (ok && session) await send("POST", "/session", session);
    if (ok && guard) await send("POST", "/guard", { enabled: true, ...guard });
    return ok;
  }

  async function send(method, path, body) {
    if (!port) return { status: 0, body: {} };
    try {
      const res = await fetchFn(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { [SECRET_HEADER]: secret, ...(method === "POST" && { "Content-Type": "application/json" }) },
        ...(method === "POST" && { body: JSON.stringify(body ?? {}) }),
        signal: AbortSignal.timeout(path === "/browser" ? BROWSER_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, body: json && typeof json === "object" ? json : {} };
    } catch {
      return { status: 0, body: {} };
    }
  }

  async function request(method, path, body) {
    if (starting) await starting;
    const r = await send(method, path, body);
    if (r.status === 200 && method === "POST" && path === "/session") {
      const same = session?.session_id === body.session_id && session?.ingest_url === body.ingest_url;
      session = { ...(same ? session : {}), ...body };
      onSession(session);
    }
    return r;
  }

  async function status() {
    if (now() - cached.at < STATUS_CACHE_MS) return cached.value;
    const r = await send("GET", "/status");
    cached = { at: now(), value: r.status === 200 ? r.body : null };
    return cached.value;
  }

  /**
   * After the app was restarted in the middle of a test: binds the new agent to it again. The page does that only when
   * it loads or runs the test, so on the setup steps it would stay "not connected". The keys cannot be asked for again:
   * the server would replace the page's key too. Only for the test that is still locked, on its own server.
   */
  async function resume(saved, { sessionId, ingestUrl: url }) {
    if (!sessionId || typeof saved?.key !== "string" || saved.session_id !== sessionId || saved.ingest_url !== url) return false;
    if (session) return false; // the page was faster
    const { session_id, key, ingest_url } = saved;
    return (await request("POST", "/session", { session_id, key, ingest_url })).status === 200;
  }

  return {
    start,
    request,
    resume,
    status,
    isRunning: () => !!port,
    /** true / false, or null when the checks cannot tell. */
    async mirroring() {
      const m = (await status())?.displays?.mirroring;
      return typeof m === "boolean" ? m : null;
    },
    async restart() {
      failures = 0;
      return start();
    },
    /** Follows the lockdown: closing other browsers runs only while a test runs. Called every few seconds. */
    async syncGuard(locked, { origin, marker } = {}) {
      if (locked && !origin) {
        // The test page is gone: never hold the candidate in a browser without it. The page coming back turns it on again.
        if (guard) await send("POST", "/guard", { enabled: false });
        guard = null;
      } else if (locked) {
        const back = !guard && session;
        const changed = !!guard && (guard.origin !== origin || guard.marker !== marker); // the page was loaded again
        guard = { origin, ...(marker && { marker }) };
        if (stopped) await start(); // the previous test's end stopped it
        else if (back) await send("POST", "/session", session); // switching the guard off also ended the binding
        cached.at = -Infinity; // a fresh /status also tells the agent the test window is alive
        const st = await status();
        if (st && (changed || st.focus_guard?.enabled !== true)) await send("POST", "/guard", { enabled: true, ...guard });
      } else if (guard) {
        guard = null;
        session = null;
        await send("POST", "/guard", { enabled: false });
      }
    },
    async stop() {
      // The next start belongs to another test: nothing of this one is carried over.
      session = null;
      guard = null;
      stopped = true;
      clearTimeout(restartTimer);
      const p = child;
      if (!p) return;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          p.kill();
          resolve();
        }, STOP_TIMEOUT_MS);
        p.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        p.stdin.end(); // the agent sends what it still has, then ends
      });
    },
  };
}
