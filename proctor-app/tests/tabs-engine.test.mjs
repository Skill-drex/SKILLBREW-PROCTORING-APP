// The whole engine (src/engine/background.js, unchanged rules) with the real host and watcher, on a simulated browser
// and server. Each case is what a candidate does, then: the events, the strikes the server would count, the browser.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { createBrowserWatch } from "../src/main/browser-watch.mjs";
import { MAIN_ID, createChromeHost } from "../src/main/chrome-host.mjs";

const ORIGIN = "https://app.skillbrew.ai";
const TEST_URL = `${ORIGIN}/assessment/1`;
const INGEST = "https://skillbrew.ai/api/v1/cheating-detector/proctor/ingest/";
const STRIKES = ["fullscreen_exit", "page_fullscreen_exit", "tab_blocked", "window_blocked", "nav_blocked", "focus_lost", "tab_switch", "panel_open", "guard_missing"];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- the candidate's browser, as the agent would report it ----------
const browser = {
  nextId: 1000, windows: [], asked: [], broken: null, delay: 0, refuseGoto: 0, hideTest: 0, again: 0, stuck: new Set(), // stuck: tabs that will not close ("Leave site?")
  open(win, url) { const t = { id: this.nextId++, test: false, url }; win.tabs.push(t); win.active = t.id; return t; },
  openWindow(url, incognito = false) { const w = { id: this.nextId++, incognito, active: 0, tabs: [] }; this.windows.unshift(w); this.open(w, url); return w; },
  get test() { return this.windows.flatMap((w) => w.tabs).find((t) => t.id === 101); },
  get testWindow() { return this.windows.find((w) => w.tabs.some((t) => t.id === 101)); },
  reset() { this.broken = null; this.delay = 0; this.stuck.clear(); this.windows = [{ id: 10, incognito: false, active: 101, tabs: [{ id: 101, test: true, url: TEST_URL }] }]; this.asked = []; },
};
async function agentRequest(method, route, body) {
  if (route !== "/tabs") return { status: 200, body: { ok: true } };
  if (browser.delay) await wait(browser.delay);
  assert.deepEqual([body.origin, body.marker], [ORIGIN, "sb-12345678"]);
  if (browser.broken) return { status: 200, body: { ok: false, error: browser.broken } };
  if (body.action === "list" && browser.hideTest > 0) {
    browser.hideTest -= 1;
    return { status: 200, body: { ok: true, windows: structuredClone(browser.windows.filter((w) => w !== browser.testWindow)) } };
  }
  if (body.action === "list") return { status: 200, body: { ok: true, windows: structuredClone(browser.windows) } };
  browser.asked.push([body.action, body.target ?? body.url ?? null]);
  const keep = browser.windows.find((w) => w.tabs.some((t) => t.id === body.keep));
  if (!keep) return { status: 200, body: { ok: false, error: "nokeep" } };
  if (body.action === "goto" && browser.refuseGoto > 0) {
    browser.refuseGoto -= 1;
    return { status: 200, body: { ok: true } };
  }
  if (browser.stuck.has(body.target)) return { status: 200, body: { ok: true } };
  if (body.action === "close_tab") {
    assert.notEqual(body.target, 101, "the test tab must never be closed");
    for (const w of browser.windows) {
      w.tabs = w.tabs.filter((t) => t.id !== body.target);
      if (w.active === body.target) w.active = w.tabs[0]?.id ?? 0;
    }
    browser.windows = browser.windows.filter((w) => w.tabs.length);
  } else if (body.action === "close_window") {
    assert.notEqual(body.target, keep.id, "the window with the test must never be closed");
    browser.windows = browser.windows.filter((w) => w.id !== body.target);
  } else if (body.action === "activate") {
    keep.active = body.keep;
    if (browser.again) {
      keep.active = browser.again;
      browser.again = 0;
    }
  }
  else if (body.action === "goto") Object.assign(browser.test, { url: body.url, test: true });
  return { status: 200, body: { ok: true } };
}

// ---------- the server ----------
const sent = [];
const server = { state: "active" };
async function fetchFake(url, init) {
  const body = JSON.parse(init.body);
  const reply = (json) => ({ ok: true, status: 200, json: async () => json });
  const route = new URL(url).pathname.split("/proctor/")[1];
  if (route === "ingest/") { sent.push(...body.events); return reply({ ok: true, accepted: body.events.length }); }
  const decision = { ok: true, session_id: "enr-1", allowed_origin: ORIGIN, state: server.state, action: "none", strikes: 0, policy: { refocus_on_blur: true, block_shortcuts: true } };
  return reply(route === "lockdown/verify/" ? { ...decision, client_key: "key" } : decision);
}

// ---------- the app ----------
let page = null;
let host;
let watch;
let engine;
const pulls = [];
const PAGE = { url: TEST_URL, title: "Test", userAgent: "UA", focused: true, visible: true, fullscreen: true, pageFullscreen: true, width: 1440, height: 900, innerWidth: 1440, innerHeight: 900 };
const show = (over = {}) => host.onPageState((page = { ...PAGE, ...over }));
const message = (bridgeType, payload) => host.onPageMessage({ type: "sb:bridge", bridgeType, payload }, { url: page.url, origin: ORIGIN });

before(async () => {
  globalThis.SBDataDir = path.join(mkdtempSync(path.join(tmpdir(), "sb-tabs-")), "engine");
  globalThis.fetch = fetchFake;
  browser.reset();
  const kv = new Map();
  const display = { id: 1, label: "", internal: true, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } };
  watch = createBrowserWatch({
    request: agentRequest,
    target: () => ({ origin: engine?.shell.lockedOrigin() ?? (page && ORIGIN), marker: host.marker() }),
    isLocked: () => engine?.shell.isLocked() === true,
    onTabs: (w, startedAt) => host.onTabs(w, startedAt),
    watchMs: 30, idleMs: 30,
  });
  host = createChromeHost({
    screen: Object.assign(new EventEmitter(), { getPrimaryDisplay: () => display, getAllDisplays: () => [display] }),
    platform: "darwin", arch: "arm64", ownUrl: "skillbrew-proctor-ui://app/", version: "1.0.0",
    powerMonitor: { getSystemIdleState: () => "active" }, powerSaveBlocker: { start: () => 1, stop() {} },
    store: { get: async (k) => kv.get(k), set: async (k, v) => kv.set(k, v), remove: async (k) => kv.delete(k) },
    agent: { request: async (method, route, body) => (route === "/guard/pull" && pulls.push(Date.now()), agentRequest(method, route, body)), restart() {}, stop() {}, mirroring: async () => false },
    siteOf: () => ({ id: "ai", ingestUrl: INGEST }), currentSite: () => ({ id: "ai", ingestUrl: INGEST }),
    openOwnPage: () => assert.fail("no own window"), onUninstallSelf() {},
    browser: { act: watch.act, refresh: watch.refresh },
    isLocked: () => engine?.shell.isLocked() === true,
    page: {
      state: () => page, calibrationUrl: () => "http://127.0.0.1/",
      send: (m) => { if (m.id) setImmediate(() => host.onPageReply({ id: m.id, answered: true, value: m.msg.type === "sb:viewport" ? { ok: true, w: page?.innerWidth, h: page?.innerHeight } : undefined })); return !!page; },
    },
  });
  globalThis.chrome = host.chrome;
  engine = await import("../src/engine/background.js");
  await engine.ready;
  host.chrome.sbHost.setMarker("sb-12345678");
  show();
  // open before the test starts
  browser.open(browser.testWindow, "https://mail.example/");
  browser.testWindow.active = 101;
  browser.openWindow("https://chatgpt.com/", true);
  watch.start();
  await wait(120);
  assert.equal(engine.shell.isLocked(), false);
  assert.deepEqual(browser.asked, [], "nothing is closed before the test starts");
  const started = await message("lockdown_start", { token: "token-token-token" });
  assert.equal(started.ok, true, JSON.stringify(started));
  await wait(150);
});
after(() => {
  watch.stop();
  host.dispose();
  setTimeout(() => process.exit(), 50).unref(); // the engine's own timers
});
const recorded = async () => {
  await wait(50);
  const { events } = await new Promise((r) => host.chrome.runtime.onMessage.fire({ type: "getEvents" }, { id: "skillbrew-proctor", url: "skillbrew-proctor-ui://app/timeline.html" }, r));
  return events;
};
let from = 0;
/** What happened since the last call: {types, strikes}. */
async function since(ms = 250) {
  await wait(ms);
  const all = (await recorded()).filter((e) => e.seq > from);
  from = all.at(-1)?.seq ?? from;
  return { all, types: all.map((e) => e.type), strikes: all.filter((e) => STRIKES.includes(e.type) && !e.payload.no_strike).map((e) => e.type) };
}
beforeEach(async () => {
  // every case is a new action: the engine counts events within about 1-3 s as one
  await wait(2700);
});

test("starting the test closes what was open, and keeps the test", async () => {
  const { types, strikes } = await since();
  assert.deepEqual(browser.windows.map((w) => w.tabs.map((t) => t.id)), [[101]]);
  assert.ok(types.includes("lockdown_start") && types.includes("pre_lockdown_closed"), types.join());
  assert.deepEqual(strikes, [], "what was open before is not a strike");
});

test("a new tab is closed and is one strike, although it also ends fullscreen and moves focus", async () => {
  browser.asked = [];
  const t = browser.open(browser.testWindow, "https://chatgpt.com/");
  show({ fullscreen: false, pageFullscreen: false, focused: false, visible: false });
  await wait(200);
  show();
  const { types, strikes, all } = await since();
  assert.ok(browser.asked.some(([action, id]) => action === "close_tab" && id === t.id));
  assert.deepEqual(browser.windows.map((w) => w.tabs.map((x) => x.id)), [[101]]);
  assert.equal(strikes.length, 1, `${types}`);
  assert.ok(types.includes("tab_blocked") && types.includes("TAB_CREATED"));
  assert.equal(all.find((e) => e.type === "TAB_CREATED").payload.flagged, true, "known AI sites are flagged");
});

test("switching tabs brings the test back, and each switch is one strike", async () => {
  const t = browser.open(browser.testWindow, "https://example.com/");
  browser.stuck.add(t.id);
  browser.testWindow.active = 101;
  assert.deepEqual((await since()).strikes, ["tab_blocked"]);
  for (let i = 0; i < 2; i++) {
    await wait(2700);
    browser.asked = [];
    browser.testWindow.active = t.id;
    show({ focused: false, visible: false });
    await wait(200);
    assert.equal(browser.testWindow.active, 101, "back on the test");
    show();
    const { strikes, types } = await since();
    assert.deepEqual(strikes, ["tab_switch"], types.join());
    assert.ok(types.includes("TAB_ACTIVATED"));
    assert.ok(browser.asked.some(([action]) => action === "activate"));
  }
  browser.stuck.clear();
  browser.testWindow.tabs = browser.testWindow.tabs.filter((x) => x.id === 101);
  assert.deepEqual((await since()).strikes, [], "a tab that closes is no strike");
});

for (const incognito of [false, true]) {
  test(`a new ${incognito ? "private " : ""}window is closed and is one strike, together with its tab`, async () => {
    browser.asked = [];
    const w = browser.openWindow("chrome://newtab/", incognito);
    show({ focused: false });
    await wait(200);
    show();
    const { strikes, types, all } = await since();
    assert.equal(browser.windows.length, 1, JSON.stringify(browser.asked));
    assert.ok(!browser.windows.includes(w));
    assert.equal(strikes.length, 1, types.join());
    assert.ok(types.includes("window_blocked") && types.includes("tab_blocked"));
    assert.equal(all.find((e) => e.type === "WINDOW_CREATED").payload.incognito, incognito);
  });
}

test("a list that misses the test window once does not hide a new window (seen live)", async () => {
  browser.asked = [];
  const w = browser.openWindow("about:blank", true);
  browser.hideTest = 1;
  await wait(250);
  const { strikes, types } = await since();
  assert.ok(!browser.windows.includes(w));
  assert.deepEqual(strikes, ["window_blocked"], types.join());
  assert.ok(browser.asked.some(([action]) => action === "close_window"));
});

test("a tab that comes forward again between two lists is left again, without more strikes (seen live)", async () => {
  const t = browser.open(browser.testWindow, "https://example.com/");
  browser.stuck.add(t.id);
  browser.again = t.id; // closing it makes the browser show its "Leave site?" question: it comes forward once more
  show({ visible: false }); // only the tab changed: the browser kept the focus, so nothing else brings the test back
  await wait(1700);
  assert.equal(browser.testWindow.active, 101, "not left on the other tab");
  show();
  const { strikes, types } = await since();
  assert.deepEqual(strikes, ["tab_blocked"], types.join());
  browser.stuck.clear();
  browser.testWindow.tabs = browser.testWindow.tabs.filter((x) => x.id === 101);
  await since();
});

test("two real switches between two lists: both are undone, the page tells them apart", async () => {
  const t = browser.open(browser.testWindow, "https://example.com/");
  browser.stuck.add(t.id);
  browser.testWindow.active = 101;
  await since(2700);
  browser.testWindow.active = t.id;
  show({ focused: false, visible: false });
  await wait(150);
  show(); // back
  await wait(2700);
  const first = await since(0);
  browser.testWindow.active = t.id;
  show({ focused: false, visible: false });
  await wait(150);
  show();
  const second = await since();
  assert.deepEqual([first.strikes, second.strikes], [["tab_switch"], ["tab_switch"]]);
  browser.stuck.clear();
  browser.testWindow.tabs = browser.testWindow.tabs.filter((x) => x.id === 101);
  await since();
});

test("a slow list from before the switch back is no second strike", async () => {
  const t = browser.open(browser.testWindow, "https://example.com/");
  browser.stuck.add(t.id);
  browser.testWindow.active = 101;
  await since(2700);
  const old = structuredClone(browser.windows);
  old.find((w) => w.tabs.some((x) => x.id === 101)).active = t.id;
  browser.testWindow.active = t.id;
  show({ focused: false, visible: false });
  await wait(1500); // past the time in which the engine takes two events for one
  show();
  const started = Date.now() - 2000;
  host.onTabs(old, started);
  const { strikes, types } = await since();
  assert.deepEqual(strikes, ["tab_switch"], types.join());
  browser.stuck.clear();
  browser.testWindow.tabs = browser.testWindow.tabs.filter((x) => x.id === 101);
  await since();
});

test("moving the test to a window of its own closes the old window, never the test", async () => {
  const old = browser.testWindow;
  const other = browser.open(old, "https://example.com/");
  browser.stuck.add(other.id);
  await since(2700);
  browser.stuck.clear();
  old.tabs = [other];
  old.active = other.id;
  browser.windows.unshift({ id: browser.nextId++, incognito: false, active: 101, tabs: [browser.test ?? { id: 101, test: true, url: TEST_URL }] });
  await since(300);
  assert.deepEqual(browser.windows.map((w) => w.tabs.map((t) => t.id)), [[101]]);
});

test("a link out of the test is undone once, with one strike; the test is loaded once", async () => {
  browser.asked = [];
  browser.delay = 5;
  Object.assign(browser.test, { url: "https://chatgpt.com/?q=secret", test: false });
  await wait(250);
  assert.equal(browser.test.url, TEST_URL);
  const { strikes, all } = await since();
  assert.deepEqual(strikes, ["nav_blocked"]);
  assert.deepEqual(browser.asked.filter(([action]) => action === "goto"), [["goto", TEST_URL]]);
  assert.ok(!JSON.stringify(all.find((e) => e.type === "nav_blocked").payload).includes("secret"), "no search words in the log");
  browser.delay = 0;
});

test("a link that also ends fullscreen and redirects is one strike (seen live)", async () => {
  browser.refuseGoto = 1;
  show({ fullscreen: false, pageFullscreen: false });
  Object.assign(browser.test, { url: "https://skillbrew.example/login", test: false });
  await wait(250);
  Object.assign(browser.test, { url: "https://skillbrew.example/" });
  await wait(2800);
  assert.equal(browser.test.url, TEST_URL);
  show();
  const { strikes, types } = await since();
  assert.deepEqual(strikes.length, 1, `${strikes} of ${types}`);
  assert.ok(types.includes("nav_blocked"), "still recorded");
  await wait(1500);
  await since();
});

test("leaving the test again after it came back is a new strike", async () => {
  for (let i = 0; i < 2; i += 1) {
    Object.assign(browser.test, { url: "https://example.com/", test: false });
    await wait(400);
    assert.equal(browser.test.url, TEST_URL);
    await wait(1200);
  }
  assert.deepEqual((await since()).strikes, ["nav_blocked", "nav_blocked"]);
});

test("a link out of the test is undone also when the page has already gone", async () => {
  Object.assign(browser.test, { url: "https://example.com/", test: false });
  page = null;
  host.onPageGone();
  await wait(300);
  assert.equal(browser.test.url, TEST_URL);
  show();
  const { strikes, types } = await since();
  assert.deepEqual(strikes, ["nav_blocked"], types.join());
  assert.ok(types.includes("test_tab_adopted"));
});

test("a test tab that does not go back at first (\"Leave site?\") is asked again, without another strike", async () => {
  browser.refuseGoto = 1;
  Object.assign(browser.test, { url: "https://example.com/", test: false });
  await wait(600);
  assert.equal(browser.test.url, "https://example.com/");
  await wait(2400);
  assert.equal(browser.test.url, TEST_URL);
  assert.deepEqual((await since()).strikes, ["nav_blocked"]);
});

test("leaving the browser: pulled back at once and again, one strike after 3 s, and a short look away is none", async () => {
  pulls.length = 0;
  show({ focused: false });
  await wait(1000);
  assert.ok(pulls.length >= 2, `pulled back ${pulls.length} times within a second`);
  show();
  let seen = await since();
  assert.deepEqual(seen.strikes, []);
  assert.ok(seen.types.includes("focus_pulled_back"));
  await wait(2700);
  pulls.length = 0;
  show({ focused: false });
  await wait(3400);
  seen = await since();
  assert.deepEqual(seen.strikes, ["focus_lost"]);
  show();
  seen = await since(600);
  assert.deepEqual(seen.strikes, []);
  const after = pulls.length;
  await wait(1500);
  assert.equal(pulls.length, after, "no pulling once the candidate is back");
});

test("the page's own file picker is not a strike and is not pulled away from", async () => {
  pulls.length = 0;
  const signal = (kind, data = {}) => host.onPageMessage({ type: "sb:lockdown-signal", kind, data }, { url: page.url, origin: ORIGIN });
  await signal("dialog_open", { dialog: "file" });
  show({ focused: false });
  await wait(3600);
  assert.equal(pulls.length, 0);
  show();
  await signal("dialog_closed");
  const { strikes, types } = await since();
  assert.deepEqual(strikes, []);
  assert.ok(types.includes("focus_dialog_exempt"));
});

test("leaving fullscreen is one strike, reported twice by the browser or not", async () => {
  host.onPageMessage({ type: "sb:lockdown-signal", kind: "page_fullscreen_exit", data: {} }, { url: page.url, origin: ORIGIN });
  show({ fullscreen: false, pageFullscreen: false });
  const { strikes, types } = await since();
  assert.equal(strikes.length, 1, types.join());
  show();
  await since();
});

test("going back to fullscreen is no split screen while the browser still reports the old size (seen live)", async () => {
  show({ fullscreen: false, pageFullscreen: false, width: 1100, height: 700 });
  await wait(100);
  await since();
  show({ width: 1100, height: 700 }); // fullscreen already, the size comes ~10 ms later
  await wait(20);
  show();
  await wait(100);
  const { types, strikes, all } = await since();
  assert.deepEqual(all.filter((e) => e.payload.state === "split_screen"), [], `${types}`);
  assert.deepEqual(strikes, [], `${types}`);
});
test("a real split screen is still one strike", async () => {
  await wait(1700);
  show({ width: 720 });
  await wait(200);
  const { strikes, all } = await since();
  show();
  assert.equal(all.filter((e) => e.payload.state === "split_screen").length, 1);
  assert.equal(strikes.length, 1);
  await since();
});
test("entering split screen directly is found once the size has settled", async () => {
  show({ fullscreen: false, pageFullscreen: false, width: 1100, height: 700 });
  await wait(2600);
  await since();
  show({ width: 720 });
  await wait(1800);
  const { all } = await since();
  show();
  assert.equal(all.filter((e) => e.payload.state === "split_screen").length, 1);
  await wait(2600);
  await since();
});
test("blocked shortcuts are recorded without a strike; made-up ones are refused", async () => {
  const signal = (data) => host.onPageMessage({ type: "sb:lockdown-signal", kind: "shortcut_blocked", data }, { url: page.url, origin: ORIGIN });
  assert.equal((await signal({ combo: "Cmd+c", source: "key" })).ok, true);
  assert.equal((await signal({ combo: "<script>", source: "key" })).ok, false);
  const { types, strikes } = await since();
  assert.equal(types.filter((t) => t === "shortcut_blocked").length, 1);
  assert.deepEqual(strikes, []);
});

test("an honest candidate gets nothing: other pages of the test, a reload, and a browser that cannot be read", async () => {
  browser.asked = [];
  show({ url: `${ORIGIN}/assessment/1?question=2` });
  browser.test.url = `${ORIGIN}/assessment/1?question=2`;
  await wait(200);
  browser.test.test = false; // reloading: the title has no marker for a moment
  await wait(200);
  browser.test.test = true;
  for (const error of ["bad output", "not_authorized", "not_running", "timed out"]) {
    browser.broken = error;
    await wait(150);
    browser.broken = null;
    await wait(150);
  }
  const { strikes, types } = await since();
  assert.deepEqual([strikes, browser.asked], [[], []], types.join());
  assert.equal(engine.shell.isLocked(), true);
});

test("nothing is closed while the test tab cannot be found", async () => {
  const saved = browser.windows;
  browser.asked = [];
  browser.windows = [{ id: 900, incognito: false, active: 901, tabs: [{ id: 901, test: false, url: "https://mail.example/" }, { id: 902, test: false, url: "https://bank.example/" }] }];
  await wait(250);
  browser.windows[0].tabs.push({ id: 903, test: false, url: "https://example.com/" });
  await wait(250);
  assert.deepEqual(browser.asked, []);
  assert.equal(browser.windows[0].tabs.length, 3);
  browser.windows = saved;
  const { strikes } = await since();
  assert.deepEqual(strikes, []);
});

test("every event reached the server once, in order; after the end nothing is closed any more", async () => {
  server.state = "ended";
  assert.equal((await message("lockdown_end", { token: "token-token-token" })).ok, true);
  await wait(300);
  assert.equal(engine.shell.isLocked(), false);
  browser.asked = [];
  browser.open(browser.testWindow, "https://example.com/");
  browser.openWindow("https://example.com/");
  Object.assign(browser.test, { url: "https://example.org/" });
  await wait(400);
  assert.deepEqual(browser.asked, []);
  const seqs = sent.map((e) => e.seq);
  assert.ok(seqs.length > 40, String(seqs.length));
  assert.deepEqual(seqs, [...new Set(seqs)].sort((a, b) => a - b));
});
