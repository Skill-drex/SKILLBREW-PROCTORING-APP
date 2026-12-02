import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createChromeHost, MAIN_ID, NONE } from "../src/main/chrome-host.mjs";

const UI = "skillbrew-proctor-ui://app/";
const ORIGIN = "https://app.skillbrew.ai";
const DISPLAY = { id: 7, label: "Built-in", internal: true, bounds: { x: 0, y: 0, width: 1440, height: 900 } };
const PAGE = Object.freeze({ url: `${ORIGIN}/assessment/1`, title: "t", userAgent: "UA", focused: true, visible: true, fullscreen: true, pageFullscreen: true, width: 1440, height: 900, innerWidth: 1440, innerHeight: 900 });

function setup(t, { mirroring = null } = {}) {
  let state = null;
  const sent = [];
  const pulls = [];
  const uninstalls = [];
  const ownWindow = () => {
    const top = { url: `${UI}popup.html` };
    return Object.assign(new EventEmitter(), {
      webContents: { mainFrame: top, getURL: () => top.url, getTitle: () => "own", isLoading: () => false, getZoomFactor: () => 1 },
      isDestroyed: () => false, isMinimized: () => false, isMaximized: () => false, isFocused: () => false, getBounds: () => ({ x: 0, y: 0, width: 1, height: 1 }), show() {}, focus() {}, destroy() {},
    });
  };
  const opened = [];
  const kv = new Map();
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => DISPLAY, getAllDisplays: () => [DISPLAY] });
  const host = createChromeHost({
    screen, platform: "linux", arch: "x64", ownUrl: UI, version: "1.0.0",
    powerMonitor: { getSystemIdleState: () => "active" }, powerSaveBlocker: { start: () => 5, stop() {} },
    store: { get: async (k) => kv.get(k), set: async (k, v) => kv.set(k, v), remove: async (k) => kv.delete(k) },
    agent: { request: (...a) => pulls.push(a), restart() {}, stop() {}, mirroring: async () => mirroring },
    openOwnPage: () => (opened.push(ownWindow()), opened.at(-1)), onUninstallSelf: (u) => uninstalls.push(u),
    page: { state: () => state, send: (m) => !!state && !!sent.push(m), calibrationUrl: () => "http://127.0.0.1:8795/ui/token/calibrate.html" },
  });
  t.after(() => host.dispose());
  const seen = [];
  const { chrome } = host;
  chrome.tabs.onCreated.addListener((tab) => seen.push(["created", tab.id, tab.url]));
  chrome.tabs.onRemoved.addListener((id) => seen.push(["removed", id]));
  chrome.webNavigation.onBeforeNavigate.addListener((d) => seen.push(["nav", d.url]));
  chrome.windows.onFocusChanged.addListener((id) => seen.push(["focus", id]));
  chrome.windows.onBoundsChanged.addListener((w) => seen.push(["bounds", w.state]));
  return {
    host, chrome, sent, pulls, uninstalls, opened,
    show: (over = {}) => (state = { ...PAGE, ...over }, host.onPageState(state)),
    gone: () => (state = null, host.onPageGone()),
    events: () => seen.splice(0),
  };
}

test("the page in the browser is the test tab, and only while it is connected", async (t) => {
  const { chrome, show, gone, events } = setup(t);
  await assert.rejects(chrome.tabs.get(MAIN_ID));
  await assert.rejects(chrome.windows.get(MAIN_ID));
  assert.deepEqual(await chrome.tabs.query({}), []);
  show();
  assert.deepEqual(events(), [["created", MAIN_ID, PAGE.url], ["nav", PAGE.url], ["focus", MAIN_ID]]);
  assert.equal((await chrome.tabs.get(MAIN_ID)).url, PAGE.url);
  assert.equal((await chrome.windows.get(MAIN_ID)).state, "fullscreen");
  assert.equal((await chrome.windows.getAll({ populate: true }))[0].tabs[0].id, MAIN_ID);
  gone();
  gone();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events(), [["removed", MAIN_ID]], "reported once");
  await assert.rejects(chrome.tabs.get(MAIN_ID));
  show();
  assert.deepEqual(events()[0], ["created", MAIN_ID, PAGE.url], "back: the engine can adopt it again");
});

test("leaving fullscreen, losing focus and going to another page are each reported once", (t) => {
  const { show, events } = setup(t);
  show();
  events();
  show();
  show({ title: "another title" });
  assert.deepEqual(events(), []);
  show({ fullscreen: false });
  show({ fullscreen: false });
  assert.deepEqual(events(), [["bounds", "normal"]]);
  show({ focused: false });
  show({ focused: false });
  assert.deepEqual(events(), [["focus", NONE], ["bounds", "fullscreen"]]);
  show({ url: `${ORIGIN}/assessment/1?q=2` });
  assert.deepEqual(events(), [["nav", `${ORIGIN}/assessment/1?q=2`], ["focus", MAIN_ID]]);
});

test("the browser is never closed, moved or navigated from here", async (t) => {
  const { chrome, show, sent, pulls } = setup(t);
  show({ fullscreen: false });
  await chrome.windows.remove(MAIN_ID);
  await chrome.tabs.remove(MAIN_ID);
  await chrome.tabs.update(MAIN_ID, { url: "https://evil.example/" });
  assert.equal((await chrome.windows.update(MAIN_ID, { state: "fullscreen" })).state, "normal", "the real state, not the wanted one");
  assert.deepEqual([sent, pulls], [[], []]);
  assert.equal((await chrome.tabs.get(MAIN_ID)).url, PAGE.url);
  await chrome.windows.update(MAIN_ID, { focused: true });
  assert.deepEqual(pulls, [["POST", "/guard/pull", {}]]);
});

test("page zoom is told apart from a side panel without knowing the display's scale", async (t) => {
  const { chrome, show } = setup(t);
  const zoom = async (innerWidth, innerHeight) => (show({ innerWidth, innerHeight }), chrome.tabs.getZoom(MAIN_ID));
  assert.equal(await zoom(1440, 900), 1);
  assert.equal(await zoom(1152, 720), 1.25);
  assert.equal(await zoom(2880, 1800), 0.5);
  assert.equal(await zoom(1080, 900), 1, "a side panel takes only the width");
  assert.equal(await zoom(1440, 500), 1, "docked DevTools take only the height");
  assert.equal(await zoom(864, 720), 1.25, "a panel on a zoomed page");
  assert.equal(await zoom(null, 900), null);
  assert.equal(await zoom(0, 0), null);
});

test("only a page that is fullscreen itself has no toolbar above it", async (t) => {
  const { chrome, show } = setup(t);
  show();
  assert.equal((await chrome.windows.get(MAIN_ID)).toolbars, false);
  show({ pageFullscreen: false }); // F11
  const w = await chrome.windows.get(MAIN_ID);
  assert.deepEqual([w.state, w.toolbars], ["fullscreen", true]);
});

test("mirroring comes from the system checks; unknown is not mirroring", async (t) => {
  for (const [mirroring, expected] of [[true, "7"], [false, ""], [null, ""]]) {
    const { chrome } = setup(t, { mirroring });
    assert.equal((await chrome.system.display.getInfo())[0].mirroringSourceId, expected);
  }
});

test("messages carry who really sent them", async (t) => {
  const { host, chrome, show, opened } = setup(t);
  const senders = [];
  chrome.runtime.onMessage.addListener((msg, sender, reply) => (senders.push(sender), reply({ ok: true })));
  show();
  await host.onPageMessage({ type: "sb:bridge" }, { url: PAGE.url, origin: ORIGIN });
  assert.deepEqual([senders[0].url, senders[0].origin, senders[0].frameId, senders[0].tab.id], [PAGE.url, ORIGIN, 0, MAIN_ID]);
  // The calibration page counts as the app's own page, so it may send only its own two messages.
  assert.equal((await host.onCalibrationMessage({ type: "sb:calibration-env" })).ok, true);
  assert.deepEqual([senders[1].url, senders[1].frameId], [`${UI}calibrate.html`, 1]);
  for (const type of ["sb:stop", "sb:start", "getEvents", "sb:get-state", "sb:bridge", undefined]) assert.equal((await host.onCalibrationMessage({ type })).error, "forbidden", type);
  assert.equal((await host.onCalibrationMessage(null)).error, "forbidden");
  // The app's own windows.
  await chrome.tabs.create({ url: `${UI}popup.html` });
  const wc = opened[0].webContents;
  assert.equal((await host.onRuntimeMessage({ sender: wc, senderFrame: wc.mainFrame }, { type: "x" })).ok, true);
  for (const event of [{ sender: wc, senderFrame: null }, { sender: wc, senderFrame: { url: `${UI}popup.html` } }, { sender: {}, senderFrame: wc.mainFrame }]) {
    assert.equal((await host.onRuntimeMessage(event, { type: "x" })).error, "forbidden");
  }
  wc.mainFrame.url = "https://evil.example/";
  assert.equal((await host.onRuntimeMessage({ sender: wc, senderFrame: wc.mainFrame }, { type: "x" })).error, "forbidden");
  assert.equal(senders.length, 3);
});

test("the page answers the engine; no page or no answer is an error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, chrome, show, sent } = setup(t);
  await assert.rejects(chrome.tabs.sendMessage(MAIN_ID, { type: "sb:viewport" }));
  show();
  const first = chrome.tabs.sendMessage(MAIN_ID, { type: "sb:viewport" });
  host.onPageReply({ id: 999, answered: true, value: "wrong" });
  host.onPageReply(null);
  host.onPageReply({ id: sent[0].id, answered: true, value: { ok: true } });
  assert.deepEqual(await first, { ok: true });
  const none = chrome.tabs.sendMessage(MAIN_ID, {});
  host.onPageReply({ id: sent[1].id, answered: false, value: "ignored" });
  assert.equal(await none, undefined);
  const silent = chrome.tabs.sendMessage(MAIN_ID, {});
  t.mock.timers.tick(5000);
  await assert.rejects(silent, /did not answer/); // the guard then counts as missing
});

test("the page hears only whether recording runs", async (t) => {
  const { chrome, show, sent } = setup(t);
  show();
  await chrome.storage.local.set({ pair: { secret: "s" }, sb_recording: { on: true } });
  assert.deepEqual(sent, [{ storage: { sb_recording: { newValue: { on: true } } } }]);
});

test("only the app's own pages open in a new window", async (t) => {
  const { chrome } = setup(t);
  await assert.rejects(chrome.tabs.create({ url: "https://evil.example/" }));
  assert.ok((await chrome.tabs.create({ url: `${UI}popup.html` })).id > MAIN_ID);
});

test("self-removal is handed to the app with the final page", async (t) => {
  const { chrome, uninstalls } = setup(t);
  await chrome.runtime.setUninstallURL("https://skillbrew.ai/done");
  await chrome.management.uninstallSelf();
  assert.deepEqual(uninstalls, ["https://skillbrew.ai/done"]);
});
