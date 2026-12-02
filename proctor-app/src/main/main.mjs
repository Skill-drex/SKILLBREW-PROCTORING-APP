// SkillBrew Proctor: the test runs in the candidate's own browser; this app proctors it from the background. The test page
// is connected over page-link.mjs. The lockdown, event log, calibration (src/engine/) and system checks (proctor-agent)
// are built in. See README.md for how the parts fit together.
import { app, BrowserWindow, Menu, dialog, ipcMain, net, powerMonitor, powerSaveBlocker, protocol, screen, shell as desktop } from "electron";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentProcess } from "./agent-process.mjs";
import { createBrowserWatch } from "./browser-watch.mjs";
import { createChromeHost } from "./chrome-host.mjs";
import { LINK_SCHEME, UI_SCHEME, UI_URL, agentSiteHeaders, forbiddenSwitch, linkIn, parseLink, resolveConfig, siteHeaders, siteOf as findSite } from "./config.mjs";
import { MAX_MS, MIN_MS, QUIET_MS, createFinisher, createUploadWatch } from "./finish.mjs";
import { launcherPath, registerAppImage } from "./linux-link.mjs";
import { createPageLink } from "./page-link.mjs";
import { installId, remove, removalDecision, removalPlan } from "./self-remove.mjs";
import { createUiHandler } from "./ui-protocol.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PRODUCT = "SkillBrew Proctor";
const GUARD_SYNC_MS = 5000;
const RECONNECT_MS = 6000; // after a restart mid-test the page in the browser gets this long to reconnect
const packaged = app.isPackaged;
const config = resolveConfig({ packaged, built: JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8")), env: process.env });
const siteOf = (url) => findSite(config, url);
const DEFAULT_SITE = config.sites[0];
// Automated test of a source checkout: no visible window, no system checks started.
const SMOKE = !packaged && process.env.SB_SMOKE === "1";

app.setName(PRODUCT);
app.setPath("userData", !packaged && process.env.SB_USER_DATA ? process.env.SB_USER_DATA : path.join(app.getPath("appData"), PRODUCT));
globalThis.SBDataDir = path.join(app.getPath("userData"), "engine");
const build = { DEV: config.dev, INGEST_URL: DEFAULT_SITE.ingestUrl, UNINSTALL_URL: DEFAULT_SITE.uninstallUrl, DEV_SELF_UNINSTALL: SMOKE && process.env.SB_SMOKE_FINISH === "1" };
globalThis.SBBuild = Object.freeze(build);

function log(...args) {
  const line = `${new Date().toISOString()} ${args.join(" ")}\n`;
  if (!packaged) process.stderr.write(line);
  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
    appendFileSync(path.join(app.getPath("userData"), "app.log"), line, { mode: 0o600 });
  } catch {
    /* logging must never stop the app */
  }
}

const badSwitch = packaged ? forbiddenSwitch((s) => app.commandLine.hasSwitch(s)) : null;
if (badSwitch) {
  log("refusing to start with", badSwitch);
  app.exit(1);
}
protocol.registerSchemesAsPrivileged([{ scheme: UI_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
const appImage = packaged && process.platform === "linux" ? process.env.APPIMAGE : null;
const linkEnv = { env: process.env, home: app.getPath("home") };
if (appImage) registerAppImage({ appImage, ...linkEnv, scheme: LINK_SCHEME, name: PRODUCT, mkdirSync, writeFileSync, spawn, log });
else if (packaged) app.setAsDefaultProtocolClient(LINK_SCHEME);

let win = null;
let host = null;
let link = null; // the connection to the test page in the browser
let store = null;
let pageConnected = false;
let watch = null; // the browser's tabs (macOS)
let engine = null; // src/engine/background.js: {ready, shell}
let pendingLink = linkIn(process.argv);
let leaving = false;
let removal = null; // {url, install, attempts}: the sitting is over, the app removes itself when it ends (also saved)
let finisher = null;
const uploads = createUploadWatch({ connected: () => !!link?.state() });
let finished = false; // the last steps before the process ends have begun
let shuttingDown = false; // the computer is shutting down: never in its way
let lastSite = DEFAULT_SITE; // the site of the page connected last
const currentSite = () => siteOf(link?.state()?.url) ?? lastSite;
const isLocked = () => engine?.shell.isLocked() === true;
const O = () => globalThis.SBOrigins;

// ---------- the system checks ----------
const agent = createAgentProcess({
  spawn,
  siteHeaders: agentSiteHeaders(config),
  fetchFn: globalThis.fetch, // Node's own: straight to this computer, never through the system's proxy
  ingestUrl: DEFAULT_SITE.ingestUrl, // until a page binds a sitting; that names the server of its own site
  log,
  onSession: (s) => void store.set("agent_session", s).catch((err) => log("agent session:", err.message)),
  command: () =>
    packaged
      ? { cmd: path.join(process.resourcesPath, "agent", process.platform === "win32" ? "SkillBrewProctorAgent.exe" : "SkillBrewProctorAgent"), args: [] }
      : { cmd: process.env.SB_PYTHON || (process.platform === "win32" ? "python" : "python3"), args: [path.join(ROOT, "..", "proctor-agent", "agent.py")] },
});

// ---------- windows ----------
const webPreferences = () => ({
  preload: path.join(ROOT, "dist", "preload.cjs"),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webviewTag: false,
  devTools: !packaged,
});

function openOwnPage(url) {
  const size = url.endsWith("/finishing.html") ? { width: 520, height: 300, resizable: false } : { width: 900, height: 700 };
  const w = new BrowserWindow({ ...size, show: !SMOKE, title: PRODUCT, webPreferences: webPreferences() });
  w.loadURL(url);
  return w;
}

// The app shows only its own pages.
app.on("web-contents-created", (_event, wc) => {
  wc.on("will-attach-webview", (e) => e.preventDefault());
  const guardNavigation = (e) => {
    if (!e.url.startsWith(UI_URL)) e.preventDefault();
  };
  wc.on("will-navigate", guardNavigation);
  wc.on("will-redirect", guardNavigation);
  wc.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(UI_URL) && !isLocked()) host.chrome.tabs.create({ url }).catch(() => {});
    return { action: "deny" };
  });
});

function createWindow() {
  win = new BrowserWindow({ width: 520, height: 320, resizable: false, show: !SMOKE, title: PRODUCT, autoHideMenuBar: true, webPreferences: webPreferences() });
  win.loadURL(`${UI_URL}ready.html`).catch((err) => log("window:", err.message));
  win.on("close", (e) => {
    if (leaving || shuttingDown) return;
    if (isLocked()) {
      e.preventDefault();
      confirmLeave();
    } else if (finisher?.active) {
      e.preventDefault(); // the last uploads are still running
      win.hide();
    }
  });
  win.on("closed", () => {
    win = null;
  });
}

// There is always a way out, also when the server cannot be reached. Leaving is recorded and the server puts the
// sitting on hold; opening the app again resumes it.
let asking = false;
async function confirmLeave() {
  if (asking || !win) return;
  asking = true;
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: "warning",
      buttons: ["Stay in the test", "Leave the test"],
      defaultId: 0,
      cancelId: 0,
      message: "Leave the running test?",
      detail: "Closing SkillBrew Proctor is recorded and your test is paused. Open it again from the test page to continue.",
    });
    if (response !== 1) return;
    await Promise.race([engine.shell.leaveTest(), new Promise((r) => setTimeout(r, 8000))]).catch((err) => log("leave:", err.message));
    leaving = true;
    app.quit();
  } finally {
    asking = false;
  }
}

// ---------- the end of the sitting ----------
const installFile = () => appImage || process.execPath;
const saveRemoval = (value) => (value ? host.chrome.storage.local.set({ removal: value }) : host.chrome.storage.local.remove("removal"));
const planRemoval = () =>
  removalPlan({ platform: process.platform, execPath: process.execPath, pid: process.pid, userData: app.getPath("userData"), appImage, launcher: appImage ? launcherPath(linkEnv) : null, productName: PRODUCT });

// The engine: the server confirmed the end and the events are sent. Saved before anything else, so a crash, a forced quit
// or a power cut from here on only delays the removal until the app is opened again.
async function finishSitting(url) {
  removal = { url, install: installId(installFile(), statSync), attempts: 0 };
  await saveRemoval(removal);
  log("sitting over: closing and removing the app after the last uploads");
  finisher.start();
  win?.hide();
  if (!SMOKE) host.chrome.tabs.create({ url: `${UI_URL}finishing.html` }).catch(() => {});
}

function createSittingFinisher() {
  const ms = (real) => (SMOKE ? real / 30 : real);
  return createFinisher({
    quietFor: uploads.quietFor,
    hasPending: () => engine.shell.hasPending(),
    isLocked,
    minMs: ms(MIN_MS),
    quietMs: ms(QUIET_MS),
    maxMs: ms(MAX_MS),
    onDone: ({ timedOut }) => {
      log(timedOut ? "closing: uploads did not finish in time" : "closing: everything is sent");
      leaving = true;
      app.quit();
    },
    onCancel: () => {
      log("a new test started: the app stays until its end");
      removal = null;
      saveRemoval(null).catch((err) => log("removal:", err.message));
    },
  });
}

async function removeApp() {
  const plan = planRemoval();
  if (!packaged || config.dev || plan.kind === "none") {
    log("not removed:", !packaged ? "source checkout" : config.dev ? "local build" : plan.reason);
    return false;
  }
  removal = { ...removal, attempts: (removal.attempts ?? 0) + 1 };
  await saveRemoval(removal);
  return remove(plan, { spawn, log });
}

// -> true when the app is ending to finish a removal that was interrupted.
async function resumeRemoval(saved) {
  const decision = removalDecision(saved, { install: installId(installFile(), statSync), locked: isLocked() });
  if (decision === "remove" && packaged && !config.dev && planRemoval().kind !== "none") {
    log("finishing an interrupted removal");
    removal = saved;
    leaving = true;
    app.quit();
    return true;
  }
  if (decision === "manual") {
    await dialog.showMessageBox({ type: "info", buttons: ["OK"], message: "Please remove SkillBrew Proctor", detail: "Your last test is complete, but the app could not remove itself. Uninstall it like any other app. You can also keep using it for another test." });
  }
  if (saved) await saveRemoval(null);
  return false;
}

// ---------- the test page ----------
// The link from the website only pairs its page with this app; the test stays where it is, in the browser.
async function openLink(url) {
  const target = parseLink(url, config);
  if (!target) return log("link ignored: not a SkillBrew link");
  if (!link.setPair({ secret: target.pair, origin: target.origin })) return log("link ignored: another test is running");
  lastSite = target.site;
  // Kept for a restart in the middle of a test: the page reconnects with the same secret.
  await store.set("pair", { secret: target.pair, origin: target.origin });
  win?.minimize();
  return undefined;
}
function onLink(url) {
  if (!url) return;
  if (engine && link) openLink(url).catch((err) => log("link:", err.message));
  else pendingLink = url;
}
app.on("open-url", (e, url) => {
  e.preventDefault();
  onLink(url);
});

async function onPageMessage(msg, page) {
  if (!engine) return { ok: false, error: "starting" };
  // A page may only go fullscreen after a click, so the app cannot do it. Starting without it would be an immediate strike.
  if (msg.type === "sb:bridge" && msg.bridgeType === "lockdown_start" && !isLocked() && !link.state()?.fullscreen) return { ok: false, error: "fullscreen_required" };
  const reply = await host.onPageMessage(msg, page);
  if (msg.type === "sb:bridge" && msg.bridgeType === "lockdown_start") syncGuard();
  return reply;
}

function createLink(serveUi) {
  return createPageLink({
    isAllowedOrigin: (origin) => O().isAllowedOrigin(origin) && !!siteOf(origin),
    isLocked,
    lockedOrigin: () => engine?.shell.lockedOrigin() ?? null,
    onMessage: onPageMessage,
    onUiMessage: async (msg) => (engine ? host.onCalibrationMessage(msg) : { ok: false, error: "starting" }),
    onReply: (reply) => host.onPageReply(reply),
    onState: (state) => {
      const isBack = !pageConnected;
      pageConnected = true;
      uploads.note(state);
      host.onPageState(state);
      if (isBack) syncGuard();
    },
    onGone: () => {
      pageConnected = false;
      syncGuard();
      return host.onPageGone();
    },
    serveUi: (name, { origin }) => serveUi({ url: UI_URL + name }, origin),
    log,
  });
}

// At once when the test starts or its page comes back, not at the next interval: until then nothing pulls the candidate
// back to the browser. One after the other: two at once could leave it in the older state.
let guardSync = Promise.resolve();
function syncGuard() {
  guardSync = guardSync
    .then(() => engine && !finished && !leaving && agent.syncGuard(isLocked(), { origin: link.state() && engine.shell.lockedOrigin(), marker: host.marker() }))
    .catch((err) => log("guard:", err.message));
  return guardSync;
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

async function pageBack() {
  for (const end = Date.now() + RECONNECT_MS; !link.state() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
}

function setUpMenu() {
  const open = (page) => () => !isLocked() && host.chrome.tabs.create({ url: UI_URL + page }).catch(() => {});
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ label: PRODUCT, submenu: [{ role: "about" }, { type: "separator" }, { role: "hide" }, { role: "quit" }] }] : [{ label: "File", submenu: [{ role: "quit" }] }]),
      { label: "Help", submenu: [{ label: "Status", click: open("popup.html") }, { label: "Session timeline", click: open("timeline.html") }] },
    ]),
  );
}

// ---------- start ----------
function createStore() {
  let data = null;
  const load = async () => {
    const { idbGetMany } = await import("../engine/lib/idb.js");
    if (!data) {
      const { settings } = await idbGetMany(["settings"]);
      data = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
    }
    return data;
  };
  const save = async () => (await import("../engine/lib/idb.js")).idbSetMany({ settings: data });
  return {
    get: async (k) => (await load())[k],
    set: async (k, v) => {
      (await load())[k] = v;
      await save();
    },
    remove: async (k) => {
      delete (await load())[k];
      await save();
    },
  };
}

async function start() {
  await app.whenReady();
  await import("../engine/lib/origins.js");
  for (const site of config.sites) {
    for (const key of ["appUrl", "apiUrl", "ingestUrl"]) {
      if (!O().isAllowedIngestUrl(site[key]) || siteOf(site[key]) !== site) throw new Error(`${site.id}: ${key} is not an address of this site`);
    }
  }
  // The engine's own requests use the system's proxy and certificates, without the page's cookies. A redirect is an
  // error: a login page that answers 200 would otherwise count as "events saved", and the sitting's key would follow
  // the redirect to another host.
  // A named dev build may add headers for its own site only (an access token of an internal environment).
  globalThis.fetch = (url, init) => {
    const extra = siteHeaders(config, String(url?.url ?? url));
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    return net.fetch(url, { ...init, headers, credentials: "omit", redirect: "error" });
  };
  store = createStore();
  const serveUi = createUiHandler({ engineDir: path.join(ROOT, "src", "engine"), build });
  link = createLink(serveUi);
  watch = createBrowserWatch({
    request: agent.request,
    // While a test runs also when its page is gone: its tab may have gone to another site.
    target: () => ({ origin: engine?.shell.lockedOrigin() ?? originOf(link.state()?.url), marker: host?.marker() }),
    isLocked,
    onTabs: (windows, startedAt) => host.onTabs(windows, startedAt),
    onProblem: (error) => log("browser tabs:", error.slice(0, 120) || "ok"),
  });
  host = createChromeHost({
    browser: { act: watch.act, refresh: watch.refresh },
    isLocked,
    screen, powerMonitor, powerSaveBlocker,
    platform: process.platform,
    arch: process.arch,
    ownUrl: UI_URL,
    version: app.getVersion(),
    store,
    agent,
    siteOf,
    currentSite,
    openOwnPage,
    page: { state: link.state, send: link.send, calibrationUrl: () => new URL("calibrate.html", link.calibrationBase()).toString() },
    onUninstallSelf: finishSitting,
  });
  globalThis.chrome = host.chrome;
  ipcMain.handle("sb:message", (event, msg) => host.onRuntimeMessage(event, msg));
  protocol.handle(UI_SCHEME, (request) => serveUi(request));
  setUpMenu();
  finisher = createSittingFinisher();
  powerMonitor.on("shutdown", () => {
    shuttingDown = true;
  });
  if (!SMOKE) agent.start().catch((err) => log("agent:", err.message));
  createWindow();
  const saved = await store.get("pair");
  if (saved && link.setPair(saved)) lastSite = siteOf(saved.origin) ?? DEFAULT_SITE;
  // Another program on this port would get the page's requests. It cannot answer for the app, so the page stays at its gate.
  await link.listen(config.pagePort).catch((err) => {
    throw new Error(err.code === "EADDRINUSE" ? "Another program is using the connection SkillBrew Proctor needs. Close other copies of SkillBrew Proctor, or restart your computer, and try again." : err.message);
  });
  // Before the engine looks for its test page: one that reconnects at once was never closed.
  if (saved) await pageBack();
  engine = await import("../engine/background.js");
  await engine.ready;
  if (await resumeRemoval(await store.get("removal"))) return;
  if (isLocked() && (await agent.resume(await store.get("agent_session"), engine.shell.lockedSession()))) log("system checks joined the running test again");
  if (pendingLink) await openLink(pendingLink);
  pendingLink = null;
  if (!SMOKE) setInterval(syncGuard, GUARD_SYNC_MS);
  watch.start();
}

app.on("before-quit", (e) => {
  if (leaving || shuttingDown) return;
  if (isLocked()) {
    e.preventDefault();
    confirmLeave();
  } else if (finisher?.active) {
    e.preventDefault();
    win?.hide();
  }
});
app.on("window-all-closed", () => app.quit());
app.on("will-quit", (e) => {
  if (finished) return;
  e.preventDefault();
  finished = true;
  (async () => {
    watch?.stop();
    await agent.stop();
    link?.close();
    host?.dispose();
    // Not while the computer shuts down: it would be cut off half-way. It is saved, the next start does it.
    if (removal && !shuttingDown && (await removeApp()) && removal.url) await desktop.openExternal(removal.url);
  })()
    .catch((err) => log("quit:", err.message))
    // exit, not quit: when there was nothing to wait for, this runs while Electron is still handling the first quit, and a
    // second one is ignored. The process would stay, and the removal waits for it to end. All windows are closed by now.
    .finally(() => setImmediate(() => app.exit(0)));
});

if (!badSwitch) {
  if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();
  else {
    app.on("second-instance", (_e, argv) => {
      onLink(linkIn(argv));
    });
    start().catch((err) => {
      log("could not start:", err.stack ?? String(err));
      if (!SMOKE) dialog.showErrorBox(PRODUCT, `SkillBrew Proctor could not start.\n\n${err.message}`);
      app.exit(1);
    });
  }
}
