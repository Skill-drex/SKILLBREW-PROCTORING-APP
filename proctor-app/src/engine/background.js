// SkillBrew Proctor engine: session recording, lockdown and calibration. Runs in the desktop app's main process on
// top of src/main/chrome-host.mjs, which implements the `chrome` API this file was written against (it started as the
// Chrome extension's worker). State, event log and outboxes live in the app's data folder (lib/idb.js).
import "./lib/build-config.js";
import "./lib/origins.js";
import { classifyUrl, DEFAULT_AI_HOSTS } from "./classify.js";
import { createEventBuilder, hostOf, isNewTabUrl, isFlagged, baseName, redactUrl, redactTitle } from "./lib/events.js";
import { pushCapped } from "./lib/ringbuffer.js";
import { DEFAULT_INGEST_URL } from "./lib/sender.js";
import { createFlushers } from "./lib/flushers.js";
import { archiveSession, listTargets, hasPending, applySent } from "./lib/outbox.js";
import { FOCUS_DEBOUNCE_MS, initialFocus, focusChanged, focusDebounceElapsed } from "./lib/focus.js";
import { diffWindowStates } from "./lib/windows.js";
import { idbGetMany, idbSetMany } from "./lib/idb.js";
import { createLockdown } from "./lib/lockdown.js";
import { auditExtensions } from "./lib/extaudit.js";
import "./lib/bridge.js";
import { buildCalibration } from "./lib/calibresult.js";
import { createAgent } from "./lib/agent.js";
import { createTeardown, drainOutbox } from "./lib/teardown.js";
import { apiBaseOf, apiUrl, isUnderBase } from "./lib/api.js";

const { validatePayload, calibrationStatus } = globalThis.SBBridge;
const O = globalThis.SBOrigins;

const RING_CAP = 5000;
const MAX_OUTBOXES = 10;
const HEARTBEAT_MS = 5000;
const SUSPENSION_GAP_MS = 12000;
const PERSIST_DELAY_MS = 1000;
const SEQ_RESTART_GAP = 1000;
const BOUNDS_THROTTLE_MS = 2000;
const ALARM = "sb-tick";
const OWN_ID = chrome.runtime.id;

const freshState = () => ({
  // ingest_url: the server this run belongs to (skillbrew.ai and skillbrew.io can both have an "enr-1")
  session: { active: false, session_id: null, started_at: null, ingest_url: null },
  // The sitting's client key, for all events of this run: the last ones are sent after the unlock, or after a restart.
  client_key: null,
  instance_id: null,
  seq: 0,
  sentSeq: 0,
  dropped: 0,
  counters: { tabSwitches: 0, focusLeftCount: 0, focusLeftSeconds: 0, flaggedSites: 0, displays: 0, otherExtensions: 0 },
  flaggedHosts: [],
  focus: initialFocus(),
  lastBeatAt: null,
  extCache: {},
  ingest: { failures: 0, lastError: null, lastOkAt: null, duplicates: 0, notAccepted: 0, rejected: 0, anomaly: null },
});

let state = freshState();
let events = [];
let outboxes = [];
let generation = 0;
let settings = { ingestUrl: DEFAULT_INGEST_URL, aiHosts: DEFAULT_AI_HOSTS };
const tabCache = new Map();
const winCache = new Map();
let persistTimer = null;
let beatTimer = null;
let focusTimer = null;
// Recorded after SESSION_STOP, while no session is active (they belong to the sitting that just ended).
const POST_SESSION_TYPES = new Set(["SESSION_STOP", "agent_uninstall_requested"]);

// ---------- persistence ----------
// Writes the whole state (event ring included) to IndexedDB. Calls that arrive while a write is in flight share ONE
// follow-up write instead of queueing one each: a burst of lockdown events (each awaits persistNow so it survives a
// worker kill) costs at most two writes, and every caller still resolves only after a write that includes its event.
let writing = null;
let rewrite = null;
function persistNow() {
  clearTimeout(persistTimer);
  persistTimer = null;
  if (!writing) {
    writing = idbSetMany({ state, events, outboxes }).finally(() => {
      writing = null;
    });
    return writing;
  }
  rewrite ||= writing
    .catch(() => {})
    .then(() => {
      rewrite = null;
      return persistNow();
    });
  return rewrite;
}
function persistSoon() {
  if (!persistTimer) persistTimer = setTimeout(() => persistNow().catch((err) => console.warn("[sb] persist failed", err)), PERSIST_DELAY_MS);
}

// Tiny key content scripts listen to; the event log never touches chrome.storage.
const setRecordingFlag = () => chrome.storage.local.set({ sb_recording: { on: state.session.active, session_id: state.session.session_id } });

// Only SkillBrew's own HTTPS hosts (and localhost in a dev build, lib/origins.js): a URL set in Options cannot point
// the extension at a proxy that rewrites or drops strikes.
async function loadSettings() {
  const { sb_settings: s } = await chrome.storage.local.get("sb_settings").catch(() => ({}));
  settings = {
    ingestUrl: O.isAllowedIngestUrl(s?.ingestUrl) ? s.ingestUrl : DEFAULT_INGEST_URL,
    aiHosts: Array.isArray(s?.aiHosts) && s.aiHosts.length ? s.aiHosts : DEFAULT_AI_HOSTS,
  };
}

const currentTarget = () => ({
  session_id: state.session.session_id,
  instance_id: state.instance_id,
  ingest_url: state.session.ingest_url,
  client_key: state.client_key,
  events,
  sentSeq: state.sentSeq,
});
const siteIngestUrl = () => chrome.sbHost.currentSite()?.ingestUrl ?? settings.ingestUrl;

const flusher = createFlushers({
  getTargets: () => listTargets(outboxes, currentTarget()),
  getGeneration: () => generation,
  onSent: (key, seq) => {
    const res = applySent({ state, outboxes, generation }, key, seq);
    outboxes = res.outboxes;
    return res.applied !== null;
  },
  onDrop: (key, event, res) => {
    state.ingest.rejected += 1;
    console.warn("[sb] ingest rejected single event, dropping", res.status, key.session_id, event.seq, event.type);
  },
  // Only the running sitting's own server, answering for that sitting, decides about the lockdown: the reply to an
  // earlier sitting's leftover events ("ended") must not unlock this one.
  onResponse: (body, key, url) => {
    const ls = lockdown.state;
    return body?.lockdown && key.session_id === ls.session_id && isUnderBase(url, ls.base) ? lockdown.applyDecision(body.lockdown) : undefined;
  },
  onAnomaly: (info) => {
    state.ingest.duplicates += info.duplicates;
    if (info.accepted !== null) state.ingest.notAccepted += Math.max(0, info.sent - info.accepted);
    state.ingest.anomaly = { ...info, at: Date.now() };
  },
  // Each run's events go to the server it was started for, whatever site the app shows now.
  urlOf: (t) => t.ingest_url ?? settings.ingestUrl,
  currentUrl: () => state.session.ingest_url ?? settings.ingestUrl,
  // A run's key goes only with that run's events, which go only to that run's server.
  headersOf: (t) => (t.client_key ? { "X-SB-Client-Key": t.client_key } : {}),
  fetchFn: (...a) => fetch(...a),
});

async function flush(opts) {
  const res = await flusher.flush(opts);
  const st = flusher.status;
  state.ingest.failures = st.failures;
  state.ingest.lastError = st.lastError;
  if (res.sent) state.ingest.lastOkAt = Date.now();
  persistSoon();
  return res;
}

// ---------- lockdown ----------
const lockdown = createLockdown({
  chrome,
  auditExtensions,
  // Persisted right away so a worker killed within the 1 s persist delay does not lose violation events.
  // Does not wait for `ready`: lockdown.init() runs inside init() and can record (test tab gone after a restart).
  record: async (type, payload) => {
    const event = await recordEvent(type, payload);
    await persistNow();
    return event;
  },
  fetchFn: (...a) => fetch(...a),
  load: async () => (await idbGetMany(["lockdown"]).catch(() => ({}))).lockdown,
  save: (ls) => idbSetMany({ lockdown: ls }),
  // The API base (origin + path prefix) of the ingest URL; lib/api.js tells the lab and the backend flavour apart.
  getBaseUrl: async (origin) => apiBaseOf(chrome.sbHost.siteOf(origin)?.ingestUrl),
  beginRecording: async (sessionId) => {
    const ingestUrl = apiUrl(lockdown.state.base, "ingest");
    const same = () => state.session.session_id === sessionId && state.session.ingest_url === ingestUrl;
    if (state.session.active && !same()) await stopSession();
    const resumed = state.session.active && same();
    await startSession(sessionId, ingestUrl, lockdown.state.client_key);
    if (resumed) {
      state.client_key = lockdown.state.client_key;
      await persistNow();
    }
    // A fresh session replays the stored calibration (keyed, the key is already set). One that was already recording
    // before the lockdown sent it unkeyed, so re-record it once now: the server prefers the keyed copy.
    if (resumed) {
      const calib = await getCalibration(ingestUrl).catch(() => null);
      if (calib?.session_id === sessionId) await recordCalibration(calib);
    }
  },
  onUnlocked: async (reason, prev) => {
    await stopSession();
    // Not awaited: the page's lockdown_end reply must not wait for the drain and the agent.
    scheduleTeardown(reason, prev);
  },
});

// ---------- desktop app (lib/agent.js) and the post-sitting teardown (lib/teardown.js) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const agent = createAgent({ host: chrome.sbHost });
const B = globalThis.SBBuild ?? {};

async function drainAll() {
  return drainOutbox({ hasPending: () => hasPending(outboxes, currentTarget()), flush: () => flush({ ignoreBackoff: true }), sleep });
}

const teardown = createTeardown({
  chrome,
  dev: O.DEV,
  devSelfUninstall: B.DEV_SELF_UNINSTALL === true,
  uninstallUrl: (marker) => chrome.sbHost.siteOf(marker.base)?.uninstallUrl ?? B.UNINSTALL_URL,
  isLockdownActive: () => lockdown.isActive(),
  loadMarker: async () => (await idbGetMany(["teardown"]).catch(() => ({}))).teardown ?? null,
  saveMarker: async (m) => {
    await idbSetMany({ teardown: m });
  },
  drain: () => drainAll(),
  agent,
  record: async (type, payload) => {
    await recordEvent(type, payload);
    await persistNow();
  },
  log: (...a) => console.warn("[sb] teardown:", ...a),
});
function scheduleTeardown(reason, prev) {
  return ready.then(() => teardown.run(reason, prev)).catch((err) => console.warn("[sb] teardown failed", err));
}

// What a SkillBrew page's setup gate sees: no platform, file path or download details.
const pageAgentStatus = async () => {
  const s = await agent.status();
  return { ok: true, installed: s.installed, running: s.running, version: s.version };
};

// ---------- recording ----------
// Classified on the full URL, recorded without query string and fragment (they can carry tokens).
function describeUrl(url) {
  return { url: redactUrl(url || ""), host: hostOf(url), ...classifyUrl(url, settings.aiHosts) };
}

function tabPayload(tab) {
  const info = {
    tab_id: tab.id,
    window_id: tab.windowId,
    title: redactTitle(tab.title || ""),
    incognito: !!tab.incognito,
    ...describeUrl(tab.url || tab.pendingUrl || ""),
  };
  if (tab.id != null) tabCache.set(tab.id, info);
  return info;
}

async function record(type, payload = {}, opts) {
  await ready;
  return recordEvent(type, payload, opts);
}

async function recordEvent(type, payload = {}, { t_wall } = {}) {
  if (!state.session.active && !POST_SESSION_TYPES.has(type)) return null;
  if (!state.session.session_id) return null;
  const builder = createEventBuilder({ startSeq: state.seq });
  const event = builder.build(type, payload);
  if (t_wall) event.t_wall = t_wall;
  state.seq = builder.seq;
  const pushed = pushCapped(events, [event], RING_CAP);
  events = pushed.buffer;
  state.dropped += pushed.dropped;
  if (event.payload.flagged && event.payload.host && !state.flaggedHosts.includes(event.payload.host)) {
    state.flaggedHosts.push(event.payload.host);
    state.counters.flaggedSites = state.flaggedHosts.length;
  }
  persistSoon();
  if (isFlagged(event)) flush().catch(() => {});
  return event;
}

// Wrap a chrome event listener: wait for init, ignore when no session, swallow errors.
function on(chromeEvent, handler) {
  if (!chromeEvent?.addListener) return;
  chromeEvent.addListener((...args) => {
    ready
      .then(() => state.session.active && handler(...args))
      .catch((err) => console.warn("[sb] handler error", err));
  });
}

// Lockdown listeners: registered at top level (MV3), act only while lockdown is active.
function onLockdown(chromeEvent, handler) {
  if (!chromeEvent?.addListener) return;
  chromeEvent.addListener((...args) => {
    ready
      .then(() => lockdown.isActive() && handler(...args))
      .catch((err) => console.warn("[sb] lockdown handler error", err));
  });
}
onLockdown(chrome.windows.onBoundsChanged, (w) => lockdown.onBoundsChanged(w));
onLockdown(chrome.windows.onCreated, (w) => lockdown.onWindowCreated(w));
onLockdown(chrome.tabs.onCreated, (tab) => lockdown.onTabCreated(tab));
onLockdown(chrome.tabs.onRemoved, (tabId) => lockdown.onTabRemoved(tabId));
onLockdown(chrome.tabs.onReplaced, (added, removed) => lockdown.onTabReplaced(added, removed));
onLockdown(chrome.webNavigation.onBeforeNavigate, (d) => lockdown.onBeforeNavigate(d));
onLockdown(chrome.webNavigation.onCommitted, (d) => lockdown.onNavCommitted(d));
onLockdown(chrome.windows.onFocusChanged, (windowId) => lockdown.onFocusChanged(windowId));
onLockdown(chrome.system?.display?.onDisplayChanged, () => lockdown.onDisplayChanged());
onLockdown(chrome.tabs.onActivated, (info) => lockdown.onTabActivated(info));
onLockdown(chrome.permissions?.onRemoved, (perms) => lockdown.onPermissionsRemoved(perms));
onLockdown(chrome.management?.onInstalled, () => lockdown.onExtensionChanged());
onLockdown(chrome.management?.onEnabled, () => lockdown.onExtensionChanged());

// ---------- tabs ----------
on(chrome.tabs.onCreated, (tab) =>
  record("TAB_CREATED", {
    ...tabPayload(tab),
    opener_tab_id: tab.openerTabId ?? null,
    is_new_tab_page: isNewTabUrl(tab.pendingUrl || tab.url),
  }),
);
on(chrome.tabs.onUpdated, (tabId, changeInfo, tab) => {
  if (changeInfo.url === undefined && changeInfo.title === undefined && changeInfo.status !== "complete" && changeInfo.status !== "loading") return;
  return record("TAB_UPDATED", { ...tabPayload(tab), changed: Object.keys(changeInfo), status: changeInfo.status ?? tab.status });
});
on(chrome.tabs.onActivated, async ({ tabId, windowId }) => {
  state.counters.tabSwitches += 1;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return record("TAB_ACTIVATED", tab ? tabPayload(tab) : { tab_id: tabId, window_id: windowId });
});
on(chrome.tabs.onRemoved, (tabId, info) => {
  const cached = tabCache.get(tabId) || { tab_id: tabId };
  tabCache.delete(tabId);
  return record("TAB_REMOVED", { ...cached, window_id: info.windowId, window_closing: !!info.isWindowClosing });
});
on(chrome.tabs.onMoved, (tabId, info) =>
  record("TAB_MOVED", { ...(tabCache.get(tabId) || { tab_id: tabId }), window_id: info.windowId, from_index: info.fromIndex, to_index: info.toIndex }),
);
on(chrome.tabs.onReplaced, async (addedTabId, removedTabId) => {
  const tab = await chrome.tabs.get(addedTabId).catch(() => null);
  tabCache.delete(removedTabId);
  return record("TAB_REPLACED", { ...(tab ? tabPayload(tab) : { tab_id: addedTabId }), added_tab_id: addedTabId, removed_tab_id: removedTabId });
});

// ---------- windows ----------
const winPayload = (w) => ({
  window_id: w.id,
  type: w.type,
  state: w.state,
  incognito: !!w.incognito,
  focused: !!w.focused,
  bounds: { left: w.left, top: w.top, width: w.width, height: w.height },
});

on(chrome.windows.onCreated, (w) => {
  winCache.set(w.id, { state: w.state, bounds: winPayload(w).bounds, lastBoundsAt: 0 });
  return record("WINDOW_CREATED", winPayload(w));
});
on(chrome.windows.onRemoved, (windowId) => {
  winCache.delete(windowId);
  return record("WINDOW_REMOVED", { window_id: windowId });
});
on(chrome.windows.onBoundsChanged, async (w) => {
  const prev = winCache.get(w.id) || { state: null, bounds: null, lastBoundsAt: 0 };
  const payload = winPayload(w);
  const now = Date.now();
  if (prev.state !== w.state) {
    winCache.set(w.id, { ...prev, state: w.state, bounds: payload.bounds });
    await record("WINDOW_STATE", { ...payload, previous_state: prev.state });
    return;
  }
  if (now - prev.lastBoundsAt < BOUNDS_THROTTLE_MS) return;
  winCache.set(w.id, { ...prev, bounds: payload.bounds, lastBoundsAt: now });
  await record("WINDOW_BOUNDS", payload);
});
function applyFocusAction(action) {
  if (!action) return;
  if (action.countLeft) state.counters.focusLeftCount += 1;
  if (action.durationMs) state.counters.focusLeftSeconds += Math.round(action.durationMs / 1000);
  return record(action.record.type, action.record.payload, { t_wall: action.t_wall });
}
function settleFocus() {
  const res = focusDebounceElapsed(state.focus, Date.now());
  state.focus = res.focus;
  return applyFocusAction(res.action);
}
on(chrome.windows.onFocusChanged, async (windowId) => {
  const res = focusChanged(state.focus, { none: windowId === chrome.windows.WINDOW_ID_NONE, windowId, now: Date.now() });
  state.focus = res.focus;
  const action = res.action;
  if (!action) return;
  if (action.arm) {
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => ready.then(() => state.session.active && settleFocus()).catch(() => {}), FOCUS_DEBOUNCE_MS);
    return;
  }
  if (action.cancel) clearTimeout(focusTimer);
  await applyFocusAction(action);
});

async function checkWindowStates() {
  const wins = await chrome.windows.getAll().catch(() => []);
  const { changes, unseen } = diffWindowStates(winCache, wins);
  unseen.forEach((w) => winCache.set(w.id, { state: w.state, bounds: winPayload(w).bounds, lastBoundsAt: 0 }));
  for (const { window: w, previous_state } of changes) {
    winCache.set(w.id, { ...winCache.get(w.id), state: w.state, bounds: winPayload(w).bounds });
    await record("WINDOW_STATE", { ...winPayload(w), previous_state });
  }
}

// ---------- navigation ----------
on(chrome.webNavigation.onCommitted, async (d) => {
  if (d.frameId !== 0) return;
  const tab = await chrome.tabs.get(d.tabId).catch(() => null);
  const base = tab ? tabPayload(tab) : { tab_id: d.tabId };
  const payload = {
    ...base,
    ...describeUrl(d.url),
    frame_id: d.frameId,
    transition_type: d.transitionType,
    transition_qualifiers: d.transitionQualifiers || [],
  };
  await record("NAV_COMMITTED", payload);
  if (isNewTabUrl(d.url)) await record("NEW_TAB_PAGE", { tab_id: d.tabId, window_id: base.window_id, url: redactUrl(d.url), incognito: base.incognito ?? false });
});

// ---------- idle ----------
on(chrome.idle.onStateChanged, (s) => record("IDLE_STATE", { state: s }));

// ---------- displays ----------
async function displaySnapshot() {
  if (!chrome.system?.display) return null;
  const list = await chrome.system.display.getInfo();
  const displays = list.map((d) => ({
    id: d.id,
    name: d.name,
    bounds: d.bounds,
    is_primary: d.isPrimary,
    is_internal: d.isInternal,
    mirroring_source_id: d.mirroringSourceId || "",
  }));
  state.counters.displays = displays.length;
  return { count: displays.length, mirroring: displays.some((d) => d.mirroring_source_id), displays };
}
on(chrome.system?.display?.onDisplayChanged, async () => {
  const snap = await displaySnapshot();
  if (snap) await record("DISPLAY_CHANGED", snap);
});

// ---------- other extensions ----------
function extInfo(e) {
  return {
    id: e.id,
    name: e.name,
    version: e.version,
    type: e.type,
    enabled: e.enabled,
    install_type: e.installType,
    development: e.installType === "development",
    permissions: e.permissions || [],
    host_permissions: e.hostPermissions || [],
  };
}
function updateExtCache(info) {
  state.extCache[info.id] = { name: info.name, enabled: info.enabled, development: info.development };
  state.counters.otherExtensions = Object.values(state.extCache).filter((e) => e.enabled).length;
}
async function extensionSnapshot() {
  const all = (await chrome.management.getAll()).filter((e) => e.id !== OWN_ID).map(extInfo);
  state.extCache = {};
  all.forEach(updateExtCache);
  return { count: all.length, extensions: all };
}
const extEvent = (type) => (e) => {
  if (e.id === OWN_ID) return;
  const info = extInfo(e);
  updateExtCache(info);
  return record(type, info);
};
on(chrome.management?.onInstalled, extEvent("EXTENSION_INSTALLED"));
on(chrome.management?.onEnabled, extEvent("EXTENSION_ENABLED"));
on(chrome.management?.onDisabled, extEvent("EXTENSION_DISABLED"));
on(chrome.management?.onUninstalled, (id) => {
  if (id === OWN_ID) return;
  const known = state.extCache[id] || {};
  delete state.extCache[id];
  state.counters.otherExtensions = Object.values(state.extCache).filter((e) => e.enabled).length;
  return record("EXTENSION_UNINSTALLED", { id, name: known.name || null, development: !!known.development });
});

// ---------- downloads ----------
on(chrome.downloads.onCreated, (item) => {
  const source = item.finalUrl || item.url || "";
  return record("DOWNLOAD_CREATED", { download_id: item.id, filename: baseName(item.filename), host: hostOf(source), mime: item.mime || "", incognito: !!item.incognito, ...classifyUrl(source, settings.aiHosts) });
});
// DownloadItem.filename is usually empty at onCreated; the name arrives later through onChanged.
on(chrome.downloads.onChanged, async (delta) => {
  const name = delta.filename?.current;
  if (!name) return;
  const [item] = await chrome.downloads.search({ id: delta.id }).catch(() => []);
  const source = item?.finalUrl || item?.url || "";
  return record("DOWNLOAD_NAMED", { download_id: delta.id, filename: baseName(name), host: hostOf(source), mime: item?.mime || "", incognito: !!item?.incognito, ...classifyUrl(source, settings.aiHosts) });
});

// ---------- page signals (content script) ----------
const PAGE_EVENT = {
  visibility: "PAGE_VISIBILITY",
  clipboard: "PAGE_CLIPBOARD",
  print: "PAGE_PRINT",
  fullscreen: "PAGE_FULLSCREEN",
};
// Every field is type-checked and bounded: the content script runs next to the page, and a message that does not
// fit its kind is refused rather than recorded half-way.
const PAGE_SIGNAL_FIELDS = {
  visibility: { visibility: (v) => ["visible", "hidden", "prerender"].includes(v) },
  clipboard: { action: (v) => ["copy", "cut", "paste"].includes(v), length: (v) => Number.isInteger(v) && v >= 0 && v <= 1e8 },
  print: {},
  fullscreen: { fullscreen: (v) => typeof v === "boolean" },
};
function pageSignalData(kind, raw) {
  const fields = typeof kind === "string" && Object.hasOwn(PAGE_SIGNAL_FIELDS, kind) ? PAGE_SIGNAL_FIELDS[kind] : null;
  if (!fields || (raw !== undefined && (raw === null || typeof raw !== "object" || Array.isArray(raw)))) return null;
  const data = {};
  for (const [k, valid] of Object.entries(fields)) {
    if (!raw || !(k in raw)) continue;
    if (!valid(raw[k])) return null;
    data[k] = raw[k];
  }
  return data;
}
async function handlePageSignal(msg, sender) {
  await ready;
  const data = pageSignalData(msg.kind, msg.data);
  if (!state.session.active || !data || !sender.tab) return { ok: false };
  await record(PAGE_EVENT[msg.kind], { ...tabPayload(sender.tab), ...data });
  return { ok: true };
}

// ---------- session control ----------
function uuid() {
  return crypto.randomUUID();
}

async function startSession(sessionId, ingestUrl = siteIngestUrl(), clientKey = null) {
  await ready;
  if (state.session.active) return state.session;
  // Bump first: any flush started before this point must not touch the new run's watermark.
  generation += 1;
  clearTimeout(focusTimer);
  const archived = archiveSession(outboxes, currentTarget(), MAX_OUTBOXES);
  outboxes = archived.outboxes;
  state = freshState();
  state.dropped = archived.dropped;
  events = [];
  state.client_key = clientKey;
  state.instance_id = uuid();
  state.session = { active: true, session_id: sessionId || uuid(), started_at: Date.now(), ingest_url: ingestUrl };
  tabCache.clear();
  winCache.clear();
  await persistNow();
  await setRecordingFlag();
  chrome.idle.setDetectionInterval(15);
  await record("SESSION_START", {
    session_id: state.session.session_id,
    instance_id: state.instance_id,
    extension_version: chrome.runtime.getManifest().version,
    client: "desktop-app",
    ...chrome.sbHost.info(),
  });
  // A rejecting snapshot call must not leave a half-started session without timers or heartbeats.
  const tabs = await chrome.tabs.query({}).catch(() => []);
  tabs.forEach(tabPayload);
  await record("TABS_SNAPSHOT", { count: tabs.length, tabs: tabs.map(tabPayload) });
  const wins = await chrome.windows.getAll().catch(() => []);
  wins.forEach((w) => winCache.set(w.id, { state: w.state, bounds: winPayload(w).bounds, lastBoundsAt: 0 }));
  await record("WINDOWS_SNAPSHOT", { count: wins.length, windows: wins.map(winPayload) });
  const disp = await displaySnapshot().catch(() => null);
  if (disp) await record("DISPLAYS_SNAPSHOT", disp);
  const ext = await extensionSnapshot().catch(() => null);
  if (ext) await record("EXTENSIONS_SNAPSHOT", ext);
  const calib = await getCalibration(ingestUrl).catch(() => null);
  if (calib?.session_id === state.session.session_id) await recordCalibration(calib);
  startTimers();
  await tick();
  return state.session;
}

async function stopSession() {
  await ready;
  if (!state.session.active) return state.session;
  clearTimeout(focusTimer);
  if (state.focus.leftAt) {
    const durationMs = Date.now() - state.focus.leftAt;
    state.counters.focusLeftSeconds += Math.round(durationMs / 1000);
    await record("FOCUS_RETURNED", { duration_ms: durationMs, session_ended: true });
  }
  await record("SESSION_STOP", { session_id: state.session.session_id, counters: state.counters });
  state.focus = initialFocus();
  state.session.active = false;
  await setRecordingFlag();
  await flush({ ignoreBackoff: true });
  await persistNow();
  return state.session;
}

// ---------- heartbeat / keep-alive ----------
function startTimers() {
  if (!beatTimer) beatTimer = setInterval(() => tick().catch(() => {}), HEARTBEAT_MS);
  chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
}
function stopTimers() {
  clearInterval(beatTimer);
  beatTimer = null;
  chrome.alarms.clear(ALARM);
}

async function tick() {
  await ready;
  const now = Date.now();
  if (lockdown.isActive()) lockdown.heartbeat().catch((err) => console.warn("[sb] lockdown heartbeat failed", err));
  if (state.session.active) {
    const gap = state.lastBeatAt ? now - state.lastBeatAt : 0;
    state.lastBeatAt = now;
    await settleFocus();
    await checkWindowStates().catch(() => {});
    await record("HEARTBEAT", {
      gap_ms: gap,
      possible_suspension: gap > SUSPENSION_GAP_MS,
      focus_left: !!state.focus.leftAt,
      buffered: events.length,
      unsent: events.filter((e) => e.seq > state.sentSeq).length,
      outboxes: outboxes.length,
      dropped: state.dropped,
    });
  }
  await flush();
  if (!state.session.active && !hasPending(outboxes, currentTarget())) stopTimers();
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM) tick().catch(() => {});
});

// Open ports (popup, content scripts) keep the worker alive: each message resets its idle timer.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "sb-keepalive") return;
  port.onMessage.addListener(() => {});
  ready.then(() => state.session.active && startTimers());
});

// ---------- messaging ----------
const publicState = () => ({
  recording: state.session.active,
  session_id: state.session.session_id,
  started_at: state.session.started_at,
  version: chrome.runtime.getManifest().version,
});

// ---------- sender policies ----------
// Every message type names who may send it; anything else is refused ("forbidden"). The worker does not rely on
// content.js having filtered the origin: these checks use what Chrome reports about the sender.
const OWN_URL = chrome.runtime.getURL("");
const isOwnUrl = (url) => typeof url === "string" && url.startsWith(OWN_URL);
const senderOrigin = (s) => {
  if (typeof s?.origin === "string") return s.origin;
  try {
    return new URL(s?.url).origin;
  } catch {
    return null;
  }
};
const SENDER = {
  // popup / timeline / options / calibrate.html (also when calibrate.html is framed by the test page)
  ownPage: (s) => s?.id === OWN_ID && isOwnUrl(s.url),
  // this extension's content script in some tab (the recorder's page signals, the lockdown state request)
  contentScript: (s) => !!s?.tab && !isOwnUrl(s.url),
  // the top frame of a page on a trusted SkillBrew origin (localhost too in a dev build)
  allowedOriginPage: (s) => !!s?.tab && s.frameId === 0 && O.isAllowedOrigin(senderOrigin(s)),
  // any frame of the tab the active lockdown is bound to (the guard reports from iframes too)
  testTab: (s) => lockdown.isActive() && s?.tab?.id != null && s.tab.id === lockdown.state.test_tab_id,
  // the top frame of that tab, on the origin the lockdown was verified for
  testTabTop: (s) => SENDER.testTab(s) && s.frameId === 0 && senderOrigin(s) === lockdown.state.allowed_origin,
};
const FORBIDDEN = { ok: false, error: "forbidden" };
const allowed = (policy, sender) => (typeof policy === "function" ? policy(sender) : SENDER[policy]?.(sender) === true);
// Runs msg[typeKey] through a {type -> {sender, handler}} table: deny by default, unknown types are an error.
async function dispatch(table, type, msg, sender) {
  const entry = typeof type === "string" && Object.hasOwn(table, type) ? table[type] : null;
  if (!entry) return null;
  if (!allowed(entry.sender, sender ?? {})) return FORBIDDEN;
  return entry.handler(msg, sender);
}

// ---------- calibration (calibrate.html) ----------
// The latest result only; it is tied to one session id and expires (lib/bridge.js CALIBRATION_TTL_MS).
// It also belongs to one server: the same session id on the other site is another candidate's or another test's.
async function getCalibration(ingestUrl) {
  const stored = (await idbGetMany(["calibration"])).calibration;
  return stored?.result && ingestUrl && stored.ingest_url === ingestUrl ? stored.result : null;
}
const senderIngestUrl = (sender) => chrome.sbHost.siteOf(senderOrigin(sender))?.ingestUrl;

async function openCalibration(sessionId, sender, embed = false) {
  const url = new URL(embed ? chrome.sbHost.calibrationUrl() : chrome.runtime.getURL("calibrate.html"));
  url.searchParams.set("session", sessionId);
  if (sender.tab?.id != null) url.searchParams.set("return", String(sender.tab.id));
  // Embedded: the test page frames calibrate.html (web_accessible_resources), so the candidate stays on one page and
  // the calibration still runs in the extension's origin, out of reach of the page's scripts.
  if (embed) {
    url.searchParams.set("embed", "1");
    return { ok: true, url: url.toString() };
  }
  const tab = await chrome.tabs.create({ url: url.toString(), active: true, windowId: sender.tab?.windowId });
  return { ok: true, tab_id: tab.id };
}

// The calibration result plus, when a second person was on camera during calibration, a flagged event.
async function recordCalibration(calib) {
  await record("CALIBRATION_RESULT", calib);
  if (calib.second_person) {
    await record("calibration_second_person", { ...calib.second_person, flagged: true, severity: "high" });
  }
  // Timing numbers of the copy-typing warm-up (never text); the verdict's behaviour analysis compares answers with it.
  if (calib.typing_warmup) await record("typing_warmup", { ...calib.typing_warmup, flagged: false });
}

// The page's result is not trusted (lib/calibresult.js): environment and displays are measured again here, the rest
// is shape-checked and marked client-measured, and pass / fail is recomputed.
async function saveCalibration(result, sender) {
  const clean = buildCalibration(result, await environmentCheck());
  // The calibration runs in a frame of the test page, or in a window that page opened: its site is the test window's.
  const ingestUrl = siteIngestUrl();
  await idbSetMany({ calibration: { ingest_url: ingestUrl, result: clean } });
  if (state.session.active && state.session.session_id === clean.session_id && state.session.ingest_url === ingestUrl) await recordCalibration(clean);
  const returnTab = Number(result.return_tab_id);
  // Only a SkillBrew page is told the result and brought forward (the id comes from the calibration page's address).
  const t = Number.isInteger(returnTab) ? await chrome.tabs.get(returnTab).catch(() => null) : null;
  if (t && O.isAllowedUrl(t.url || t.pendingUrl)) {
    const status = calibrationStatus(clean, clean.session_id);
    await chrome.tabs.sendMessage(returnTab, { type: "sb:bridge-event", event: "calibration_done", data: { session_id: clean.session_id, ...status } }).catch(() => {});
    await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
    await chrome.tabs.update(returnTab, { active: true }).catch(() => {});
  }
  // An embedded calibration (a sub-frame of the test page) must not close its tab: that tab is the test.
  if (sender.tab?.id != null && !sender.frameId) chrome.tabs.remove(sender.tab.id).catch(() => {});
  return { ok: true, passed: clean.passed, checks: clean.checks };
}

// false when the candidate has not turned on "Allow in Incognito": the extension then cannot see incognito windows.
async function incognitoAccess() {
  try {
    return await chrome.extension.isAllowedIncognitoAccess();
  } catch {
    return null;
  }
}

// Environment facts the calibration page cannot read itself (it has no management/windows view of others).
async function environmentCheck() {
  const all = await chrome.management.getAll().catch(() => []);
  const flagged = auditExtensions(all, { ownId: OWN_ID });
  const wins = await chrome.windows.getAll({ populate: true }).catch(() => []);
  const display = await displaySnapshot().catch(() => null);
  return {
    ok: true,
    extensions_flagged: flagged,
    windows: wins.length,
    incognito_windows: wins.filter((w) => w.incognito).length,
    // Without "Allow in Incognito" Chrome hides incognito windows from the extension entirely, so the count above
    // would read 0 even with incognito windows open.
    incognito_access: await incognitoAccess(),
    tabs: wins.reduce((n, w) => n + (w.tabs?.length || 0), 0),
    display,
  };
}

// ---------- page bridge (content.js relays page messages, lib/bridge.js validates the payloads) ----------
// The whole sb:bridge message needs an allowed-origin top frame; these entries can narrow that further.
const BRIDGE = {
  hello: {
    sender: "allowedOriginPage",
    handler: async (p, sender) => ({
      ok: true,
      installed: true,
      version: chrome.runtime.getManifest().version,
      client: "desktop-app",
      calibration: calibrationStatus(await getCalibration(senderIngestUrl(sender)), p.session_id),
      incognito_access: await incognitoAccess(),
      lockdown: { active: lockdown.isActive() },
      recording: state.session.active,
    }),
  },
  open_calibration: { sender: "allowedOriginPage", handler: (p, sender) => openCalibration(p.session_id, sender, p.embed === true) },
  calibration_status: { sender: "allowedOriginPage", handler: async (p, sender) => ({ ok: true, calibration: calibrationStatus(await getCalibration(senderIngestUrl(sender)), p.session_id) }) },
  lockdown_start: { sender: "allowedOriginPage", handler: (p, sender) => lockdown.start({ token: p.token, sender }) },
  lockdown_end: { sender: "testTabTop", handler: (p) => lockdown.end({ token: p.token }) },
  // The setup gate: is the desktop app running, and open the install page for it.
  agent_status: { sender: "allowedOriginPage", handler: () => pageAgentStatus() },
  // The system checks ship inside the app: "install" restarts them if they stopped.
  install_agent: { sender: "allowedOriginPage", handler: () => agent.restart() },
  // The page's calls to the system checks. They go through the app, which alone holds the secret of its agent.
  agent_request: { sender: "allowedOriginPage", handler: (p, sender) => agent.request(p.route, p.body, { origin: senderOrigin(sender), locked: lockdown.isActive(), testTab: SENDER.testTabTop(sender) }) },
  source_keys: { sender: "testTabTop", handler: (p) => lockdown.sourceKeys(p.session_id) },
  // During a lockdown only the test page may add violations to the session; otherwise any SkillBrew page.
  page_violation: {
    sender: (s) => (lockdown.isActive() ? SENDER.testTabTop(s) : SENDER.allowedOriginPage(s)),
    handler: async (p, sender) => {
      if (!state.session.active) return { ok: false, error: "no active session" };
      await record("PAGE_VIOLATION", { ...p, page_url: redactUrl(sender.tab?.url || sender.url || "") });
      return { ok: true };
    },
  },
};

async function handleBridge(msg, sender) {
  await ready;
  if (typeof msg.bridgeType !== "string" || !Object.hasOwn(BRIDGE, msg.bridgeType)) return { ok: false, error: "unknown bridge type" };
  const v = validatePayload(msg.bridgeType, msg.payload);
  if (!v.ok) return { ok: false, error: v.error };
  return dispatch(BRIDGE, msg.bridgeType, v.value, sender);
}

// ---------- runtime messages (this extension's pages and content scripts) ----------
const MESSAGES = {
  getEvents: {
    sender: "ownPage",
    handler: async (msg) => {
      await ready;
      const same = !!msg.instance_id && msg.instance_id === state.instance_id;
      const since = same ? Number(msg.since) || 0 : 0;
      return {
        ok: true,
        reset: !same,
        instance_id: state.instance_id,
        session: state.session,
        counters: state.counters,
        dropped: state.dropped,
        events: events.filter((e) => e.seq > since),
      };
    },
  },
  "sb:get-state": {
    sender: "ownPage",
    handler: async () => {
      await ready;
      return { ok: true, state: { ...state, client_key: undefined }, outboxes: outboxes.length };
    },
  },
  "sb:get-recording": {
    sender: (s) => SENDER.ownPage(s) || SENDER.contentScript(s),
    handler: async () => {
      await ready;
      return { ok: true, on: state.session.active };
    },
  },
  "sb:page-signal": { sender: "contentScript", handler: (msg, sender) => handlePageSignal(msg, sender) },
  "sb:lockdown-signal": {
    sender: "testTab",
    handler: async (msg, sender) => {
      await ready;
      return lockdown.onPageSignal(msg.kind, msg.data, sender);
    },
  },
  "sb:start": {
    sender: "ownPage",
    handler: async (msg) => {
      await startSession(O.isSessionId(msg.session_id) ? msg.session_id : undefined);
      return { ok: true, ...publicState() };
    },
  },
  "sb:stop": {
    sender: "ownPage",
    handler: async () => {
      if (lockdown.isActive()) return { ok: false, error: "locked: end the test on the test page" };
      await stopSession();
      return { ok: true, ...publicState() };
    },
  },
  // Every frame asks after a (re)load; only the test tab gets the state, the rest hear "inactive".
  "sb:lockdown-get": {
    sender: "contentScript",
    handler: async (msg, sender) => {
      await ready;
      return sender.tab?.id === lockdown.state.test_tab_id ? { ok: true, ...(await lockdown.pageState()) } : { ok: true, active: false };
    },
  },
  "sb:flush": {
    sender: "ownPage",
    handler: async () => {
      await ready;
      return { ok: true, ...(await flush({ ignoreBackoff: true })) };
    },
  },
  "sb:bridge": { sender: "allowedOriginPage", handler: (msg, sender) => handleBridge(msg, sender) },
  "sb:calibration-env": { sender: "ownPage", handler: () => environmentCheck() },
  // agent.html and the popup: full status (platform, the installer for it, the tracked download)
  "sb:agent-status": {
    sender: "ownPage",
    handler: async () => ({ ok: true, ...(await agent.status()) }),
  },
  "sb:calibration-result": { sender: "ownPage", handler: (msg, sender) => saveCalibration(msg.result && typeof msg.result === "object" ? msg.result : {}, sender) },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  dispatch(MESSAGES, msg?.type, msg, sender)
    .then((reply) => sendResponse(reply ?? { ok: false, error: "unknown message" }))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

// ---------- web page -> extension (externally_connectable) ----------
// Chrome only delivers these from the manifest's externally_connectable origins; the policies check again.
const EXTERNAL = {
  ping: { sender: "allowedOriginPage", handler: async () => ({ ok: true, ...publicState() }) },
  start: {
    sender: "allowedOriginPage",
    handler: async (msg, sender) => {
      const wasActive = state.session.active;
      await startSession(O.isSessionId(msg.session_id) ? msg.session_id : undefined);
      // A page can stop only a recording it started itself (not one started from the popup or by a lockdown).
      if (!wasActive) {
        state.session.controller = senderOrigin(sender);
        persistSoon();
      }
      return { ok: true, ...publicState() };
    },
  },
  stop: {
    sender: "allowedOriginPage",
    handler: async (msg, sender) => {
      if (lockdown.isActive()) return { ok: false, error: "locked: end the test on the test page" };
      if (state.session.active && state.session.controller !== senderOrigin(sender)) return FORBIDDEN;
      await stopSession();
      return { ok: true, ...publicState() };
    },
  },
  lockdown_start: { sender: "allowedOriginPage", handler: (msg, sender) => lockdown.start({ token: msg.token, sender }) },
  lockdown_end: { sender: "testTabTop", handler: (msg) => lockdown.end({ token: msg.token }) },
  // Any SkillBrew page may ask whether a lockdown runs; only the test page sees its state (session, policy, strikes).
  lockdown_state: { sender: "allowedOriginPage", handler: async (msg, sender) => (SENDER.testTabTop(sender) ? { ok: true, ...lockdown.publicState() } : { ok: true, active: lockdown.isActive() }) },
  lockdown_report: { sender: "testTabTop", handler: (msg, sender) => lockdown.onPageReport(msg, sender) },
  agent_status: { sender: "allowedOriginPage", handler: () => pageAgentStatus() },
  install_agent: { sender: "allowedOriginPage", handler: () => agent.restart() },
};

chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  ready
    .then(() => dispatch(EXTERNAL, msg?.type, msg, sender))
    .then((reply) => sendResponse(reply ?? { ok: false, error: "unknown message" }))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.sb_settings) loadSettings();
});

// ---------- what a previous start stored ----------
// Files can be damaged. Only values of the expected kind are taken over: one bad value must not keep the app from
// starting, because it would then fail at every start.
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const sameKind = (v, like) => (isObject(like) ? isObject(v) : Array.isArray(like) ? Array.isArray(v) : typeof v === typeof like);
const restoreEvents = (list) => (Array.isArray(list) ? list.filter((e) => isObject(e) && Number.isFinite(e.seq) && typeof e.type === "string" && isObject(e.payload)) : []);
function restoreState(stored) {
  const fresh = freshState();
  if (!isObject(stored) || !isObject(stored.session)) return fresh;
  const out = { ...fresh };
  for (const [k, like] of Object.entries(fresh)) {
    const v = stored[k];
    if (v === undefined) continue;
    if (like === null) out[k] = typeof v === "string" || Number.isFinite(v) ? v : null;
    else if (sameKind(v, like)) out[k] = isObject(like) ? { ...like, ...v } : v;
  }
  const s = out.session;
  const usable = O.isSessionId(s.session_id) && typeof out.instance_id === "string" && (s.ingest_url === null || O.isAllowedIngestUrl(s.ingest_url));
  return s.active === true && !usable ? fresh : { ...out, session: { ...s, active: s.active === true } };
}

// ---------- init (every worker start) ----------
async function init() {
  // A broken IndexedDB (private mode, corrupt profile) must not leave the worker dead: record in memory instead.
  const stored = await idbGetMany(["state", "events", "outboxes"]).catch((err) => {
    console.warn("[sb] could not read stored state", err);
    return {};
  });
  await loadSettings();
  chrome.storage.local.remove(["sb_state", "sb_events"]).catch(() => {});
  state = restoreState(stored.state);
  // Events recorded and sent within the persist delay before a worker was killed are not in IndexedDB. Skip ahead so
  // new events cannot reuse those seq numbers (the server would drop them as duplicates).
  if (state.session.active) state.seq += SEQ_RESTART_GAP;
  events = restoreEvents(stored.events);
  outboxes = (Array.isArray(stored.outboxes) ? stored.outboxes : [])
    .filter((o) => isObject(o) && typeof o.session_id === "string" && typeof o.instance_id === "string" && Number.isFinite(o.sentSeq))
    .map((o) => ({ ...o, events: restoreEvents(o.events) }));
  await lockdown.init();
  const { sb_recording: flag } = await chrome.storage.local.get("sb_recording").catch(() => ({}));
  if (!!flag?.on !== state.session.active || flag?.session_id !== state.session.session_id) await setRecordingFlag();
  if (state.session.active) {
    chrome.idle.setDetectionInterval(15);
    startTimers();
    const tabs = await chrome.tabs.query({}).catch(() => []);
    tabs.forEach(tabPayload);
  } else if (hasPending(outboxes, currentTarget())) {
    startTimers();
  }
}
export const ready = init();
// What the app shell needs to know (quit handling, crash recovery).
export const shell = {
  isLocked: () => lockdown.isActive(),
  lockedUrl: () => (lockdown.isActive() ? lockdown.state.test_url : null),
  lockedOrigin: () => (lockdown.isActive() ? lockdown.state.allowed_origin : null),
  lockedSession: () => (lockdown.isActive() ? { sessionId: lockdown.state.session_id, ingestUrl: chrome.sbHost.siteOf(lockdown.state.allowed_origin)?.ingestUrl } : { sessionId: null, ingestUrl: null }),
  hasPending: () => hasPending(outboxes, currentTarget()),
  // The candidate confirmed leaving a running test: recorded and sent like a closed test tab.
  async leaveTest() {
    await ready;
    if (!lockdown.isActive()) return;
    await lockdown.onTabRemoved(lockdown.state.test_tab_id);
    await lockdown.heartbeat();
    await flush({ ignoreBackoff: true });
    await persistNow();
  },
};
// A teardown the worker was killed in the middle of (between the drain and uninstallSelf) is finished now.
ready.then(() => teardown.resume()).catch((err) => console.warn("[sb] teardown resume failed", err));
