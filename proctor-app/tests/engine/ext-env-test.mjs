// Test environment for the extension entry scripts (background.js, content.js, frame-guard.js, calibrate.js):
// a fake `chrome`, a fake IndexedDB, fake timers and a minimal fake DOM, installed on globalThis. Not a test file
// itself (the name does not match tests/*.test.mjs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const settle = async (n = 30) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

export function makeEvent() {
  const listeners = [];
  return { listeners, addListener: (fn) => listeners.push(fn), fire: (...a) => listeners.map((fn) => fn(...a)) };
}

// ---- fake timers (setImmediate stays real so tests can still settle) ----
export function installTimers() {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  const timers = new Map();
  let id = 1000;
  globalThis.setTimeout = (fn, ms = 0) => (timers.set(++id, { fn, ms, repeat: false }), id);
  globalThis.setInterval = (fn, ms = 0) => (timers.set(++id, { fn, ms, repeat: true }), id);
  globalThis.clearTimeout = globalThis.clearInterval = (i) => timers.delete(i);
  return {
    timers,
    pending: (ms) => [...timers.values()].filter((t) => ms === undefined || t.ms === ms),
    // Runs every timer with this delay once (repeating ones stay, one-shot ones are consumed).
    async run(ms) {
      for (const [k, t] of [...timers]) {
        if (ms !== undefined && t.ms !== ms) continue;
        if (!t.repeat) timers.delete(k);
        await t.fn();
      }
    },
    restore() {
      Object.assign(globalThis, real);
    },
  };
}

// ---- fake IndexedDB (one global store; reset() clears it) ----
export function installIdb() {
  const ctl = { store: new Map(), failOpen: false, failRead: false, failWrite: false, abortWrite: false, opens: 0, upgrade: true };
  const db = {
    onclose: null,
    onversionchange: null,
    close() {
      db.onclose?.();
    },
    transaction() {
      const tx = {
        objectStore: () => ({
          get(k) {
            const r = {};
            queueMicrotask(() => {
              if (ctl.failRead) {
                r.error = new Error("read failed");
                r.onerror?.();
              } else {
                r.result = ctl.store.get(k);
                r.onsuccess?.();
              }
            });
            return r;
          },
          put(v, k) {
            ctl.store.set(k, structuredClone(v));
          },
        }),
      };
      queueMicrotask(() => {
        if (ctl.failWrite) {
          tx.error = new Error("write failed");
          tx.onerror?.();
        } else if (ctl.abortWrite) {
          tx.error = new Error("aborted");
          tx.onabort?.();
        } else tx.oncomplete?.();
      });
      return tx;
    },
    createObjectStore() {},
  };
  globalThis.indexedDB = {
    open() {
      ctl.opens += 1;
      const req = { result: db };
      queueMicrotask(() => {
        if (ctl.failOpen) {
          req.error = new Error("open failed");
          req.onerror?.();
          return;
        }
        if (ctl.upgrade) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
  ctl.db = db;
  // lib/idb.js caches its connection; closing makes the next call open again.
  ctl.reset = () => {
    ctl.store = new Map();
    ctl.failOpen = ctl.failRead = ctl.failWrite = ctl.abortWrite = false;
    db.onclose?.();
  };
  return ctl;
}

// ---- fake chrome ----
export function makeChrome(over = {}) {
  const calls = [];
  const rec = (name, ret) => (...a) => {
    calls.push([name, ...a]);
    return typeof ret === "function" ? ret(...a) : ret;
  };
  const local = new Map();
  const ev = () => makeEvent();
  const chrome = {
    calls,
    runtime: {
      id: "own-ext-id",
      getManifest: () => ({ version: "9.9.9" }),
      getURL: (p = "") => `chrome-extension://own-ext-id/${p}`,
      onMessage: ev(),
      onMessageExternal: ev(),
      onConnect: ev(),
      sendMessage: rec("runtime.sendMessage", async () => undefined),
      connect: rec("runtime.connect", () => chrome.__port()),
      getPlatformInfo: rec("runtime.getPlatformInfo", async () => ({ os: "mac", arch: "arm", nacl_arch: "arm" })),
      setUninstallURL: rec("runtime.setUninstallURL", async () => undefined),
    },
    storage: {
      onChanged: ev(),
      local: {
        data: local,
        get: async (k) => (typeof k === "string" ? (local.has(k) ? { [k]: local.get(k) } : {}) : Object.fromEntries(local)),
        set: async (o) => {
          calls.push(["storage.set", o]);
          for (const [k, v] of Object.entries(o)) local.set(k, v);
        },
        remove: async (keys) => {
          for (const k of [].concat(keys)) local.delete(k);
        },
      },
    },
    tabs: {
      onCreated: ev(), onUpdated: ev(), onActivated: ev(), onRemoved: ev(), onMoved: ev(), onReplaced: ev(),
      query: rec("tabs.query", async () => []),
      get: rec("tabs.get", async (id) => ({ id, windowId: 1, url: "https://example.com/", title: "t" })),
      create: rec("tabs.create", async () => ({ id: 99, windowId: 1 })),
      update: rec("tabs.update", async () => ({})),
      remove: rec("tabs.remove", async () => {}),
      sendMessage: rec("tabs.sendMessage", async () => undefined),
      getZoom: rec("tabs.getZoom", async () => 1),
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onCreated: ev(), onRemoved: ev(), onBoundsChanged: ev(), onFocusChanged: ev(),
      get: rec("windows.get", async (id) => ({ id, state: "fullscreen", width: 1440, height: 900, left: 0, top: 0 })),
      getAll: rec("windows.getAll", async () => []),
      update: rec("windows.update", async () => ({})),
      remove: rec("windows.remove", async () => {}),
    },
    webNavigation: { onCommitted: ev(), onBeforeNavigate: ev() },
    idle: { onStateChanged: ev(), setDetectionInterval: rec("idle.setDetectionInterval") },
    system: { display: { onDisplayChanged: ev(), getInfo: rec("display.getInfo", async () => [{ id: "d1", name: "Main", bounds: { left: 0, top: 0, width: 1440, height: 900 }, isPrimary: true, isInternal: true }]) } },
    management: {
      onInstalled: ev(), onEnabled: ev(), onDisabled: ev(), onUninstalled: ev(),
      getAll: rec("management.getAll", async () => []),
      uninstallSelf: rec("management.uninstallSelf", async () => undefined),
    },
    downloads: {
      onCreated: ev(), onChanged: ev(),
      search: rec("downloads.search", async () => []),
      download: rec("downloads.download", async () => 501),
      show: rec("downloads.show"),
      open: rec("downloads.open", async () => undefined),
    },
    alarms: { onAlarm: ev(), create: rec("alarms.create"), clear: rec("alarms.clear") },
    power: { requestKeepAwake: rec("power.requestKeepAwake"), releaseKeepAwake: rec("power.releaseKeepAwake") },
    permissions: { onRemoved: ev(), contains: rec("permissions.contains", async () => true) },
    extension: { isAllowedIncognitoAccess: rec("ext.incognito", async () => true) },
  };
  for (const [k, v] of Object.entries(over)) Object.assign(chrome[k] ?? (chrome[k] = {}), v);
  // reset(): put every method a test replaced back (event listeners registered by the script under test stay).
  const defaults = {};
  const snap = (obj, path) => {
    for (const [k, v] of Object.entries(obj)) {
      if (k === "calls" || k === "reset") continue;
      if (typeof v === "function") (defaults[path] ??= {})[k] = [obj, v];
      else if (v && typeof v === "object" && !v.listeners && !(v instanceof Map)) snap(v, `${path}.${k}`);
    }
  };
  snap(chrome, "chrome");
  chrome.reset = () => {
    for (const group of Object.values(defaults)) for (const [k, [obj, fn]] of Object.entries(group)) obj[k] = fn;
    calls.length = 0;
    local.clear();
  };
  return chrome;
}

// Sends a runtime message to the listener the entry script registered and resolves with the reply.
export function sendTo(eventObj, msg, sender = {}) {
  return new Promise((resolve) => {
    const listener = eventObj.listeners[0];
    const keep = listener(msg, sender, resolve);
    if (keep !== true) resolve({ sync: true });
  });
}

export const jsonResponse = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// ---- a minimal DOM: elements, document, window events ----
export class FakeEl extends EventTarget {
  constructor(tag = "div", doc) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.style = { cssText: "" };
    this.dataset = {};
    this.classList = {
      set: new Set(),
      toggle(c, on) {
        if (on === undefined) on = !this.set.has(c);
        on ? this.set.add(c) : this.set.delete(c);
      },
      add(c) {
        this.set.add(c);
      },
      contains(c) {
        return this.set.has(c);
      },
    };
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this._text = "";
    this.removed = false;
  }
  get textContent() {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this._text;
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v);
  }
  appendChild(c) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  remove() {
    this.removed = true;
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    this.blurred = true;
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
  play() {
    return Promise.resolve();
  }
  getContext() {
    return {
      drawImage() {},
      getImageData: () => ({ data: new Uint8ClampedArray(32 * 24 * 4).fill(this.fill ?? 120) }),
    };
  }
  async requestFullscreen() {
    if (this.ownerDocument.denyFullscreen) throw new Error("denied");
    this.ownerDocument.fullscreenElement = this;
  }
}

export function makeDom({ ids = [], search = "", platform = "MacIntel" } = {}) {
  const doc = new EventTarget();
  const byId = new Map();
  Object.assign(doc, {
    activeElement: null,
    fullscreenElement: null,
    visibilityState: "visible",
    readyState: "complete",
    createElement: (tag) => new FakeEl(tag, doc),
    getElementById: (id) => {
      if (!byId.has(id)) byId.set(id, new FakeEl("div", doc));
      return byId.get(id);
    },
    querySelector: (sel) => {
      if (!doc.__q) doc.__q = new Map();
      if (!doc.__q.has(sel)) doc.__q.set(sel, new FakeEl("li", doc));
      return doc.__q.get(sel);
    },
    exitFullscreen: async () => {
      doc.fullscreenElement = null;
    },
  });
  doc.body = new FakeEl("body", doc);
  doc.documentElement = Object.assign(new FakeEl("html", doc), { requestFullscreen: async () => { if (doc.denyFullscreen) throw new Error("denied"); doc.fullscreenElement = doc.documentElement; } });
  for (const id of ids) doc.getElementById(id);
  return { doc, byId };
}

export const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

export const OWN_SENDER = Object.freeze({ id: "own-ext-id", url: "chrome-extension://own-ext-id/popup.html" });
export const PAGE_SENDER = Object.freeze({ origin: "http://localhost:8787", url: "http://localhost:8787/", frameId: 0, tab: { id: 50, windowId: 1, url: "http://localhost:8787/" } });

// ---- background.js: one instance per test file (node's coverage only unions across processes, not across
// re-imports of the same file), reset between tests ----
let bgEnv = null;
export async function bootBackground({ seed } = {}) {
  const idb = installIdb();
  const timers = installTimers();
  const chrome = makeChrome();
  globalThis.chrome = chrome;
  const env = { chrome, timers, idb, fetches: [], warns: [], fetchImpl: null };
  globalThis.fetch = async (url, init) => {
    env.fetches.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return env.fetchImpl ? env.fetchImpl(url, init) : jsonResponse({ ok: true });
  };
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  console.warn = (...a) => env.warns.push(a.join(" "));
  seed?.(idb, chrome);
  await import("../background.js");
  await settle();
  Object.assign(env, {
    // Default senders: one of the extension's own pages (popup) and the top frame of a trusted (dev build) page.
    msg: (m, sender = OWN_SENDER) => sendTo(chrome.runtime.onMessage, m, sender),
    ext: (m, sender = PAGE_SENDER) => sendTo(chrome.runtime.onMessageExternal, m, sender),
    fire: async (ev, ...a) => {
      ev.fire(...a);
      await settle();
    },
    stored: (k) => idb.store.get(k),
    persisted: async () => {
      await timers.run(1000);
      await settle();
    },
    advance: (ms) => (offset += ms),
    types: () => env.fetches.flatMap((f) => f.body?.events ?? []),
    // Fresh test: chrome methods restored, nothing recording or locked, empty logs.
    async fresh({ fetchImpl = null, over = {}, prep } = {}) {
      chrome.reset();
      env.fetchImpl = null;
      idb.failOpen = idb.failRead = idb.failWrite = idb.abortWrite = false;
      if (env.stored("lockdown")?.active) {
        env.fetchImpl = () => jsonResponse({ ok: true, state: "ended", strikes: 0, action: "ended", message: "" });
        const ls = env.stored("lockdown");
        // "end" from the test tab when it is still known; otherwise the next heartbeat answers "ended"
        if (ls.test_tab_id != null) await env.ext({ type: "lockdown_end", token: ls.token }, { origin: ls.allowed_origin, url: `${ls.allowed_origin}/`, frameId: 0, tab: { id: ls.test_tab_id, windowId: ls.window_id } });
        await settle();
        if (env.stored("lockdown")?.active) {
          chrome.alarms.onAlarm.fire({ name: "sb-tick" });
          await settle(60);
        }
      }
      await env.msg({ type: "sb:stop" });
      await settle();
      chrome.storage.onChanged.fire({ sb_settings: {} }, "local");
      await settle();
      env.fetches.length = 0;
      env.warns.length = 0;
      chrome.calls.length = 0;
      env.fetchImpl = fetchImpl;
      for (const [k, v] of Object.entries(over)) Object.assign(chrome[k], v);
      prep?.(chrome);
      return env;
    },
    // kept so old call sites can finish a test
    done() {},
  });
  bgEnv = env;
  return env;
}
export const bg = () => bgEnv;

// Delivery to the ingest server going wrong in the ways lib/sender.js distinguishes: a network error, a batch the
// server calls too big (split in two, the first half then failing) and a single event it keeps rejecting (dropped).
// Run by every background test file, so each process exercises the same branches of lib/sender.js.
export async function deliveryDrill(env) {
  const { chrome } = env;
  await env.msg({ type: "sb:start", session_id: "drill-session" });
  for (let i = 0; i < 4; i++) await env.fire(chrome.idle.onStateChanged, i % 2 ? "idle" : "active");
  const sizes = [];
  env.fetchImpl = () => {
    throw new Error("network down");
  };
  assert.equal((await env.msg({ type: "sb:flush" })).ok, false);
  env.fetchImpl = (url, init) => {
    const n = JSON.parse(init.body).events?.length ?? 0;
    sizes.push(n);
    if (!url.endsWith("/ingest")) return jsonResponse({ ok: true });
    return jsonResponse({}, sizes.length === 1 ? 413 : 500);
  };
  assert.equal((await env.msg({ type: "sb:flush" })).ok, false); // too big -> split -> the first half fails
  sizes.length = 0;
  env.fetchImpl = (url, init) => {
    const n = JSON.parse(init.body).events?.length ?? 0;
    sizes.push(n);
    return url.endsWith("/ingest") && n > 0 ? jsonResponse({}, 400) : jsonResponse({ ok: true });
  };
  const res = await env.msg({ type: "sb:flush" });
  assert.equal(res.ok, true);
  assert.ok(res.dropped > 0); // every event ends up rejected on its own and is dropped
  env.fetchImpl = null;
}
