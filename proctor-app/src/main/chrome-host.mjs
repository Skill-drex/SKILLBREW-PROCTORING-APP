// The `chrome` API the engine (src/engine/) was written against. Only what the engine uses.
// The test page runs in the candidate's browser and is connected by page-link.mjs: window id 1 = its window, tab id 1 =
// the page, described by what the page reports. The app's own windows (status, timeline) get higher ids.
// What the page reports (left fullscreen, lost focus, gone) reaches the engine as the events it expects, so strikes and
// logs are the same. On macOS browser-watch.mjs also lists the browser's other tabs and windows: they get ids from
// OTHER_ID up, and the engine's calls close them or bring the test tab back. The test tab and its window are never
// closed, and a web page cannot be made fullscreen from here.
// Electron objects are injected, so this runs under node in tests.

export const NONE = -1;
export const MAIN_ID = 1;
/** Tab and window ids of the browser start here, above the ids of the app's own windows. */
export const OTHER_ID = 1_000_000;
const GOTO_AGAIN_MS = 2000;
const ACTIVATE_AGAIN_MS = 1000;
const FULLSCREEN_SETTLE_MS = 1000; // just after entering fullscreen the browser still reports the old size
const UI_TYPES = ["sb:calibration-env", "sb:calibration-result"];
const IDLE_POLL_MS = 5000;
const MESSAGE_TIMEOUT_MS = 3000;

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

export class HostEvent {
  #listeners = new Set();
  addListener(fn) {
    this.#listeners.add(fn);
  }
  fire(...args) {
    for (const fn of this.#listeners) fn(...args);
  }
}

/**
 * deps: { screen, powerMonitor, powerSaveBlocker, platform, arch, ownUrl, version, store,
 *         agent: { request, restart, stop, mirroring }, siteOf(url), currentSite(), openOwnPage(url), onUninstallSelf(url),
 *         page: { state() -> the connected page or null, send(message) -> bool, calibrationUrl(query) },
 *         browser: { act(body) -> bool, refresh() } (browser-watch.mjs), isLocked() }
 */
export function createChromeHost(deps) {
  const { screen, powerMonitor, powerSaveBlocker, platform, arch, ownUrl, version, store, agent, siteOf, currentSite, openOwnPage, onUninstallSelf, page, browser = { act: async () => false, refresh() {} }, isLocked = () => false, now = Date.now } = deps;
  const ev = {
    tabs: { onCreated: new HostEvent(), onRemoved: new HostEvent(), onReplaced: new HostEvent(), onUpdated: new HostEvent(), onActivated: new HostEvent(), onMoved: new HostEvent() },
    windows: { onCreated: new HostEvent(), onRemoved: new HostEvent(), onBoundsChanged: new HostEvent(), onFocusChanged: new HostEvent() },
    nav: { onBeforeNavigate: new HostEvent(), onCommitted: new HostEvent() },
    idle: new HostEvent(),
    display: new HostEvent(),
    downloads: { onCreated: new HostEvent(), onChanged: new HostEvent() },
    message: new HostEvent(),
    connect: new HostEvent(),
    storage: new HostEvent(),
    alarm: new HostEvent(),
    extensions: { onInstalled: new HostEvent(), onEnabled: new HostEvent(), onDisabled: new HostEvent(), onUninstalled: new HostEvent() },
    permissions: new HostEvent(),
  };

  let marker = null; // the text in the test window's title (how the agent finds it on Windows / Linux)
  let lastUrl = null; // also after the page is gone
  let shown = null; // the page state the engine was last told about
  let tabsSeen = null; // the last list: {windows: Map id -> {incognito, active}, tabs: Map id -> {windowId, url}}
  let testTab = null; // the browser's own ids of the test tab and its window
  let testWindow = null;
  let awayUrl = null; // where the test tab is while it is not on the test's site
  let sentBack = { url: null, at: -Infinity };
  let activatedAt = -Infinity;
  let fullscreenAt = -Infinity;
  let settleTimer = null;
  let backAt = -Infinity; // the test tab was certainly in front at this time
  let nextId = MAIN_ID + 1;
  const extra = new Map(); // id -> BrowserWindow of the app's own pages
  const alive = (w) => !!w && !w.isDestroyed();

  // ---------- windows and tabs ----------
  const pageWindow = (p) => ({ id: MAIN_ID, type: "normal", state: p.fullscreen ? "fullscreen" : "normal", incognito: false, focused: p.focused, left: 0, top: 0, ...(now() - fullscreenAt >= FULLSCREEN_SETTLE_MS && { width: p.width, height: p.height }), toolbars: !p.pageFullscreen });
  const pageTab = (p) => ({ id: MAIN_ID, windowId: MAIN_ID, url: p.url, title: p.title, active: true, incognito: false, status: "complete" });
  function winInfo(w, id) {
    const b = w.getBounds();
    return { id, type: "normal", state: w.isMinimized() ? "minimized" : w.isMaximized() ? "maximized" : "normal", incognito: false, focused: w.isFocused(), left: b.x, top: b.y, width: b.width, height: b.height };
  }
  function tabInfo(w, id) {
    const wc = w.webContents;
    return { id, windowId: id, url: wc.getURL(), title: wc.getTitle(), active: true, incognito: false, status: wc.isLoading() ? "loading" : "complete" };
  }
  const missing = (id) => new Error(`No window or tab with id ${id}`);
  function find(id) {
    const w = extra.get(id);
    if (!alive(w)) throw missing(id);
    return w;
  }
  function pageOrThrow() {
    const p = page.state();
    if (!p) throw missing(MAIN_ID);
    return p;
  }
  const otherTab = (id) => {
    const t = tabsSeen?.tabs.get(id);
    if (!t) throw missing(id);
    const w = tabsSeen.windows.get(t.windowId);
    return { id, windowId: t.windowId, url: t.url, title: "", active: w?.active === id, incognito: w?.incognito === true, status: "complete" };
  };
  const otherWindow = (id) => {
    const w = tabsSeen?.windows.get(id);
    if (!w) throw missing(id);
    return { id, type: "normal", state: "normal", incognito: w.incognito, focused: false };
  };
  const ownOrOther = (id, own, other) => (id >= OTHER_ID ? other(id) : own(find(id), id));
  const getWindow = (id) => (id === MAIN_ID ? pageWindow(pageOrThrow()) : ownOrOther(id, winInfo, otherWindow));
  const getTab = (id) => (id === MAIN_ID ? pageTab(pageOrThrow()) : ownOrOther(id, tabInfo, otherTab));
  const ownIds = () => [...(page.state() ? [MAIN_ID] : []), ...[...extra].filter(([, w]) => alive(w)).map(([id]) => id)];
  const others = (kind) => [...(tabsSeen?.[kind].keys() ?? [])].filter((id) => id !== MAIN_ID);
  const tabIds = () => [...ownIds(), ...others("tabs")];
  const windowIds = () => [...ownIds(), ...others("windows")];
  const bringBack = () => {
    activatedAt = now();
    return act({ action: "activate" });
  };
  // Two switches between two lists look like none. The page says when it is in front, so the next one is a new one.
  const testInFront = () => {
    backAt = now();
    const w = tabsSeen?.windows.get(MAIN_ID);
    if (w) w.active = MAIN_ID;
  };
  const act = (body) => (testTab === null ? Promise.resolve(false) : browser.act({ ...body, keep: testTab }));

  function focusWindow(w) {
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  }
  // macOS only (the agent answers pulled: false elsewhere): the browser comes back to the front.
  const pullBrowser = () => void agent.request("POST", "/guard/pull", {});

  const windows = {
    WINDOW_ID_NONE: NONE,
    ...ev.windows,
    get: async (id) => getWindow(id),
    getAll: async (opts) => windowIds().map((id) => ({ ...getWindow(id), ...(opts?.populate && { tabs: tabIds().map(getTab).filter((t) => t.windowId === id) }) })),
    async update(id, { focused } = {}) {
      if (id === MAIN_ID) {
        pageOrThrow();
        if (focused) pullBrowser();
      } else if (focused && id < OTHER_ID) focusWindow(find(id));
      return getWindow(id);
    },
    // The app's own windows and the browser's other windows, never the one with the test.
    async remove(id) {
      if (id >= OTHER_ID) {
        await act({ action: "close_window", target: id - OTHER_ID });
        return;
      }
      const w = extra.get(id);
      if (alive(w)) w.destroy();
      extra.delete(id);
    },
  };

  const waiting = new Map();
  let messageSeq = 0;

  const tabs = {
    ...ev.tabs,
    get: async (id) => getTab(id),
    query: async () => tabIds().map(getTab),
    // Without an extension nobody tells the zoom. It shrinks both sides of the page alike, a panel only one of them, so
    // the less shrunk side gives it. Not from devicePixelRatio: the browser's and this app's display scale can differ,
    // and then an ordinary page would look half covered.
    async getZoom(id) {
      if (id !== MAIN_ID) return find(id).webContents.getZoomFactor();
      const p = pageOrThrow();
      const zoom = p.innerWidth && p.innerHeight ? Math.min(p.width / p.innerWidth, p.height / p.innerHeight) : NaN;
      return Number.isFinite(zoom) && zoom > 0 ? zoom : null;
    },
    async create({ url }) {
      if (!url.startsWith(ownUrl)) throw new Error("only the app's own pages open in a new window");
      const id = nextId++;
      extra.set(id, openOwnPage(url));
      extra.get(id).on("closed", () => extra.delete(id));
      return tabInfo(extra.get(id), id);
    },
    async update(id, { url, active } = {}) {
      if (id === MAIN_ID) {
        // Only a test tab that really left its site is sent back: loading the test again would lose unsaved answers.
        // Chrome reports one navigation twice, and the second request must not load it again.
        if (url && awayUrl && (sentBack.url !== awayUrl || now() - sentBack.at > GOTO_AGAIN_MS)) {
          sentBack = { url: awayUrl, at: now() };
          await act({ action: "goto", url });
        }
        if (active && testWindow !== null) await bringBack();
        return page.state() ? getTab(id) : { id, windowId: MAIN_ID };
      }
      if (active && id < OTHER_ID) focusWindow(find(id));
      return getTab(id);
    },
    async remove(id) {
      if (id < OTHER_ID) return windows.remove(id);
      await act({ action: "close_tab", target: id - OTHER_ID });
      return undefined;
    },
    sendMessage(id, msg) {
      const reqId = ++messageSeq;
      return new Promise((resolve, reject) => {
        if (id !== MAIN_ID || !page.send({ id: reqId, msg })) return reject(missing(id));
        const timer = setTimeout(() => {
          waiting.delete(reqId);
          reject(new Error("the page did not answer"));
        }, MESSAGE_TIMEOUT_MS);
        waiting.set(reqId, (value) => {
          clearTimeout(timer);
          waiting.delete(reqId);
          resolve(value);
        });
        return undefined;
      });
    },
  };

  /** The page's answer to sendMessage. */
  const onPageReply = (reply) => waiting.get(reply?.id)?.(reply.answered === true ? reply.value : undefined);

  // ---------- page -> engine ----------
  const fire = (msg, sender) => new Promise((resolve) => ev.message.fire(msg, sender, resolve));
  /** From the test page. page-link.mjs checked who it is; `url` is the address it reports, on that site. */
  const onPageMessage = (msg, { url, origin }) => fire(msg, { id: "skillbrew-proctor", url, origin, frameId: 0, tab: pageTab(pageOrThrow()) });
  /** From the calibration page, which is framed by the test page. */
  const onCalibrationMessage = (msg) =>
    UI_TYPES.includes(msg?.type)
      ? fire(msg, { id: "skillbrew-proctor", url: `${ownUrl}calibrate.html`, frameId: 1, tab: pageTab(pageOrThrow()) })
      : Promise.resolve({ ok: false, error: "forbidden" });
  /** From the app's own windows (status, timeline). */
  function onRuntimeMessage(event, msg) {
    const frame = event.senderFrame;
    const hit = [...extra].find(([, w]) => alive(w) && w.webContents === event.sender);
    if (!frame || frame !== event.sender.mainFrame || !frame.url.startsWith(ownUrl) || !hit || !msg || typeof msg !== "object") return Promise.resolve({ ok: false, error: "forbidden" });
    return fire(msg, { id: "skillbrew-proctor", url: frame.url, frameId: 0, tab: tabInfo(hit[1], hit[0]) });
  }

  // ---------- displays ----------
  async function displays() {
    const primary = screen.getPrimaryDisplay().id;
    // Electron reports mirrored screens as one display; the system checks know about mirroring.
    const mirrored = (await agent.mirroring().catch(() => null)) === true;
    return screen.getAllDisplays().map((d) => ({
      id: String(d.id),
      name: d.label || "",
      bounds: { left: d.bounds.x, top: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
      isPrimary: d.id === primary,
      isInternal: d.internal === true,
      mirroringSourceId: mirrored ? String(primary) : "",
    }));
  }

  // ---------- idle ----------
  let idleSeconds = 60;
  let idleState = "active";
  const idleTimer = setInterval(() => {
    const s = powerMonitor.getSystemIdleState(idleSeconds);
    if (s === "unknown" || s === idleState) return;
    idleState = s;
    ev.idle.fire(s);
  }, IDLE_POLL_MS);
  idleTimer.unref?.();

  const alarms = new Map();
  let blocker = null;
  const downloads = new Map();

  const chrome = {
    runtime: {
      id: "skillbrew-proctor",
      getURL: (p) => ownUrl + String(p).replace(/^\/+/, ""),
      getManifest: () => ({ version }),
      onMessage: ev.message,
      onMessageExternal: new HostEvent(), // pages always use the bridge
      onConnect: ev.connect,
      setUninstallURL: async (url) => {
        chrome.sbHost.uninstallUrl = url;
      },
    },
    tabs,
    windows,
    webNavigation: ev.nav,
    idle: {
      onStateChanged: ev.idle,
      setDetectionInterval(s) {
        idleSeconds = s;
      },
    },
    storage: {
      local: {
        async get(key) {
          const v = (await store.get(key)) ?? undefined;
          return v === undefined ? {} : { [key]: v };
        },
        async set(entries) {
          const changes = {};
          for (const [k, newValue] of Object.entries(entries)) {
            changes[k] = { newValue };
            await store.set(k, newValue);
          }
          ev.storage.fire(changes, "local");
          if (changes.sb_recording) page.send({ storage: { sb_recording: changes.sb_recording } });
        },
        async remove(keys) {
          for (const k of [keys].flat()) await store.remove(k);
        },
      },
      onChanged: ev.storage,
    },
    alarms: {
      onAlarm: ev.alarm,
      create(name, { periodInMinutes }) {
        clearInterval(alarms.get(name));
        alarms.set(name, setInterval(() => ev.alarm.fire({ name }), periodInMinutes * 60000));
      },
      clear(name) {
        clearInterval(alarms.get(name));
        alarms.delete(name);
      },
    },
    system: { display: { getInfo: displays, onDisplayChanged: ev.display } },
    // The app loads no browser extensions, so there are none to audit and no site access to revoke.
    management: {
      ...ev.extensions,
      getAll: async () => [],
      uninstallSelf: async () => onUninstallSelf(chrome.sbHost.uninstallUrl),
    },
    permissions: { contains: async () => true, onRemoved: ev.permissions },
    extension: { isAllowedIncognitoAccess: async () => true },
    downloads: { ...ev.downloads, search: async ({ id }) => (downloads.has(id) ? [downloads.get(id)] : []) },
    power: {
      requestKeepAwake() {
        blocker ??= powerSaveBlocker.start("prevent-display-sleep");
      },
      releaseKeepAwake() {
        if (blocker !== null) powerSaveBlocker.stop(blocker);
        blocker = null;
      },
    },
    sbHost: {
      uninstallUrl: null,
      info: () => ({ user_agent: page.state()?.userAgent ?? "", platform, arch }),
      siteOf, // (url) -> the SkillBrew site it belongs to ({id, ingestUrl, ...}), or null
      currentSite, // the site of the connected page
      calibrationUrl: page.calibrationUrl,
      setMarker: (m) => {
        marker = m;
      },
      agentRequest: agent.request,
      agentRestart: agent.restart,
      agentStop: agent.stop,
      pullToFront() {
        if (!page.state()) return false;
        pullBrowser();
        return true;
      },
    },
  };

  // ---------- what the page reports -> chrome events ----------
  function onPageState(p) {
    const prev = shown;
    shown = p;
    lastUrl = p.url;
    if (!prev) ev.tabs.onCreated.fire(pageTab(p)); // a new page, or the test page again: the engine adopts it
    if (prev?.url !== p.url) {
      ev.nav.onBeforeNavigate.fire({ tabId: MAIN_ID, frameId: 0, url: p.url });
      ev.nav.onCommitted.fire({ tabId: MAIN_ID, frameId: 0, url: p.url, transitionType: "link", transitionQualifiers: [] });
      ev.tabs.onUpdated.fire(MAIN_ID, { status: "complete", url: p.url }, pageTab(p));
    }
    // Seen at once, so that one action (a new tab also ends fullscreen) stays one strike.
    if (prev && (prev.focused !== p.focused || prev.fullscreen !== p.fullscreen || prev.visible !== p.visible)) browser.refresh();
    if (prev && !prev.visible && p.visible) testInFront();
    if (prev?.focused !== p.focused) ev.windows.onFocusChanged.fire(p.focused ? MAIN_ID : NONE);
    if (prev && !prev.fullscreen && p.fullscreen) {
      fullscreenAt = now();
      clearTimeout(settleTimer);
      // The size was left out until now: a split screen entered directly is found here.
      settleTimer = setTimeout(() => page.state()?.fullscreen && ev.windows.onBoundsChanged.fire(pageWindow(page.state())), FULLSCREEN_SETTLE_MS + 50);
      settleTimer.unref?.();
    }
    if (prev && ["fullscreen", "width", "height"].some((k) => prev[k] !== p[k])) ev.windows.onBoundsChanged.fire(pageWindow(p));
  }
  /** The browser's windows and tabs (browser-watch.mjs). The first list is only remembered: nothing changed yet. */
  function onTabs(list, startedAt = now()) {
    const marked = list.flatMap((w) => w.tabs.map((t) => ({ ...t, windowId: w.id }))).filter((t) => t.test);
    const all = list.flatMap((w) => w.tabs.map((t) => ({ ...t, windowId: w.id })));
    // The marker is in the title only while the test page is loaded; its tab keeps its id on any page.
    const test = marked.find((t) => t.id === testTab) ?? marked[0] ?? all.find((t) => t.id === testTab);
    // Without the test tab nothing may be closed. The last list is kept: what was opened meanwhile is still new later.
    if (!test) return;
    const oldTest = testTab;
    [testTab, testWindow] = [test.id, test.windowId];
    const tabId = (id) => (id === testTab ? MAIN_ID : id + OTHER_ID);
    const windowId = (id) => (id === testWindow ? MAIN_ID : id + OTHER_ID);
    const before = tabsSeen;
    // The test page in another tab: the tab it was in before is not a new one.
    if (before && oldTest !== test.id && all.some((t) => t.id === oldTest)) before.tabs.set(oldTest + OTHER_ID, { windowId: MAIN_ID, url: "" });
    const stale = startedAt <= backAt;
    tabsSeen = {
      windows: new Map(list.map((w) => [windowId(w.id), { incognito: w.incognito, active: tabId(w.active) }])),
      tabs: new Map(all.map((t) => [tabId(t.id), { windowId: windowId(t.windowId), url: t.url }])),
    };
    if (stale) tabsSeen.windows.get(MAIN_ID).active = MAIN_ID;
    const site = originOf(page.state()?.url ?? shown?.url ?? lastUrl);
    const away = site !== null && originOf(test.url) !== site ? test.url : null;
    const left = away !== null && awayUrl === null; // a redirect on the other site is still the same link
    awayUrl = away;
    if (!away) sentBack = { url: null, at: -Infinity }; // it came back: the same link again is a new one
    // The engine asks once, and not at all without a test tab. A "Leave site?" prompt can stop that: try again.
    if (away && !left && isLocked() && lastUrl && now() - sentBack.at > GOTO_AGAIN_MS) {
      sentBack = { url: away, at: now() };
      act({ action: "goto", url: lastUrl });
    }
    if (!before) return;

    const fresh = (kind) => [...tabsSeen[kind].keys()].filter((id) => id !== MAIN_ID && !before[kind].has(id));
    // Still (or again) on another tab, and nothing changed that the engine would react to: back, without a strike.
    const inFront = tabsSeen.windows.get(MAIN_ID).active;
    if (isLocked() && inFront !== MAIN_ID && inFront === before.windows.get(MAIN_ID)?.active && now() - activatedAt > ACTIVATE_AGAIN_MS) bringBack();
    for (const id of fresh("windows")) ev.windows.onCreated.fire(otherWindow(id));
    for (const id of fresh("tabs")) ev.tabs.onCreated.fire(otherTab(id));
    for (const [id, w] of tabsSeen.windows) {
      const old = before.windows.get(id);
      if (old && old.active !== w.active) ev.tabs.onActivated.fire({ tabId: w.active, windowId: id });
    }
    for (const [id, t] of tabsSeen.tabs) {
      const old = before.tabs.get(id);
      if (id !== MAIN_ID && old && old.url !== t.url) ev.tabs.onUpdated.fire(id, { status: "complete", url: t.url }, otherTab(id));
    }
    for (const [id, t] of before.tabs) {
      if (id !== MAIN_ID && !tabsSeen.tabs.has(id)) ev.tabs.onRemoved.fire(id, { windowId: t.windowId, isWindowClosing: !tabsSeen.windows.has(t.windowId) });
    }
    for (const id of before.windows.keys()) if (id !== MAIN_ID && !tabsSeen.windows.has(id)) ev.windows.onRemoved.fire(id);
    if (left) {
      ev.nav.onBeforeNavigate.fire({ tabId: MAIN_ID, frameId: 0, url: away });
      ev.nav.onCommitted.fire({ tabId: MAIN_ID, frameId: 0, url: away, transitionType: "link", transitionQualifiers: [] });
    }
  }
  async function onPageGone() {
    if (!shown) return;
    shown = null;
    // Its tab may only have gone to another site. Seen first, that is undone and counted; once the engine hears that the
    // tab is gone it no longer has a test tab to send back.
    await browser.refresh();
    if (!shown) ev.tabs.onRemoved.fire(MAIN_ID, { windowId: MAIN_ID, isWindowClosing: false });
  }
  for (const e of ["display-added", "display-removed", "display-metrics-changed"]) screen.on(e, () => ev.display.fire());

  return {
    chrome,
    onRuntimeMessage,
    onPageMessage,
    onCalibrationMessage,
    onPageReply,
    onPageState,
    onPageGone,
    onTabs,
    marker: () => marker,
    dispose() {
      clearInterval(idleTimer);
      for (const t of alarms.values()) clearInterval(t);
      chrome.power.releaseKeepAwake();
    },
  };
}
