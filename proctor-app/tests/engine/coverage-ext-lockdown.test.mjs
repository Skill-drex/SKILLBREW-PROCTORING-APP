// Sad paths, defaults and re-entrancy of lib/lockdown.js: rejecting Chrome APIs, a failing server, odd payloads.
import test from "node:test";
import assert from "node:assert/strict";
import { createLockdown, CONFIRM_BEATS, ADOPT_GRACE_MS, POST_TIMEOUT_MS } from "../../src/engine/lib/lockdown.js";
import { auditExtensions } from "../../src/engine/lib/extaudit.js";

const SENDER = { origin: "http://localhost:8787", url: "http://localhost:8787/t", tab: { id: 7, windowId: 1, url: "http://localhost:8787/t" } };
const VERIFY = { ok: true, session_id: "sess-1", state: "active", allowed_origin: "http://localhost:8787", strikes: 0, action: "none", client_key: "K1", policy: { audit_extensions: true, refocus_on_blur: true, editor_selector: "textarea" } };

function rig({ verify = VERIFY, reject = [], windowInfo, tabs = [], windows = [], displays = [{ id: "d1" }], extensions = [], viewport = { ok: true, w: 1440, h: 900 }, noOptional = false, record: recordOverride, fetchOver, getInfo, sender = SENDER, bare = false } = {}) {
  const rejected = new Set(reject);
  const calls = [];
  const events = [];
  const timers = [];
  let clock = 5_000_000;
  let stored = null;
  const wrap = (name, fn) => async (...a) => {
    calls.push([name, ...a]);
    if (rejected.has(name)) throw new Error(`${name} rejected`);
    return fn(...a);
  };
  const chrome = {
    windows: {
      WINDOW_ID_NONE: -1,
      get: wrap("windows.get", async (id) => ({ id, ...(windowInfo ? windowInfo() : { state: "fullscreen", width: 1440, height: 900 }) })),
      update: wrap("windows.update", async () => ({})),
      remove: wrap("windows.remove", async () => {}),
      getAll: wrap("windows.getAll", async () => [{ id: 1 }, ...windows]),
    },
    tabs: {
      query: wrap("tabs.query", async () => [sender.tab, ...tabs]),
      remove: wrap("tabs.remove", async () => {}),
      update: wrap("tabs.update", async () => ({})),
      get: wrap("tabs.get", async (id) => ({ id })),
      sendMessage: wrap("tabs.sendMessage", async (id, m) => (m?.type === "sb:viewport" ? viewport : undefined)),
      getZoom: wrap("tabs.getZoom", async () => 1),
    },
    permissions: { contains: wrap("permissions.contains", async () => true) },
    system: { display: { getInfo: getInfo ?? wrap("display.getInfo", async () => displays) } },
    management: { getAll: wrap("management.getAll", async () => extensions) },
    runtime: { id: "own" },
    power: { requestKeepAwake: () => calls.push(["keepAwake"]), releaseKeepAwake: () => calls.push(["releaseKeepAwake"]) },
  };
  if (bare) {
    delete chrome.system;
    delete chrome.management;
    delete chrome.permissions;
    delete chrome.power;
    delete chrome.tabs.getZoom;
  }
  const requests = [];
  const responses = { "/lockdown/verify": verify, "/lockdown/heartbeat": { ok: true, state: "active", strikes: 0, action: "none" }, "/lockdown/end": { ok: true, state: "ended", strikes: 0, action: "ended", message: "bye" } };
  const fetchFn = fetchOver ?? (async (url, init) => {
    const p = new URL(url).pathname;
    requests.push({ p, body: JSON.parse(init.body), init });
    const body = responses[p];
    return { ok: body.ok !== false, status: body.ok === false ? 401 : 200, json: async () => body };
  });
  const deps = {
    chrome, auditExtensions, fetchFn,
    record: recordOverride ?? (async (type, payload) => { events.push({ type, payload }); }),
    load: async () => stored,
    save: async (s) => { stored = structuredClone(s); },
    getBaseUrl: async () => "http://localhost:8787",
    beginRecording: wrap("beginRecording", async () => {}),
    onUnlocked: async () => {},
    now: () => clock,
    timers: { set: (fn, ms) => (timers.push({ fn, ms }), timers.length), clear: () => {} },
  };
  if (noOptional) {
    delete deps.auditExtensions;
    delete deps.onUnlocked;
    delete deps.now;
    delete deps.timers;
  }
  const ld = createLockdown(deps);
  return { ld, calls, events, requests, responses, timers, chrome, rejected, advance: (ms) => (clock += ms), stored: () => stored, setStored: (s) => (stored = s), deps };
}
const types = (ctx) => ctx.events.map((e) => e.type);
const go = async (ctx, sender = SENDER) => {
  const r = await ctx.ld.start({ token: "tok", sender });
  ctx.calls.length = 0;
  ctx.events.length = 0;
  return r;
};

test("defaults: works with only the required dependencies (own clock, real timers, no chrome.power/system/management)", async () => {
  const ctx = rig({ noOptional: true, bare: true, verify: { ...VERIFY, policy: { refocus_on_blur: true, audit_extensions: true } } });
  const r = await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.equal(r.ok, true);
  assert.equal(ctx.ld.state.started_at > 1e12, true);
  await ctx.ld.onFocusChanged(-1); // default timers (real setTimeout)
  await ctx.ld.onFocusChanged(1);
  await ctx.ld.onExtensionChanged(); // no chrome.management: nothing to audit
  assert.equal(await ctx.ld.heartbeat().then((x) => x.ok), true);
  await ctx.ld.applyDecision({ state: "ended" });
  assert.equal(ctx.ld.isActive(), false);
  assert.equal(ctx.ld.state.session_id, "sess-1");
});

test("post(): a thrown fetch, an unreadable body, a missing AbortSignal.timeout and the request timeout", async () => {
  // fetch throws -> {ok:false,status:0}; verify reports it
  let ctx = rig({ fetchOver: async () => { throw new Error("offline"); } });
  let r = await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.deepEqual(r, { ok: false, error: "offline" });
  ctx = rig({ fetchOver: async () => { throw Object.assign(new Error(""), { message: "" }); } });
  r = await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.equal(r.ok, false);
  // 500 with an unreadable body and no error text: generic message with the status
  ctx = rig({ fetchOver: async () => ({ ok: false, status: 500, json: async () => { throw new Error("not json"); } }) });
  r = await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.equal(r.error, "verify failed (500)");
  // each request carries a timeout signal when the runtime has AbortSignal.timeout; none otherwise
  const seen = [];
  const body = { ok: true, session_id: "sess-1", state: "active", allowed_origin: SENDER.origin };
  ctx = rig({ fetchOver: async (url, init) => (seen.push(init.signal), { ok: true, status: 200, json: async () => body }) });
  await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.ok(seen[0] instanceof AbortSignal);
  assert.equal(POST_TIMEOUT_MS, 8000);
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = undefined;
  try {
    const ctx2 = rig({ fetchOver: async (url, init) => (seen.push(init.signal), { ok: true, status: 200, json: async () => body }) });
    await ctx2.ld.start({ token: "tok", sender: SENDER });
    assert.equal(seen.at(-1), undefined);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
});

test("start: odd verify answers and sender shapes", async () => {
  // no session_id in the answer
  let ctx = rig({ verify: { ok: true, state: "active" } });
  assert.equal((await ctx.ld.start({ token: "t", sender: SENDER })).ok, false);
  // origin from sender.url when the sender has no origin; tab url falls back to sender.url; action/strikes defaults
  const sender = { url: "http://localhost:8787/t", tab: { id: 7, windowId: 1, url: "" } };
  ctx = rig({ verify: { ok: true, session_id: "sess-1", state: "active", allowed_origin: "http://localhost:8787" }, sender });
  const r = await ctx.ld.start({ token: "t", sender });
  assert.equal(r.ok, true);
  assert.equal(ctx.ld.state.test_url, "http://localhost:8787/t");
  assert.equal(ctx.ld.state.action, "none");
  assert.equal(ctx.ld.state.strikes, 0);
  assert.equal(ctx.ld.state.client_key, null);
  assert.equal(ctx.ld.state.policy, null);
  // starting again with the same token is idempotent, another token is refused
  assert.equal((await ctx.ld.start({ token: "t", sender })).ok, true);
  assert.equal((await ctx.ld.start({ token: "other", sender })).error, "lockdown already active");
  // no server origin pinned: any page origin is accepted (the answer simply has no allowed_origin)
  ctx = rig({ verify: { ok: true, session_id: "sess-2", state: "active" } });
  assert.equal((await ctx.ld.start({ token: "t", sender: SENDER })).ok, true);
});

test("start: beginRecording failing resets the lockdown (no half-active state, key dropped) and rethrows", async () => {
  const ctx = rig({ reject: ["beginRecording"] });
  await assert.rejects(ctx.ld.start({ token: "tok", sender: SENDER }), /beginRecording rejected/);
  assert.equal(ctx.ld.isActive(), false);
  assert.equal(ctx.ld.state.client_key, null);
  assert.equal(ctx.ld.state.token, null);
});

test("start: the client key is set before recording begins (first batches are authenticated)", async () => {
  const ctx = rig();
  let ld;
  let seen = null;
  ctx.deps.beginRecording = async () => { seen = ld.state.client_key; };
  ld = createLockdown(ctx.deps);
  await ld.start({ token: "tok", sender: SENDER });
  assert.equal(seen, "K1");
});

test("start survives every rejecting Chrome API (windows.get, tabs.query, windows.getAll, remove, update, display, management)", async () => {
  const ctx = rig({
    reject: ["windows.get", "tabs.query", "windows.getAll", "windows.update", "display.getInfo", "management.getAll"],
  });
  const r = await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.equal(r.ok, true);
  assert.equal(ctx.ld.state.prev_window_state, "normal");
  assert.ok(types(ctx).includes("lockdown_start"));
  // with the lists readable but each removal rejecting, the block is still reported
  const ctx2 = rig({ reject: ["tabs.remove", "windows.remove"], tabs: [{ id: 8, url: "https://a.com/x" }, { id: 9, pendingUrl: "https://b.com/y" }, { id: 10, url: "not a url" }, { id: 11 }], windows: [{ id: 2 }] });
  await ctx2.ld.start({ token: "tok", sender: SENDER });
  const closed = ctx2.events.find((e) => e.type === "pre_lockdown_closed");
  assert.deepEqual([closed.payload.tabs, closed.payload.windows, closed.payload.hosts], [4, 1, ["a.com", "b.com"]]);
});

test("a recording failure inside the display / extension checks does not fail the start", async () => {
  const record = async (type) => {
    if (type === "multi_display" || type === "extension_flagged") throw new Error("disk full");
  };
  const ctx = rig({ record, displays: [{ id: "a" }, { id: "b" }], extensions: [{ id: "e", name: "ChatGPT", enabled: true, permissions: [] }] });
  assert.equal((await ctx.ld.start({ token: "tok", sender: SENDER })).ok, true);
  await ctx.ld.onExtensionChanged(); // swallowed as well
});

test("displays: the notice is cleared once a single display is left; a second display is flagged on change", async () => {
  let displays = [{ id: "a" }, { id: "b", mirroringSourceId: "a" }];
  const ctx = rig();
  ctx.chrome.system.display.getInfo = async () => displays;
  await go(ctx);
  await ctx.ld.onDisplayChanged();
  assert.match(ctx.ld.state.notice, /2 displays/);
  assert.equal(ctx.events.find((e) => e.type === "multi_display").payload.mirroring, true);
  displays = [{ id: "a" }];
  await ctx.ld.onDisplayChanged();
  assert.equal(ctx.ld.state.notice, "");
  displays = null; // unreadable: leaves the notice alone (empty already)
  await ctx.ld.onDisplayChanged();
  assert.equal(ctx.ld.state.notice, "");
});

test("inactive controller: every handler is a no-op", async () => {
  const ctx = rig();
  const l = ctx.ld;
  assert.equal(await l.heartbeat(), null);
  assert.deepEqual(await l.end({ token: "x" }), { ok: false, error: "no active lockdown" });
  await l.applyDecision({ state: "ended" });
  await l.onPermissionsRemoved({ origins: ["<all_urls>"] });
  await l.onExtensionChanged();
  await l.onDisplayChanged();
  await l.onTabReplaced(1, 2);
  await l.onTabRemoved(7);
  await l.onFocusChanged(-1);
  await l.pullBack();
  await l.checkFocusGrace();
  await l.onTabActivated({ tabId: 1 });
  await l.onTabCreated({ id: 3 });
  await l.onWindowCreated({ id: 3 });
  await l.onBeforeNavigate({ frameId: 0, tabId: 7, url: "https://x/" });
  await l.onNavCommitted({ frameId: 0, tabId: 7, url: "https://x/" });
  await l.onBoundsChanged({ id: 1, state: "normal" });
  assert.deepEqual(await l.onPageSignal("shortcut_blocked", {}, { tab: { id: 7 } }), { ok: false });
  assert.deepEqual(await l.onPageReport({ kind: "keyboard_lock", ok: true }, { tab: { id: 7 }, origin: "x" }), { ok: false });
  await l.relay();
  assert.equal(ctx.events.length, 0);
  assert.equal(ctx.calls.length, 0);
  // init with nothing stored, and with an inactive stored record
  assert.equal(await l.init(), false);
  ctx.setStored({ active: false });
  assert.equal(await l.init(), false);
});

test("end: a failing server answer is reported with its status or message", async () => {
  const ctx = rig();
  await go(ctx);
  ctx.responses["/lockdown/end"] = { ok: false };
  assert.equal((await ctx.ld.end({ token: "tok" })).error, "end failed (401)");
  ctx.responses["/lockdown/end"] = { ok: false, error: "nope" };
  assert.equal((await ctx.ld.end({ token: "tok" })).error, "nope");
  assert.equal(ctx.ld.isActive(), true); // a failed end never unlocks
});

test("applyDecision: partial answers keep the previous values; non-finite strikes are ignored", async () => {
  const ctx = rig();
  await go(ctx);
  await ctx.ld.applyDecision({ state: "hold", strikes: 2, action: "hold", message: "wait" });
  await ctx.ld.applyDecision({ strikes: "many" });
  const s = ctx.ld.state;
  assert.deepEqual([s.server_state, s.strikes, s.action, s.message], ["hold", 2, "hold", ""]);
  await ctx.ld.applyDecision({ decision: "resume" });
  assert.equal(ctx.ld.state.action, "resume");
  await ctx.ld.applyDecision(null);
});

test("two final decisions at once unlock only once", async () => {
  const ctx = rig();
  await go(ctx);
  await Promise.all([ctx.ld.applyDecision({ state: "ended" }), ctx.ld.applyDecision({ state: "terminated_pending_review" })]);
  assert.equal(types(ctx).filter((t) => t === "lockdown_end").length, 1);
  assert.equal(ctx.ld.isActive(), false);
  // unlock restores the window state even when windows.update rejects, and releases keep-awake
  const c2 = rig({ reject: ["windows.update"] });
  await go(c2);
  await c2.ld.applyDecision({ state: "ended" });
  assert.equal(c2.ld.isActive(), false);
});

test("relay: a test tab that cannot be messaged does not break the decision", async () => {
  const ctx = rig({ reject: ["tabs.sendMessage"] });
  await go(ctx);
  await ctx.ld.applyDecision({ state: "hold", strikes: 1, action: "hold", message: "m" });
  assert.equal(ctx.ld.state.action, "hold");
});

test("heartbeat: local failures do not stop the beat (warn only)", async () => {
  let failRecord = false;
  const ctx = rig({ record: async (type, p) => { if (failRecord) throw new Error("storage full"); ctxEvents.push({ type, p }); }, windowInfo: () => ({ state: "normal", width: 1, height: 1 }) });
  const ctxEvents = [];
  await ctx.ld.start({ token: "tok", sender: SENDER });
  ctx.requests.length = 0;
  failRecord = true;
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    const r = await ctx.ld.heartbeat(); // checkFullscreen -> record rejects; the beat is still posted
    assert.equal(r.ok, true);
    assert.equal(ctx.requests.filter((q) => q.p === "/lockdown/heartbeat").length, 1);
    assert.ok(warns.some((w) => w.includes("lockdown check failed")));
  } finally {
    console.warn = realWarn;
  }
});

test("heartbeat: overlapping calls (interval + alarm) post one beat", async () => {
  const ctx = rig();
  await go(ctx);
  const [a, b] = await Promise.all([ctx.ld.heartbeat(), ctx.ld.heartbeat()]);
  assert.deepEqual([a.ok, b.skipped], [true, "in-flight"]);
  assert.equal(ctx.requests.filter((q) => q.p === "/lockdown/heartbeat").length, 1);
  // and the next sequential beat goes out again
  assert.equal((await ctx.ld.heartbeat()).ok, true);
});

test("heartbeat: displays are sent only when readable; a failing server counts failures and returns the status", async () => {
  const ctx = rig({ getInfo: async () => undefined });
  await go(ctx);
  await ctx.ld.heartbeat();
  assert.equal("displays" in ctx.requests.at(-1).body, false);
  ctx.chrome.system.display.getInfo = async () => { throw new Error("x"); };
  await ctx.ld.heartbeat();
  assert.equal("displays" in ctx.requests.at(-1).body, false);
  ctx.responses["/lockdown/heartbeat"] = { ok: false };
  const r = await ctx.ld.heartbeat();
  assert.deepEqual(r, { ok: false, status: 401 });
  assert.equal(ctx.ld.state.hb_failures, 1);
});

test("page integrity: a rejecting zoom / window lookup, a lost test tab, viewport without numbers", async () => {
  const ctx = rig({ reject: ["tabs.getZoom"], viewport: { ok: true } });
  await go(ctx);
  await ctx.ld.checkPageIntegrity(); // zoom falls back to 1; viewport w/h missing -> no panel check
  assert.equal(types(ctx).length, 0);
  ctx.chrome.windows.get = async () => { throw new Error("gone"); };
  await ctx.ld.checkPageIntegrity(); // window unreadable: skipped
  assert.equal(types(ctx).length, 0);
  // tab gone: checkTestTab reports it, integrity check then skips
  ctx.chrome.tabs.get = async () => { throw new Error("no tab"); };
  await ctx.ld.heartbeat();
  assert.deepEqual(types(ctx), ["test_tab_closed"]);
  assert.equal(ctx.ld.state.test_tab_id, null);
  await ctx.ld.checkPageIntegrity();
  assert.equal(types(ctx).length, 1);
});

test("page integrity: chrome.permissions unavailable or rejecting leaves site access unjudged", async () => {
  const ctx = rig({ reject: ["permissions.contains"] });
  await go(ctx);
  await ctx.ld.checkPageIntegrity();
  assert.equal(types(ctx).includes("site_access_removed"), false);
  const bare = rig({ bare: true });
  await go(bare);
  await bare.ld.checkPageIntegrity();
  assert.equal(types(bare).includes("site_access_removed"), false);
});

test("panel check: confirmed after CONFIRM_BEATS, once per episode, re-armed when the page is whole again", async () => {
  let w = 1000;
  const ctx = rig({ viewport: { ok: true, w: 1440, h: 900 } });
  ctx.chrome.tabs.sendMessage = async () => ({ ok: true, w, h: 900 });
  await go(ctx);
  for (let i = 0; i < CONFIRM_BEATS - 1; i++) await ctx.ld.checkPageIntegrity();
  assert.equal(types(ctx).length, 0);
  await ctx.ld.checkPageIntegrity();
  assert.equal(types(ctx).filter((t) => t === "panel_open").length, 1);
  await ctx.ld.checkPageIntegrity(); // same episode: no second strike
  assert.equal(types(ctx).filter((t) => t === "panel_open").length, 1);
  w = 1440;
  await ctx.ld.checkPageIntegrity(); // closed again
  w = 1000;
  for (let i = 0; i < CONFIRM_BEATS; i++) await ctx.ld.checkPageIntegrity();
  assert.equal(types(ctx).filter((t) => t === "panel_open").length, 2);
  // a window that is not fullscreen is not judged
  ctx.chrome.windows.get = async (id) => ({ id, state: "normal", width: 1440, height: 900 });
  await ctx.ld.checkPageIntegrity();
});

test("site access: event for another origin or an already-struck episode is ignored; heartbeat re-arms", async () => {
  const ctx = rig();
  await go(ctx);
  await ctx.ld.onPermissionsRemoved({ origins: ["https://other.example/*"] });
  await ctx.ld.onPermissionsRemoved({});
  await ctx.ld.onPermissionsRemoved(undefined);
  assert.equal(types(ctx).length, 0);
  await ctx.ld.onPermissionsRemoved({ origins: ["*://*/*"] });
  await ctx.ld.onPermissionsRemoved({ origins: ["<all_urls>"] }); // same episode
  assert.equal(types(ctx).filter((t) => t === "site_access_removed").length, 1);
  ctx.chrome.permissions.contains = async () => true;
  await ctx.ld.checkPageIntegrity();
  assert.equal(ctx.ld.state.access_struck, false);
  ctx.chrome.permissions.contains = async () => false;
  await ctx.ld.checkPageIntegrity();
  await ctx.ld.checkPageIntegrity();
  assert.equal(types(ctx).filter((t) => t === "site_access_removed").length, 2);
});

test("onExtensionChanged only audits when the policy asks for it", async () => {
  const ctx = rig({ verify: { ...VERIFY, policy: { audit_extensions: false } }, extensions: [{ id: "e", name: "ChatGPT", enabled: true }] });
  await go(ctx);
  await ctx.ld.onExtensionChanged();
  assert.equal(types(ctx).length, 0);
});

test("test tab replaced (discard / prerender): the id is carried over, other tabs are ignored", async () => {
  const ctx = rig();
  await go(ctx);
  await ctx.ld.onTabReplaced(70, 99); // not the test tab
  assert.equal(ctx.ld.state.test_tab_id, 7);
  await ctx.ld.onTabReplaced(70, 7);
  assert.equal(ctx.ld.state.test_tab_id, 70);
  assert.equal(ctx.stored().test_tab_id, 70);
  await ctx.ld.onTabRemoved(7); // the old id is gone: not a loss of the test tab
  assert.equal(ctx.ld.state.test_tab_id, 70);
  assert.equal(types(ctx).length, 0);
});

test("tabs: adoption with rejecting Chrome calls, pending urls, restore burst after adoption", async () => {
  const ctx = rig({ reject: ["tabs.update", "windows.update", "tabs.remove"] });
  await go(ctx);
  await ctx.ld.onTabRemoved(7);
  assert.equal(ctx.ld.state.test_tab_id, null);
  await ctx.ld.onTabCreated({ id: 20, windowId: 3, pendingUrl: "https://elsewhere.example/" }); // adopted, sent to the test url (rejects quietly)
  assert.equal(ctx.ld.state.test_tab_id, 20);
  assert.equal(ctx.events.at(-1).payload.url_was_test, false);
  // a tab without any url
  const c2 = rig();
  await go(c2);
  await c2.ld.onTabRemoved(7);
  await c2.ld.onTabCreated({ id: 21, windowId: 1 });
  assert.equal(c2.events.at(-1).payload.url_was_test, false);
  // restore burst: tabs right after adoption are closed with no strike, url from pendingUrl or empty
  await c2.ld.onTabCreated({ id: 22, windowId: 1, pendingUrl: "https://a.example/" });
  await c2.ld.onTabCreated({ id: 23, windowId: 1 });
  const restores = c2.events.filter((e) => e.type === "tab_blocked");
  assert.deepEqual(restores.map((e) => [e.payload.no_strike, e.payload.restore, e.payload.url]), [[true, true, "https://a.example/"], [true, true, ""]]);
  c2.advance(ADOPT_GRACE_MS + 1);
  await c2.ld.onTabCreated({ id: 24, windowId: 1 });
  await c2.ld.onTabCreated({ id: 25, windowId: 1, url: "https://b.example/" });
  const real = c2.events.filter((e) => e.type === "tab_blocked").slice(2);
  assert.deepEqual(real.map((e) => [e.payload.no_strike, e.payload.url]), [[undefined, ""], [undefined, "https://b.example/"]]); // each is its own action
});

test("window created: while the test tab is missing it is left for adoption; its first tab and the window are one strike", async () => {
  const ctx = rig();
  await go(ctx);
  await ctx.ld.onTabRemoved(7);
  await ctx.ld.onWindowCreated({ id: 5, type: "normal" }); // may bring the test tab back
  assert.equal(ctx.calls.some((c) => c[0] === "windows.remove"), false);
  const c2 = rig({ reject: ["windows.remove"] });
  await go(c2);
  await c2.ld.onWindowCreated({ id: 6, type: "popup" });
  assert.equal(c2.events[0].payload.type, "popup");
  assert.equal(c2.events[0].payload.no_strike, undefined);
});

test("navigation: rejecting tab updates still report; the revert cap holds; subframes and chrome-error pages are ignored", async () => {
  const ctx = rig({ reject: ["tabs.update"] });
  await go(ctx);
  await ctx.ld.onBeforeNavigate({ frameId: 1, tabId: 7, url: "https://evil/" });
  await ctx.ld.onBeforeNavigate({ frameId: 0, tabId: 8, url: "https://evil/" });
  await ctx.ld.onBeforeNavigate({ frameId: 0, tabId: 7, url: "https://evil/" });
  assert.deepEqual(types(ctx), ["nav_blocked"]);
  await ctx.ld.onBeforeNavigate({ frameId: 0, tabId: 7, url: "not a url" });
  assert.equal(types(ctx).length, 2);
  await ctx.ld.onNavCommitted({ frameId: 0, tabId: 7, url: "chrome-error://chromewebdata/" });
  for (let i = 0; i < 7; i++) await ctx.ld.onNavCommitted({ frameId: 0, tabId: 7, url: "https://evil/" });
  assert.equal(ctx.calls.filter((c) => c[0] === "tabs.update").length, 2 + 5); // 2 from onBeforeNavigate + MAX_REVERT_ATTEMPTS
  await ctx.ld.onNavCommitted({ frameId: 0, tabId: 7, url: "http://localhost:8787/ok" });
  assert.equal(ctx.ld.state.revert_attempts, 0);
  await ctx.ld.onNavCommitted(undefined);
});

test("fullscreen: split screen on a dedup'd exit, minimized restore, rejecting window calls", async () => {
  let info = { state: "fullscreen", left: 0, top: 0, width: 700, height: 900 };
  const ctx = rig({ windowInfo: () => info, reject: ["windows.update"], displays: [{ id: "d", bounds: { left: 0, top: 0, width: 1440, height: 900 } }] });
  await go(ctx);
  await ctx.ld.onBoundsChanged({ id: 1, ...info });
  await ctx.ld.onBoundsChanged({ id: 1, ...info }); // second one inside the dedup window: logged, no strike
  const exits = ctx.events.filter((e) => e.type === "fullscreen_exit");
  assert.deepEqual(exits.map((e) => [e.payload.state, e.payload.no_strike]), [["split_screen", undefined], ["split_screen", true]]);
  // display list unreadable or with no bounds: not split
  ctx.chrome.system.display.getInfo = async () => undefined;
  await ctx.ld.onBoundsChanged({ id: 1, ...info });
  assert.equal(ctx.events.filter((e) => e.type === "fullscreen_exit").length, 2);
  ctx.chrome.system.display.getInfo = async () => [{ id: "x" }];
  await ctx.ld.onBoundsChanged({ id: 1, ...info });
  assert.equal(ctx.events.filter((e) => e.type === "fullscreen_exit").length, 2);
  // window with no left/top (treated as 0), centre outside every display -> first display
  ctx.chrome.system.display.getInfo = async () => [{ id: "a", bounds: { left: 5000, top: 0, width: 1440, height: 900 } }];
  await ctx.ld.onBoundsChanged({ id: 1, state: "fullscreen", width: 700, height: 900 });
  assert.equal(ctx.events.filter((e) => e.type === "fullscreen_exit").length, 3);
  await ctx.ld.onBoundsChanged({ id: 1, state: "fullscreen" }); // no size: not judged
  await ctx.ld.onBoundsChanged({ id: 99, state: "normal" }); // another window
  await ctx.ld.onBoundsChanged(undefined);
});

test("pullBack: restores a minimized / split window, a failing focus call keeps retrying", async () => {
  let info = { state: "minimized", width: 1440, height: 900 };
  const ctx = rig({ windowInfo: () => info, reject: ["windows.update", "tabs.update"] });
  await go(ctx);
  await ctx.ld.onFocusChanged(-1);
  const pull = ctx.timers.at(0);
  assert.equal(pull.ms, 0);
  await pull.fn();
  assert.ok(types(ctx).includes("fullscreen_exit"));
  assert.equal(ctx.ld.state.refocus_attempts, 1);
  info = { state: "fullscreen", left: 0, top: 0, width: 500, height: 900 };
  ctx.chrome.system.display.getInfo = async () => [{ id: "d", bounds: { left: 0, top: 0, width: 1440, height: 900 } }];
  await ctx.ld.pullBack();
  // still the same exit episode (fullscreen was never seen again): the poll restores the window but logs nothing
  assert.equal(ctx.events.filter((e) => e.payload.state === "split_screen").length, 0);
  assert.equal(ctx.events.filter((e) => e.type === "fullscreen_exit").length, 1);
  // a Chrome bounds event is a user action and is always logged
  await ctx.ld.onBoundsChanged({ id: 1, ...info });
  assert.equal(ctx.events.filter((e) => e.payload.state === "split_screen").length, 1);
  // window lookup failing: just refocus
  ctx.chrome.windows.get = async () => { throw new Error("x"); };
  await ctx.ld.pullBack();
  // policy off: no pull back
  const off = rig({ verify: { ...VERIFY, policy: { refocus_on_blur: false } } });
  await go(off);
  await off.ld.onFocusChanged(-1);
  await off.ld.pullBack();
  assert.equal(off.ld.state.refocus_attempts ?? 0, 0);
  // the test tab is gone: only the window is refocused
  const gone = rig();
  await go(gone);
  await gone.ld.onFocusChanged(-1);
  await gone.ld.onTabRemoved(7);
  gone.calls.length = 0;
  await gone.ld.pullBack();
  assert.equal(gone.calls.some((c) => c[0] === "tabs.update"), false);
});

test("focus: the grace timer strikes once; returning cancels; a missing refocus count logs nothing", async () => {
  const ctx = rig({ verify: { ...VERIFY, policy: { refocus_on_blur: false } } });
  await go(ctx);
  await ctx.ld.onFocusChanged(-1);
  assert.equal(ctx.timers.length, 1); // grace timer only
  ctx.advance(3500);
  await ctx.timers[0].fn();
  assert.deepEqual(types(ctx), ["focus_lost"]);
  await ctx.ld.checkFocusGrace(); // already struck
  assert.equal(types(ctx).length, 1);
  await ctx.ld.onFocusChanged(1);
  assert.equal(types(ctx).includes("focus_pulled_back"), false);
  await ctx.ld.onFocusChanged(1); // returning while not away: nothing
  await ctx.ld.onFocusChanged(-1);
  await ctx.ld.onFocusChanged(-1); // already away: the start time is kept
});

test("page signals: strict validation of everything the page world can send", async () => {
  const ctx = rig();
  await go(ctx);
  const tab = { tab: { id: 7 } };
  const sig = (kind, data, sender = tab) => ctx.ld.onPageSignal(kind, data, sender);
  assert.equal((await sig("shortcut_blocked", { combo: "Cmd+c", source: "key" })).ok, true);
  for (const bad of [{ combo: 5, source: "key" }, { combo: "Cmd+c", source: "evil" }, { combo: "x".repeat(50), source: "key" }, { combo: "<script>", source: "key" }, null, undefined]) assert.equal((await sig("shortcut_blocked", bad)).ok, false);
  assert.equal((await sig("devtools_open", { via: "size" })).ok, true);
  assert.equal((await sig("devtools_open", { via: "console" })).ok, false);
  assert.equal((await sig("devtools_open", undefined)).ok, false);
  assert.equal((await sig("page_fullscreen_exit", {})).ok, true);
  assert.equal((await sig("unknown", {})).ok, false);
  assert.equal((await sig("shortcut_blocked", { combo: "Cmd+c", source: "key" }, { tab: { id: 9 } })).ok, false); // another tab
  assert.equal((await sig("shortcut_blocked", { combo: "Cmd+c", source: "key" }, null)).ok, false);
  assert.equal(ctx.ld.state.shortcut_count, 1);
});

test("page report: origin must be the test origin; error text is sanitized and capped", async () => {
  const ctx = rig();
  await go(ctx);
  const rep = (msg, sender) => ctx.ld.onPageReport(msg, sender);
  const ok = { tab: { id: 7 }, origin: "http://localhost:8787" };
  assert.equal((await rep({ kind: "keyboard_lock", ok: false, error: "<b>Denied</b>: " + "x".repeat(200), fullscreen: true }, ok)).ok, true);
  assert.equal((await rep({ kind: "keyboard_lock", ok: true, error: 5 }, ok)).ok, true);
  const e = ctx.events.filter((x) => x.type === "keyboard_lock_status");
  assert.equal(e[0].payload.error.length, 80);
  assert.ok(!/[<>]/.test(e[0].payload.error));
  assert.deepEqual([e[1].payload.error, e[1].payload.fullscreen], ["", false]);
  assert.equal((await rep({ kind: "keyboard_lock", ok: true }, { tab: { id: 7 } })).ok, false); // sender without origin
  assert.equal((await rep({ kind: "other", ok: true }, ok)).ok, false);
  assert.equal((await rep({ kind: "keyboard_lock", ok: "yes" }, ok)).ok, false);
  assert.equal((await rep(undefined, ok)).ok, false);
  assert.equal((await rep({ kind: "keyboard_lock", ok: true }, undefined)).ok, false);
});

test("shortcut log is capped but the counter keeps counting", async () => {
  const ctx = rig();
  await go(ctx);
  for (let i = 0; i < 503; i++) await ctx.ld.onPageSignal("shortcut_blocked", { combo: "Cmd+c", source: "key" }, { tab: { id: 7 } });
  assert.equal(ctx.events.length, 500);
  assert.equal(ctx.ld.state.shortcut_count, 503);
});

test("init: a stored active lockdown with a gone tab is reported and keep-awake is requested; a live tab is kept", async () => {
  const ctx = rig();
  await go(ctx);
  const saved = ctx.stored();
  const ctx2 = rig();
  ctx2.setStored(saved);
  ctx2.chrome.tabs.get = async () => { throw new Error("gone"); };
  assert.equal(await ctx2.ld.init(), true);
  assert.equal(ctx2.ld.state.test_tab_id, null);
  assert.ok(ctx2.calls.some((c) => c[0] === "keepAwake"));
  const ctx3 = rig();
  ctx3.setStored(saved);
  assert.equal(await ctx3.ld.init(), true);
  assert.equal(ctx3.ld.state.test_tab_id, 7);
  // checkTestTab rejecting (record failing) does not break init
  const ctx4 = rig({ record: async () => { throw new Error("x"); } });
  ctx4.setStored(saved);
  ctx4.chrome.tabs.get = async () => { throw new Error("gone"); };
  assert.equal(await ctx4.ld.init(), true);
});

test("start refused for a sender that has a tab but no origin or url", async () => {
  const ctx = rig();
  assert.equal((await ctx.ld.start({ token: "t", sender: { tab: { id: 7, windowId: 1 } } })).ok, false);
});

test("Chrome lists that resolve to nothing (undefined) are treated as empty", async () => {
  const ctx = rig();
  ctx.chrome.tabs.query = async () => undefined;
  ctx.chrome.windows.getAll = async () => undefined;
  assert.equal((await ctx.ld.start({ token: "t", sender: SENDER })).ok, true);
  assert.equal(types(ctx).includes("pre_lockdown_closed"), false);
});

test("a rejecting sendMessage to the test tab counts as a missing guard; rejecting tab calls on foreign tabs still report", async () => {
  const ctx = rig({ reject: ["tabs.sendMessage", "tabs.update", "tabs.remove"] });
  await go(ctx);
  for (let i = 0; i < CONFIRM_BEATS; i++) await ctx.ld.checkPageIntegrity();
  assert.deepEqual(types(ctx), ["guard_missing"]);
  await ctx.ld.onTabActivated({ tabId: 50 });
  assert.equal(types(ctx).at(-1), "tab_switch");
  await ctx.ld.onTabCreated({ id: 51, windowId: 1, url: "https://x.example/" });
  assert.equal(types(ctx).at(-1), "tab_blocked");
});

test("pullBack with a stored state that has no attempt counter; timer callbacks swallow a failing record", async () => {
  const ctx = rig();
  await go(ctx);
  const saved = { ...ctx.stored(), focus_lost_at: ctx.deps.now() - 100 };
  delete saved.refocus_attempts;
  const failing = rig({ record: async (type) => { if (type === "fullscreen_exit" || type === "focus_lost") throw new Error("disk"); }, windowInfo: () => ({ state: "minimized", width: 1, height: 1 }) });
  failing.setStored(saved);
  await failing.ld.init();
  await assert.rejects(failing.ld.pullBack(), /disk/); // counter starts from undefined
  assert.equal(failing.ld.state.refocus_attempts, 1);
  // the scheduled callbacks never reject into the timer
  await failing.ld.onFocusChanged(-1);
  const callbacks = failing.timers.map((t) => t.fn);
  failing.advance(5000);
  for (const fn of callbacks) await fn();
  const again = failing.timers.at(-1);
  await again.fn();
});

test("the repeating pull-back timer swallows a failure of its own next round", async () => {
  let minimized = false;
  let fail = false;
  const ctx = rig({
    windowInfo: () => (minimized ? { state: "minimized", width: 1, height: 1 } : { state: "fullscreen", width: 1440, height: 900 }),
    record: async (type) => {
      if (fail && type === "fullscreen_exit") throw new Error("disk");
    },
  });
  await ctx.ld.start({ token: "tok", sender: SENDER });
  await ctx.ld.onFocusChanged(-1);
  await ctx.timers[0].fn(); // first round: schedules the next
  const next = ctx.timers.at(-1);
  assert.equal(next.ms, 250);
  minimized = true;
  fail = true;
  await next.fn(); // second round rejects inside; the timer callback must not
});

test("start refuses without Allow in Incognito (before the token is used); unknown access does not block", async () => {
  const off = rig();
  off.chrome.extension = { isAllowedIncognitoAccess: async () => false };
  assert.deepEqual(await off.ld.start({ token: "tok", sender: SENDER }), { ok: false, error: "incognito_access_required" });
  assert.equal(off.requests.length, 0);
  assert.equal(off.ld.isActive(), false);
  for (const fn of [async () => true, async () => { throw new Error("n/a"); }]) {
    const ok = rig();
    ok.chrome.extension = { isAllowedIncognitoAccess: fn };
    assert.equal((await ok.ld.start({ token: "tok", sender: SENDER })).ok, true);
  }
});

test("the heartbeat probe passes the tab zoom to the page", async () => {
  const ctx = rig();
  ctx.chrome.tabs.getZoom = async () => 1.5;
  await go(ctx);
  await ctx.ld.checkPageIntegrity();
  assert.equal(ctx.calls.find((c) => c[0] === "tabs.sendMessage" && c[2]?.type === "sb:viewport")[2].zoom, 1.5);
});

test("focus: switching to another Chrome window (e.g. a ChatGPT window left open) is away, pulled back and struck", async () => {
  const ctx = rig();
  await go(ctx); // test window id 1
  await ctx.ld.onFocusChanged(42); // another, pre-existing Chrome window
  assert.notEqual(ctx.ld.state.focus_lost_at, null);
  const pull = ctx.timers.find((t) => t.ms === 0);
  await pull.fn();
  assert.ok(ctx.calls.some((c) => c[0] === "windows.update" && c[1] === 1 && c[2]?.focused === true));
  ctx.advance(3500);
  await ctx.ld.checkFocusGrace();
  assert.ok(types(ctx).includes("focus_lost"));
  await ctx.ld.onFocusChanged(1); // back on the test window
  assert.equal(ctx.ld.state.focus_lost_at, null);
  assert.ok(types(ctx).includes("focus_pulled_back"));
});
