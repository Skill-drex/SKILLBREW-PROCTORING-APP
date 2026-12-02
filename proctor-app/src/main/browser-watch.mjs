// Watches the tabs of the candidate's browser through the agent (macOS) and tells the host what changed. There is no
// browser extension: this is how new tabs, tab switches and leaving the test page are seen at all.
export const WATCH_MS = 400;
export const IDLE_WATCH_MS = 2000;

/** Tries again this often when the tabs changed while they were read. */
const CHANGED_TRIES = 3;

/**
 * request(method, path, body) -> {status, body}: the agent. target() -> {origin, marker} of the test page, or null.
 * isLocked(). onTabs(windows, startedAt): a complete list; a list that could not be read is skipped, never taken as "all closed".
 * onProblem(error): reported when it changes ("" = fine again).
 */
export function createBrowserWatch({ request, target, isLocked, onTabs, onProblem = () => {}, now = Date.now, watchMs = WATCH_MS, idleMs = IDLE_WATCH_MS }) {
  let timer = null;
  let running = null;
  let again = false;
  let stopped = true;
  let problem = "";

  const send = async (body) => {
    const page = target();
    if (!page?.origin || !page.marker) return { ok: false, error: "no test page" };
    const r = await request("POST", "/tabs", { ...body, origin: page.origin, marker: page.marker });
    return r.status === 200 ? r.body : { ok: false, error: r.status === 0 ? "agent_missing" : "refused" };
  };

  async function look() {
    if (!target()?.marker) return;
    let startedAt = now();
    let r = await send({ action: "list" });
    for (let i = 1; i < CHANGED_TRIES && r.error === "changed" && !stopped; i += 1) {
      startedAt = now();
      r = await send({ action: "list" });
    }
    if (stopped || r.error === "changed") return;
    const state = r.ok ? "" : String(r.error ?? "error");
    if (state !== problem) onProblem((problem = state));
    if (r.ok && Array.isArray(r.windows)) onTabs(r.windows, startedAt);
  }

  function schedule() {
    clearTimeout(timer);
    // Windows and Linux have no such interface: ask rarely, a restarted agent might.
    if (!stopped) timer = setTimeout(refresh, isLocked() && problem !== "unsupported" ? watchMs : idleMs);
  }

  /** Looks now. One look at a time: a change during one is seen by another right after it. */
  function refresh() {
    if (stopped) return Promise.resolve();
    again = !!running;
    running ??= look()
      .catch(() => {})
      .finally(() => {
        running = null;
        if (again) refresh();
        else schedule();
      });
    return running;
  }

  return {
    refresh,
    /** close_tab, close_window, activate or goto; `keep` is the test tab. */
    async act(body) {
      const r = await send(body);
      if (!r.ok) onProblem(`${body.action}: ${r.error ?? "error"}`);
      refresh();
      return r.ok === true;
    },
    start() {
      stopped = false;
      refresh();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
