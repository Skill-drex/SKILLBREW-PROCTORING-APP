import test from "node:test";
import assert from "node:assert/strict";
import { createLockdown, FOCUS_GRACE_MS, MAX_SHORTCUT_EVENTS, FS_EXIT_DEDUP_MS, WINDOW_TAB_DEDUP_MS, MAX_REVERT_ATTEMPTS, CONFIRM_BEATS, ADOPT_GRACE_MS, PANEL_MIN_PX } from "../../src/engine/lib/lockdown.js";
import { auditExtensions } from "../../src/engine/lib/extaudit.js";

const SENDER = { origin: "http://localhost:8787", url: "http://localhost:8787/ext-test/lockdown-test.html", tab: { id: 7, windowId: 1, url: "http://localhost:8787/ext-test/lockdown-test.html" } };

function setup({ verify = { ok: true, session_id: "sess-1", state: "active", allowed_origin: "http://localhost:8787", strikes: 0, action: "none" }, displays = [{ id: "d1" }], extensions = [], windowInfo = null, otherTabs = [], otherWindows = [], viewport = () => ({ ok: true, w: 1440, h: 900 }), zoom = 1, siteAccess = true } = {}) {
  const goneTabs = new Set();
  const calls = [];
  const events = [];
  let clock = 1_000_000;
  const timers = [];
  let stored = null;
  const unlocked = [];
  const chrome = {
    windows: {
      WINDOW_ID_NONE: -1,
      get: async (id) => (windowInfo ? { id, ...windowInfo() } : { id, state: "maximized" }),
      update: async (id, info) => { calls.push(["windows.update", id, info]); },
      remove: async (id) => { calls.push(["windows.remove", id]); },
      getAll: async () => [{ id: 1 }, ...otherWindows],
    },
    tabs: {
      remove: async (id) => { calls.push(["tabs.remove", id]); },
      update: async (id, info) => { calls.push(["tabs.update", id, info]); },
      sendMessage: async (id, msg) => {
        calls.push(["tabs.sendMessage", id, msg]);
        return msg?.type === "sb:viewport" ? viewport() : undefined;
      },
      query: async () => [SENDER.tab, ...otherTabs],
      get: async (id) => { if (goneTabs.has(id)) throw new Error("No tab with id"); return { id }; },
      getZoom: async () => zoom,
    },
    permissions: { contains: async () => siteAccess },
    system: { display: { getInfo: async () => displays } },
    management: { getAll: async () => extensions },
    runtime: { id: "own-id" },
  };
  const requests = [];
  const responses = { "/lockdown/verify": verify, "/lockdown/heartbeat": { ok: true, state: "active", strikes: 0, action: "none", message: "" }, "/lockdown/end": { ok: true, state: "ended", strikes: 0, action: "ended", message: "Test ended." } };
  const fetchFn = async (url, init) => {
    const p = new URL(url).pathname;
    requests.push({ p, body: JSON.parse(init.body) });
    const body = responses[p];
    return { ok: body.ok !== false, status: body.ok === false ? 401 : 200, json: async () => body };
  };
  const ld = createLockdown({
    chrome,
    auditExtensions,
    record: async (type, payload) => { events.push({ type, payload }); },
    fetchFn,
    load: async () => stored,
    save: async (s) => { stored = structuredClone(s); },
    getBaseUrl: async () => "http://localhost:8787",
    beginRecording: async (sid) => { calls.push(["beginRecording", sid]); },
    onUnlocked: async (reason) => { unlocked.push(reason); },
    now: () => clock,
    timers: { set: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clear: () => {} },
  });
  return { ld, calls, events, requests, responses, timers, unlocked, goneTabs, advance: (ms) => (clock += ms), getStored: () => stored, setStored: (s) => (stored = s), mk: () => ld };
}
const types = (events) => events.map((e) => e.type);
const started = async (ctx) => { const r = await ctx.ld.start({ token: "tok", sender: SENDER }); ctx.calls.length = 0; ctx.events.length = 0; return r; };

test("start: verifies via the server, forces fullscreen, logs lockdown_start, records the test tab/origin", async () => {
  const ctx = setup();
  const r = await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.equal(r.ok, true);
  assert.equal(r.session_id, "sess-1");
  assert.deepEqual(ctx.requests[0], { p: "/lockdown/verify", body: { token: "tok" } });
  assert.ok(ctx.calls.some((c) => c[0] === "beginRecording" && c[1] === "sess-1"));
  assert.ok(ctx.calls.some((c) => c[0] === "windows.update" && c[1] === 1 && c[2].state === "fullscreen"));
  assert.ok(types(ctx.events).includes("lockdown_start"));
  assert.equal(ctx.ld.state.test_tab_id, 7);
  assert.equal(ctx.ld.state.allowed_origin, "http://localhost:8787");
  assert.equal(ctx.ld.state.prev_window_state, "maximized");
  assert.equal(ctx.getStored().active, true);
});
test("start is refused when the server rejects the token, the origin differs, or the session is final", async () => {
  for (const verify of [{ ok: false, error: "bad signature" }, { ok: true, session_id: "s", state: "active", allowed_origin: "http://localhost:9999" }, { ok: true, session_id: "s", state: "ended" }, { ok: true, session_id: "bad id", state: "active" }]) {
    const ctx = setup({ verify });
    const r = await ctx.ld.start({ token: "tok", sender: SENDER });
    assert.equal(r.ok, false, JSON.stringify(verify));
    assert.equal(ctx.ld.isActive(), false);
    assert.equal(ctx.calls.filter((c) => c[0] === "windows.update").length, 0);
  }
  const ctx = setup();
  assert.equal((await ctx.ld.start({ token: "t", sender: { origin: "http://localhost:8787" } })).ok, false); // not from a tab
});
test("start warns and logs multi_display when a second display is present", async () => {
  const ctx = setup({ displays: [{ id: "a" }, { id: "b" }] });
  await ctx.ld.start({ token: "tok", sender: SENDER });
  const e = ctx.events.find((x) => x.type === "multi_display");
  assert.equal(e.payload.count, 2);
  assert.match(ctx.ld.publicState().notice, /2 displays/);
  assert.ok(ctx.calls.some((c) => c[0] === "tabs.sendMessage" && /2 displays/.test(c[2].notice)));
});
test("handlers are no-ops while lockdown is inactive", async () => {
  const ctx = setup();
  await ctx.ld.onBoundsChanged({ id: 1, state: "normal" });
  await ctx.ld.onTabCreated({ id: 9, windowId: 1 });
  await ctx.ld.onWindowCreated({ id: 5 });
  await ctx.ld.onBeforeNavigate({ tabId: 7, frameId: 0, url: "https://evil.example/" });
  await ctx.ld.onFocusChanged(-1);
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.events.length, 0);
});

test("fullscreen exit: re-applies fullscreen and logs fullscreen_exit; other windows / fullscreen state ignored", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onBoundsChanged({ id: 1, state: "fullscreen" });
  await ctx.ld.onBoundsChanged({ id: 99, state: "normal" });
  assert.equal(ctx.events.length, 0);
  await ctx.ld.onBoundsChanged({ id: 1, state: "maximized" });
  assert.deepEqual(ctx.calls.filter((c) => c[0] === "windows.update"), [["windows.update", 1, { state: "fullscreen" }]]);
  assert.deepEqual(types(ctx.events), ["fullscreen_exit"]);
  assert.equal(ctx.events[0].payload.state, "maximized");
  assert.equal(ctx.events[0].payload.flagged, true);
});
test("heartbeat polls the window state as a backup for a missed bounds event", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.heartbeat(); // mocked windows.get reports "maximized"
  assert.deepEqual(types(ctx.events), ["fullscreen_exit"]);
});

test("new tab: closed immediately and logged as tab_blocked; the test tab itself is untouched", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onTabCreated({ id: 7, windowId: 1 });
  assert.equal(ctx.calls.length, 0);
  await ctx.ld.onTabCreated({ id: 12, windowId: 1, pendingUrl: "https://chat.example/" });
  assert.deepEqual(ctx.calls, [["tabs.remove", 12]]);
  assert.deepEqual(types(ctx.events), ["tab_blocked"]);
  assert.equal(ctx.events[0].payload.url, "https://chat.example/");
});
const strikes = (events) => events.filter((e) => e.payload?.flagged && e.payload.no_strike !== true).length;
test("Cmd+T: a tab in the existing window is one strike", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onTabCreated({ id: 12, windowId: 1, pendingUrl: "https://chat.example/" });
  assert.deepEqual(types(ctx.events), ["tab_blocked"]);
  assert.equal(strikes(ctx.events), 1);
});
test("Cmd+N / window.open, window reported first: one strike (the tab is logged with no_strike)", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onWindowCreated({ id: 5, type: "normal" });
  await ctx.ld.onTabCreated({ id: 20, windowId: 5 });
  assert.deepEqual(ctx.calls, [["windows.remove", 5], ["tabs.remove", 20]]);
  assert.deepEqual(types(ctx.events), ["window_blocked", "tab_blocked"]);
  assert.equal(ctx.events[1].payload.no_strike, true);
  assert.equal(strikes(ctx.events), 1);
});
test("Cmd+N / window.open, tab reported first (real Chrome order, CDP new tab): one strike (the window is logged with no_strike)", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onTabCreated({ id: 20, windowId: 5 });
  ctx.advance(WINDOW_TAB_DEDUP_MS - 1);
  await ctx.ld.onWindowCreated({ id: 5, type: "normal" });
  assert.deepEqual(types(ctx.events), ["tab_blocked", "window_blocked"]);
  assert.equal(ctx.events[1].payload.no_strike, true);
  assert.equal(strikes(ctx.events), 1);
});
test("opening a tab also drops fullscreen (CDP / headless): page exit + window exit + tab block = one strike, in either order", async () => {
  const sig = (ctx) => ctx.ld.onPageSignal("page_fullscreen_exit", {}, { tab: { id: 7 } });
  const a = setup(); await started(a);
  await sig(a);
  a.advance(15);
  await a.ld.onTabCreated({ id: 20, windowId: 1 });
  await a.ld.onBoundsChanged({ id: 1, state: "normal" });
  assert.deepEqual(types(a.events), ["page_fullscreen_exit", "tab_blocked", "fullscreen_exit"]);
  assert.equal(strikes(a.events), 1);
  const b = setup(); await started(b);
  await b.ld.onTabCreated({ id: 20, windowId: 1 });
  b.advance(15);
  await sig(b);
  await b.ld.onBoundsChanged({ id: 1, state: "normal" });
  assert.deepEqual(types(b.events), ["tab_blocked", "page_fullscreen_exit", "fullscreen_exit"]);
  assert.equal(strikes(b.events), 1);
  b.advance(WINDOW_TAB_DEDUP_MS + 1);
  await b.ld.onTabCreated({ id: 21, windowId: 1 }); // a second, separate Cmd+T is a second strike
  assert.equal(strikes(b.events), 2);
});
test("a window arriving long after an unrelated tab with the same id is still a strike; two separate actions are two strikes", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onTabCreated({ id: 20, windowId: 5 });
  ctx.advance(WINDOW_TAB_DEDUP_MS + 1);
  await ctx.ld.onWindowCreated({ id: 5, type: "normal" });
  await ctx.ld.onWindowCreated({ id: 6, type: "normal" });
  assert.equal(strikes(ctx.events), 3);
});
test("tab opened in a pre-existing foreign window is still reported", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onTabCreated({ id: 30, windowId: 2 });
  assert.deepEqual(types(ctx.events), ["tab_blocked"]);
});

test("navigation: off-origin main-frame navigation of the test tab is sent back and logged; same-origin and subframes pass", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onBeforeNavigate({ tabId: 7, frameId: 0, url: "http://localhost:8787/ext-test/other.html" });
  await ctx.ld.onBeforeNavigate({ tabId: 7, frameId: 3, url: "https://evil.example/" });
  await ctx.ld.onBeforeNavigate({ tabId: 8, frameId: 0, url: "https://evil.example/" });
  assert.equal(ctx.events.length, 0);
  await ctx.ld.onBeforeNavigate({ tabId: 7, frameId: 0, url: "https://chatgpt.com/" });
  assert.deepEqual(ctx.calls, [["tabs.update", 7, { url: "http://localhost:8787/ext-test/other.html" }]]); // last allowed URL
  assert.deepEqual(types(ctx.events), ["nav_blocked"]);
  assert.equal(ctx.events[0].payload.blocked_url, "https://chatgpt.com/");
  ctx.calls.length = 0;
  await ctx.ld.onBeforeNavigate({ tabId: 7, frameId: 0, url: "http://localhost:8788/" }); // different port = different origin
  assert.equal(ctx.calls.length, 1);
  await ctx.ld.onBeforeNavigate({ tabId: 7, frameId: 0, url: "not a url" });
  assert.equal(ctx.calls.length, 2);
});

test("focus lost: no strike if focus returns within the 3 s grace; one strike after it, once per episode", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onFocusChanged(-1);
  assert.equal(ctx.timers.at(-1).ms, FOCUS_GRACE_MS);
  ctx.advance(2000);
  await ctx.ld.onFocusChanged(1);
  ctx.advance(5000);
  await ctx.ld.checkFocusGrace();
  assert.equal(ctx.events.length, 0);

  await ctx.ld.onFocusChanged(-1);
  ctx.advance(2999);
  await ctx.ld.checkFocusGrace();
  assert.equal(ctx.events.length, 0);
  ctx.advance(1);
  await ctx.timers.at(-1).fn();
  await ctx.ld.checkFocusGrace();
  await ctx.ld.heartbeat();
  assert.equal(types(ctx.events).filter((t) => t === "focus_lost").length, 1);
  assert.equal(ctx.events[0].payload.grace_ms, 3000);
  // a new episode counts again
  await ctx.ld.onFocusChanged(1);
  await ctx.ld.onFocusChanged(-1);
  ctx.advance(3500);
  await ctx.ld.checkFocusGrace();
  assert.equal(types(ctx.events).filter((t) => t === "focus_lost").length, 2);
});

test("server decisions are relayed to the test tab; hold keeps the lock, terminate / ended unlock and restore the window", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.applyDecision({ state: "active", strikes: 1, decision: "warn", message: "warn!" });
  let msg = ctx.calls.filter((c) => c[0] === "tabs.sendMessage").at(-1);
  assert.equal(msg[1], 7);
  assert.deepEqual([msg[2].type, msg[2].action, msg[2].strikes, msg[2].message], ["sb:lockdown", "warn", 1, "warn!"]);
  await ctx.ld.applyDecision({ state: "hold", strikes: 3, decision: "hold", message: "hold" });
  assert.equal(ctx.ld.isActive(), true);
  assert.equal(ctx.ld.publicState().action, "hold");
  await ctx.ld.applyDecision({ state: "terminated_pending_review", strikes: 5, decision: "terminate", message: "bye" });
  assert.equal(ctx.ld.isActive(), false);
  assert.deepEqual(ctx.unlocked, ["terminated"]);
  assert.ok(ctx.calls.some((c) => c[0] === "windows.update" && c[2].state === "maximized"));
  assert.ok(types(ctx.events).includes("lockdown_end"));
  assert.equal(ctx.getStored().active, false);
  const last = ctx.calls.filter((c) => c[0] === "tabs.sendMessage").at(-1)[2];
  assert.deepEqual([last.active, last.state], [false, "terminated_pending_review"]);
});
test("suspended is relayed like hold (lock kept, message shown) and resumes without unlocking", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.applyDecision({ state: "suspended", strikes: 0, action: "suspended", message: "Your test is suspended" });
  assert.equal(ctx.ld.isActive(), true);
  assert.deepEqual(ctx.unlocked, []);
  const msg = ctx.calls.filter((c) => c[0] === "tabs.sendMessage").at(-1)[2];
  assert.deepEqual([msg.state, msg.action, msg.message], ["suspended", "suspended", "Your test is suspended"]);
  await ctx.ld.applyDecision({ state: "active", strikes: 0, action: "none", message: "" });
  assert.equal(ctx.ld.publicState().action, "none");
  assert.equal(ctx.ld.isActive(), true);
});
test("heartbeat applies the server decision; failures are counted and do not unlock", async () => {
  const ctx = setup(); await started(ctx);
  ctx.ld.state.window_id = 1;
  ctx.responses["/lockdown/heartbeat"] = { ok: true, state: "hold", strikes: 3, action: "hold", message: "hold" };
  await ctx.ld.heartbeat();
  assert.equal(ctx.ld.publicState().action, "hold");
  assert.deepEqual(ctx.requests.at(-1), { p: "/lockdown/heartbeat", body: { token: "tok", test_tab: true, displays: { count: 1, mirroring: false } } });
  ctx.responses["/lockdown/heartbeat"] = { ok: false };
  await ctx.ld.heartbeat();
  assert.equal(ctx.ld.state.hb_failures, 1);
  assert.equal(ctx.ld.isActive(), true);
});
test("end: only with the right token, goes through the server, and unlocks only after the server says ended", async () => {
  const ctx = setup(); await started(ctx);
  assert.equal((await ctx.ld.end({ token: "other" })).ok, false);
  assert.equal(ctx.ld.isActive(), true);
  const r = await ctx.ld.end({ token: "tok" });
  assert.equal(r.ok, true);
  assert.equal(ctx.requests.at(-1).p, "/lockdown/end");
  assert.equal(ctx.ld.isActive(), false);
  assert.deepEqual(ctx.unlocked, ["ended"]);
  // server refuses -> still locked
  const c2 = setup(); await started(c2);
  c2.responses["/lockdown/end"] = { ok: false, error: "nope" };
  assert.equal((await c2.ld.end({ token: "tok" })).ok, false);
  assert.equal(c2.ld.isActive(), true);
});

test("state survives a service-worker restart: a new controller loads the persisted lockdown and keeps enforcing", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onTabCreated({ id: 40, windowId: 1 }); // strike bookkeeping not needed; proves persistence only
  const stored = ctx.getStored();
  const ctx2 = setup();
  ctx2.setStored(stored);
  assert.equal(await ctx2.ld.init(), true);
  assert.equal(ctx2.ld.state.test_tab_id, 7);
  assert.equal(ctx2.ld.state.token, "tok");
  await ctx2.ld.onBoundsChanged({ id: 1, state: "normal" });
  assert.deepEqual(types(ctx2.events), ["fullscreen_exit"]);
  await ctx2.ld.onBeforeNavigate({ tabId: 7, frameId: 0, url: "https://evil.example/" });
  assert.ok(ctx2.calls.some((c) => c[0] === "tabs.update"));
  // a pending focus-loss survives too
  await ctx2.ld.onFocusChanged(-1);
  const ctx3 = setup(); ctx3.setStored(structuredClone(ctx2.getStored()));
  await ctx3.ld.init();
  ctx3.advance(0);
  assert.notEqual(ctx3.ld.state.focus_lost_at, null);
  assert.equal(setup().ld.isActive(), false);
});

// ---------- layer A: policy relay, page signals, extension audit ----------
const POLICY = { block_shortcuts: true, audit_extensions: true, extension_allow_ids: ["ok-ext"] };
const verifyWithPolicy = { ok: true, session_id: "sess-1", state: "active", allowed_origin: "http://localhost:8787", strikes: 0, action: "none", policy: POLICY };
const TAB = { tab: { id: 7 }, origin: "http://localhost:8787" };

test("the server policy is stored and relayed to the test tab", async () => {
  const t = setup({ verify: verifyWithPolicy });
  const r = await t.ld.start({ token: "tok", sender: SENDER });
  assert.deepEqual(r.policy, POLICY);
  const relayed = t.calls.find((c) => c[0] === "tabs.sendMessage")[2];
  assert.deepEqual(relayed.policy, POLICY);
});

test("shortcut_blocked from the test tab is recorded (combo only, validated, capped); other senders and junk are ignored", async () => {
  const t = setup({ verify: verifyWithPolicy });
  await t.ld.start({ token: "tok", sender: SENDER });
  assert.deepEqual(await t.ld.onPageSignal("shortcut_blocked", { combo: "Cmd+c", source: "key" }, TAB), { ok: true });
  assert.equal(t.events.at(-1).type, "shortcut_blocked");
  assert.deepEqual(t.events.at(-1).payload, { combo: "Cmd+c", source: "key", count: 1 });
  const before = t.events.length;
  for (const bad of [{ combo: "<script>alert(1)</script>", source: "key" }, { combo: "Cmd+c", source: "evil" }, { combo: 5, source: "key" }, null]) {
    assert.deepEqual(await t.ld.onPageSignal("shortcut_blocked", bad, TAB), { ok: false });
  }
  assert.deepEqual(await t.ld.onPageSignal("shortcut_blocked", { combo: "Cmd+c", source: "key" }, { tab: { id: 99 } }), { ok: false });
  assert.deepEqual(await t.ld.onPageSignal("unknown", {}, TAB), { ok: false });
  assert.equal(t.events.length, before);
  for (let i = 0; i < MAX_SHORTCUT_EVENTS + 5; i++) await t.ld.onPageSignal("shortcut_blocked", { combo: "Cmd+v", source: "key" }, TAB);
  assert.equal(t.events.filter((e) => e.type === "shortcut_blocked").length, MAX_SHORTCUT_EVENTS);
  assert.equal(t.ld.state.shortcut_count, MAX_SHORTCUT_EVENTS + 6);
});

test("devtools_open and page_fullscreen_exit are flagged events; ignored when not locked", async () => {
  const t = setup({ verify: verifyWithPolicy });
  assert.deepEqual(await t.ld.onPageSignal("devtools_open", { via: "size" }, TAB), { ok: false });
  await t.ld.start({ token: "tok", sender: SENDER });
  await t.ld.onPageSignal("devtools_open", { via: "debugger" }, TAB);
  await t.ld.onPageSignal("devtools_open", { via: "nope" }, TAB);
  await t.ld.onPageSignal("page_fullscreen_exit", {}, TAB);
  const got = t.events.filter((e) => ["devtools_open", "page_fullscreen_exit"].includes(e.type));
  assert.deepEqual(got.map((e) => [e.type, e.payload]), [["devtools_open", { flagged: true, via: "debugger" }], ["page_fullscreen_exit", { flagged: true }]]);
});

test("start audits other extensions: flags AI / remote / capture ones, skips allow-listed and own", async () => {
  const mk = (o) => ({ enabled: true, type: "extension", installType: "normal", permissions: [], ...o });
  const t = setup({ verify: verifyWithPolicy, extensions: [mk({ id: "own-id", name: "SkillBrew ChatGPT" }), mk({ id: "a", name: "ChatGPT Sidebar" }), mk({ id: "ok-ext", name: "Copilot" }), mk({ id: "b", name: "Cap", permissions: ["desktopCapture"] }), mk({ id: "c", name: "Dark mode" })] });
  await t.ld.start({ token: "tok", sender: SENDER });
  const flagged = t.events.filter((e) => e.type === "extension_flagged");
  assert.deepEqual(flagged.map((e) => e.payload.extension_id), ["a", "b"]);
  assert.ok(flagged.every((e) => e.payload.flagged === true));
  assert.deepEqual(flagged[0].payload.reasons, ["ai_assistant"]);
});

test("audit_extensions off in the policy: no extension events", async () => {
  const t = setup({ verify: { ...verifyWithPolicy, policy: { ...POLICY, audit_extensions: false } }, extensions: [{ id: "a", name: "ChatGPT", enabled: true, type: "extension", permissions: [] }] });
  await t.ld.start({ token: "tok", sender: SENDER });
  assert.equal(t.events.some((e) => e.type === "extension_flagged"), false);
});

test("keyboard_lock report from the test page itself is recorded; wrong origin / tab / shape rejected", async () => {
  const t = setup({ verify: verifyWithPolicy });
  await t.ld.start({ token: "tok", sender: SENDER });
  assert.deepEqual(await t.ld.onPageReport({ kind: "keyboard_lock", ok: false, fullscreen: true, error: "keyboard.lock: denied <x>" }, TAB), { ok: true });
  assert.deepEqual(t.events.at(-1), { type: "keyboard_lock_status", payload: { ok: false, error: "keyboard.lock: denied x", fullscreen: true } });
  assert.deepEqual(await t.ld.onPageReport({ kind: "keyboard_lock", ok: true }, { tab: { id: 7 }, origin: "http://evil.example" }), { ok: false });
  assert.deepEqual(await t.ld.onPageReport({ kind: "keyboard_lock", ok: "yes" }, TAB), { ok: false });
  assert.deepEqual(await t.ld.onPageReport({ kind: "other", ok: true }, TAB), { ok: false });
});

test("one user action ending window AND element fullscreen is one strike (second event carries no_strike); a later exit strikes again", async () => {
  const t = setup({ verify: verifyWithPolicy });
  await t.ld.start({ token: "tok", sender: SENDER });
  await t.ld.onBoundsChanged({ id: 1, state: "normal" });
  await t.ld.onPageSignal("page_fullscreen_exit", {}, TAB);
  const fs = () => t.events.filter((e) => e.type === "fullscreen_exit" || e.type === "page_fullscreen_exit");
  assert.deepEqual(fs().map((e) => e.payload.no_strike === true), [false, true]);
  t.advance(FS_EXIT_DEDUP_MS + 1);
  await t.ld.onPageSignal("page_fullscreen_exit", {}, TAB);
  assert.equal(fs().at(-1).payload.no_strike, undefined);
});

test("a foreign page that still commits in the test tab is sent back (bounded retries); allowed pages reset the counter", async () => {
  const t = setup({ verify: verifyWithPolicy });
  await t.ld.start({ token: "tok", sender: SENDER });
  const updates = () => t.calls.filter((c) => c[0] === "tabs.update");
  await t.ld.onNavCommitted({ tabId: 7, frameId: 0, url: "http://localhost:8787/ext-test/lockdown-test.html" });
  await t.ld.onNavCommitted({ tabId: 7, frameId: 1, url: "http://evil.example/" });
  await t.ld.onNavCommitted({ tabId: 99, frameId: 0, url: "http://evil.example/" });
  await t.ld.onNavCommitted({ tabId: 7, frameId: 0, url: "chrome-error://chromewebdata/" });
  assert.equal(updates().length, 0);
  for (let i = 0; i < MAX_REVERT_ATTEMPTS + 3; i++) await t.ld.onNavCommitted({ tabId: 7, frameId: 0, url: "http://127.0.0.1:8799/health" });
  assert.equal(updates().length, MAX_REVERT_ATTEMPTS);
  assert.deepEqual(updates()[0], ["tabs.update", 7, { url: SENDER.tab.url }]);
  await t.ld.onNavCommitted({ tabId: 7, frameId: 0, url: SENDER.tab.url });
  await t.ld.onNavCommitted({ tabId: 7, frameId: 0, url: "http://evil.example/" });
  assert.equal(updates().length, MAX_REVERT_ATTEMPTS + 1);
});

test("focus lost: the test window is pulled back every 250 ms until it has focus again", async () => {
  const { REFOCUS_MS } = await import("../../src/engine/lib/lockdown.js");
  const ctx = setup(); await started(ctx);
  await ctx.ld.onFocusChanged(-1);
  const pull = ctx.timers.find((t) => t.ms === 0);
  assert.ok(pull, "a pull-back is scheduled immediately");
  await pull.fn();
  assert.deepEqual(ctx.calls.find((c) => c[0] === "windows.update" && c[2].focused === true && !c[2].state), ["windows.update", 1, { focused: true }]);
  assert.deepEqual(ctx.calls.find((c) => c[0] === "tabs.update"), ["tabs.update", 7, { active: true }]);
  assert.equal(ctx.timers.at(-1).ms, REFOCUS_MS);
  await ctx.timers.at(-1).fn();
  assert.equal(ctx.calls.filter((c) => c[0] === "windows.update" && c[2].focused === true && !c[2].state).length, 2);
  ctx.advance(600);
  await ctx.ld.onFocusChanged(1);
  const back = ctx.events.find((e) => e.type === "focus_pulled_back");
  assert.equal(back.payload.attempts, 2);
  assert.equal(back.payload.away_ms, 600);
  const before = ctx.calls.length;
  await ctx.ld.pullBack();
  assert.equal(ctx.calls.length, before, "no pulling once focus is back");
});

test("split screen: a fullscreen window narrower than its display is forced back and counted as a fullscreen exit", async () => {
  const display = [{ id: "d1", bounds: { left: 0, top: 0, width: 1470, height: 956 } }];
  const ctx = setup({ displays: display }); await started(ctx);
  await ctx.ld.onBoundsChanged({ id: 1, state: "fullscreen", left: 0, top: 0, width: 1470, height: 956 });
  assert.equal(ctx.events.length, 0, "real fullscreen is fine");
  await ctx.ld.onBoundsChanged({ id: 1, state: "fullscreen", left: 0, top: 0, width: 733, height: 956 });
  assert.equal(ctx.events.at(-1).type, "fullscreen_exit");
  assert.equal(ctx.events.at(-1).payload.state, "split_screen");
  const updates = ctx.calls.filter((c) => c[0] === "windows.update").map((c) => c[2].state);
  assert.deepEqual(updates.slice(-2), ["normal", "fullscreen"]);
});

test("minimize: the pull-back restores a minimized test window to fullscreen and records it", async () => {
  let state = "fullscreen";
  const ctx = setup({ windowInfo: () => ({ state, left: 0, top: 0, width: 1470, height: 956 }), displays: [{ id: "d1", bounds: { left: 0, top: 0, width: 1470, height: 956 } }] });
  await started(ctx);
  state = "minimized";
  await ctx.ld.onFocusChanged(-1);
  await ctx.timers.find((t) => t.ms === 0).fn();
  assert.equal(ctx.events.find((e) => e.type === "fullscreen_exit").payload.state, "minimized");
  const states = ctx.calls.filter((c) => c[0] === "windows.update").map((c) => c[2].state).filter(Boolean);
  assert.deepEqual(states.slice(0, 2), ["normal", "fullscreen"]);
});

test("heartbeat reports a second screen and mirroring so the server can hold the sitting", async () => {
  const ctx = setup({ displays: [{ id: "d1" }, { id: "d2", mirroringSourceId: "d1" }] });
  await started(ctx);
  ctx.ld.state.window_id = 1;
  await ctx.ld.heartbeat();
  const hb = ctx.requests.filter((r) => r.p === "/lockdown/heartbeat").at(-1);
  assert.deepEqual(hb.body.displays, { count: 2, mirroring: true });
});

// ---------- hardening (audit 2026-11-20) ----------
const KEYED = { ok: true, session_id: "sess-1", state: "active", allowed_origin: "http://localhost:8787", strikes: 0, action: "none", client_key: "k-secret" };
const fsWin = () => ({ state: "fullscreen", width: 1440, height: 900, left: 0, top: 0 });

test("the client key from verify is kept and sent with every heartbeat and end, never relayed to the page", async () => {
  const ctx = setup({ verify: KEYED, windowInfo: fsWin }); await started(ctx);
  await ctx.ld.heartbeat();
  assert.equal(ctx.requests.at(-1).body.client_key, "k-secret");
  assert.equal(JSON.stringify(ctx.ld.publicState()).includes("k-secret"), false);
  await ctx.ld.end({ token: "tok" });
  assert.equal(ctx.requests.at(-1).body.client_key, "k-secret");
});

test("start closes every tab and window opened before the test, and logs which hosts", async () => {
  const ctx = setup({ otherTabs: [{ id: 21, windowId: 1, url: "https://chatgpt.com/c/1" }, { id: 22, windowId: 5, url: "chrome://extensions" }], otherWindows: [{ id: 5 }] });
  await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.ok(ctx.calls.some((c) => c[0] === "tabs.remove" && c[1] === 21));
  assert.ok(ctx.calls.some((c) => c[0] === "tabs.remove" && c[1] === 22));
  assert.ok(ctx.calls.some((c) => c[0] === "windows.remove" && c[1] === 5));
  assert.equal(ctx.calls.some((c) => c[0] === "tabs.remove" && c[1] === 7), false, "the test tab stays");
  const closed = ctx.events.find((e) => e.type === "pre_lockdown_closed");
  assert.deepEqual([closed.payload.tabs, closed.payload.windows], [2, 1]);
  assert.ok(closed.payload.hosts.includes("chatgpt.com"));
});

test("switching to another tab sends the candidate back and is a strike; a just-blocked tab is not a second one", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onTabActivated({ tabId: 30 });
  assert.ok(ctx.calls.some((c) => c[0] === "tabs.update" && c[1] === 7 && c[2].active === true));
  assert.equal(ctx.events.at(-1).type, "tab_switch");
  assert.equal(ctx.events.at(-1).payload.no_strike, undefined);
  ctx.advance(10_000);
  await ctx.ld.onTabCreated({ id: 31, windowId: 1 });
  await ctx.ld.onTabActivated({ tabId: 31 });
  assert.equal(ctx.events.at(-1).payload.no_strike, true);
  await ctx.ld.onTabActivated({ tabId: 7 });
  assert.equal(ctx.events.at(-1).type, "tab_switch", "activating the test tab itself logs nothing new");
});

test("closing the test tab holds the sitting; the next tab is adopted and sent to the test URL, restore burst without strikes", async () => {
  const ctx = setup({ windowInfo: fsWin }); await started(ctx);
  await ctx.ld.onTabRemoved(7);
  assert.equal(ctx.ld.state.test_tab_id, null);
  assert.equal(ctx.events.at(-1).type, "test_tab_closed");
  await ctx.ld.heartbeat();
  assert.equal(ctx.requests.at(-1).body.test_tab, false, "the server holds the sitting");
  await ctx.ld.onWindowCreated({ id: 9 });
  assert.equal(ctx.calls.some((c) => c[0] === "windows.remove" && c[1] === 9), false, "a window that may carry the test back is kept");
  await ctx.ld.onTabCreated({ id: 40, windowId: 9, pendingUrl: "chrome://newtab/" });
  assert.equal(ctx.ld.state.test_tab_id, 40);
  assert.equal(ctx.ld.state.window_id, 9);
  assert.ok(ctx.calls.some((c) => c[0] === "tabs.update" && c[1] === 40 && c[2].url === SENDER.tab.url));
  await ctx.ld.onTabCreated({ id: 41, windowId: 9, url: "https://news.example" });
  assert.ok(ctx.calls.some((c) => c[0] === "tabs.remove" && c[1] === 41));
  assert.equal(ctx.events.at(-1).payload.no_strike, true, "restored tabs within the grace are closed without strikes");
  ctx.advance(ADOPT_GRACE_MS + 1);
  await ctx.ld.onTabCreated({ id: 42, windowId: 9 });
  assert.equal(ctx.events.at(-1).payload.no_strike, undefined);
  await ctx.ld.heartbeat();
  assert.equal(ctx.requests.at(-1).body.test_tab, true);
});

test("a restart with a stale test tab id adopts the restored tab instead of closing it", async () => {
  const a = setup(); await started(a);
  const b = setup();
  b.setStored(a.getStored());
  b.goneTabs.add(7);
  await b.ld.init();
  assert.equal(b.ld.state.test_tab_id, null);
  await b.ld.onTabCreated({ id: 50, windowId: 2, url: SENDER.tab.url });
  assert.equal(b.ld.state.test_tab_id, 50);
  assert.equal(b.calls.some((c) => c[0] === "tabs.remove" && c[1] === 50), false);
});

test("a side panel, Gemini or docked DevTools shrinking the fullscreen page is one strike after two beats, zoom-aware", async () => {
  let view = { ok: true, w: 1440, h: 900 };
  const ctx = setup({ windowInfo: fsWin, viewport: () => view, zoom: 1 }); await started(ctx);
  await ctx.ld.heartbeat();
  assert.equal(ctx.events.some((e) => e.type === "panel_open"), false);
  view = { ok: true, w: 1440 - PANEL_MIN_PX - 200, h: 900 };
  for (let i = 0; i < CONFIRM_BEATS + 2; i++) await ctx.ld.heartbeat();
  assert.equal(ctx.events.filter((e) => e.type === "panel_open").length, 1, "once per episode");
  view = { ok: true, w: 1440, h: 900 };
  await ctx.ld.heartbeat();
  view = { ok: true, w: 1000, h: 900 };
  for (let i = 0; i < CONFIRM_BEATS; i++) await ctx.ld.heartbeat();
  assert.equal(ctx.events.filter((e) => e.type === "panel_open").length, 2, "a new episode is a new strike");
});

test("page zoom alone is not a panel", async () => {
  const ctx = setup({ windowInfo: fsWin, viewport: () => ({ ok: true, w: 1152, h: 720 }), zoom: 1.25 }); await started(ctx);
  for (let i = 0; i < 4; i++) await ctx.ld.heartbeat();
  assert.equal(ctx.events.some((e) => e.type === "panel_open"), false);
});

test("a guard that stops answering (site access off) is a strike; so is losing host access", async () => {
  const ctx = setup({ windowInfo: fsWin, viewport: () => null, siteAccess: false }); await started(ctx);
  for (let i = 0; i < CONFIRM_BEATS + 1; i++) await ctx.ld.heartbeat();
  assert.equal(ctx.events.filter((e) => e.type === "guard_missing").length, 1);
  assert.equal(ctx.events.filter((e) => e.type === "site_access_removed").length, 1);
  await ctx.ld.onPermissionsRemoved({ origins: ["http://localhost:8787/*"] });
  assert.equal(ctx.events.filter((e) => e.type === "site_access_removed").length, 1, "same episode, no second strike");
});

test("site access revoked by event is a strike; unrelated permission changes are not", async () => {
  const ctx = setup(); await started(ctx);
  await ctx.ld.onPermissionsRemoved({ origins: ["https://other.example/*"] });
  assert.equal(ctx.events.some((e) => e.type === "site_access_removed"), false);
  await ctx.ld.onPermissionsRemoved({ origins: ["<all_urls>"] });
  assert.equal(ctx.events.at(-1).type, "site_access_removed");
});

test("an extension enabled mid-test is audited", async () => {
  const extensions = [];
  const ctx = setup({ extensions }); await started(ctx);
  ctx.ld.state.policy = { audit_extensions: true };
  extensions.push({ id: "x1", name: "ChatGPT Sidebar", enabled: true, type: "extension", installType: "normal", permissions: [], hostPermissions: [] });
  await ctx.ld.onExtensionChanged();
  assert.ok(ctx.events.some((e) => e.type === "extension_flagged" && e.payload.name === "ChatGPT Sidebar"));
});

test("the sb:lockdown relay and pageState carry the test tab's zoom (null when unknown) so the page guard is compensated from the start", async () => {
  const ctx = setup({ zoom: 1.5 }); await started(ctx);
  await ctx.ld.applyDecision({ state: "active", strikes: 1, decision: "warn", message: "warn!" });
  const msg = ctx.calls.filter((c) => c[0] === "tabs.sendMessage" && c[2].type === "sb:lockdown").at(-1);
  assert.equal(msg[2].zoom, 1.5);
  assert.equal((await ctx.ld.pageState()).zoom, 1.5);
  assert.equal((await ctx.ld.pageState()).session_id, "sess-1");
  for (const bad of [0, NaN, null]) {
    const c2 = setup({ zoom: bad }); await started(c2);
    assert.equal((await c2.ld.pageState()).zoom, null, String(bad));
  }
  const none = setup();
  assert.equal((await none.ld.pageState()).zoom, null); // no test tab yet
});
