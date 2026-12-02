// The system checks (proctor-agent/) as the engine sees them. The agent ships inside the app and runs as its child
// process (src/main/agent-process.mjs); only the app knows its port and secret.
//   host.agentRequest(method, path, body) -> {status, body} (status 0 = not running)
//   host.agentRestart(), host.agentStop()
const NOT_RUNNING = Object.freeze({ ok: false, error: "agent_missing" });

export function createAgent({ host }) {
  async function health() {
    const r = await host.agentRequest("GET", "/health");
    return r.status === 200 && r.body?.ok ? r.body : null;
  }

  // {installed, running, version}: always installed, it is part of the app.
  async function status() {
    const h = await health();
    return { installed: true, running: !!h, version: typeof h?.version === "string" ? h.version.slice(0, 40) : null };
  }

  async function restart() {
    if (!(await health())) await host.agentRestart();
    return { ok: true, ...(await status()) };
  }

  /**
   * A page's call. {locked, testTab}: while a lockdown runs only the test page may change anything. The focus guard is
   * driven by the app itself (it follows the lockdown), so a page can neither switch it off nor detach the agent.
   */
  async function request(route, body, { locked, testTab, origin }) {
    if (locked && !testTab && route !== "status") return { ok: false, error: "forbidden" };
    if (body?.marker) host.setMarker(body.marker);
    if (route === "guard") return { ok: true, managed_by: "app" };
    if (route === "guard_pull") return { ok: true, pulled: locked ? host.pullToFront() : false };
    const path = { status: "/status", session: "/session", browser: "/browser" }[route];
    if (!path) return { ok: false, error: "unknown route" };
    let payload = body;
    if (route === "browser") payload = { ...body, origin }; // the window on this site is the one that stays open
    if (route === "session") {
      // The agent reports to the server of the page's own site; a page cannot name another one.
      const site = host.siteOf(origin);
      if (!site) return { ok: false, error: "unknown site" };
      payload = { ...body, ingest_url: site.ingestUrl };
    }
    const r = await host.agentRequest(route === "status" ? "GET" : "POST", path, payload);
    if (r.status === 0) return { ...NOT_RUNNING };
    return { ...r.body, ok: r.status === 200 && r.body?.ok !== false, http_status: r.status };
  }

  // After the sitting (lib/teardown.js): the agent has no install of its own, it stops with the app.
  async function requestUninstall() {
    const running = !!(await health());
    await host.agentStop();
    return { status: running ? "scheduled" : "not_running", http_status: running ? 200 : null, reason: null, attempts: running ? 1 : 0 };
  }

  return { health, status, restart, request, requestUninstall };
}
