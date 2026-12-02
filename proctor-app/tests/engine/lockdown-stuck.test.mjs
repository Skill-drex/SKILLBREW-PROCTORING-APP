// Regression (2026-11-20, sitting enr-1376): the test page sent "start lockdown" twice at once. The second start
// replaced the first one's state, so the first finished locked with no token and no client key: every heartbeat was
// refused, the server suspended the sitting, and the extension closed every new Chrome window forever.
import test from "node:test";
import assert from "node:assert/strict";
import { createLockdown, HB_REJECT_LIMIT, MAX_LOCKDOWN_AGE_MS } from "../../src/engine/lib/lockdown.js";

const SENDER = { origin: "http://localhost:8787", url: "http://localhost:8787/t", tab: { id: 7, windowId: 1, url: "http://localhost:8787/t" } };

function setup({ stored = null, slowRecording = false } = {}) {
  const calls = [];
  const requests = [];
  let clock = 10 * MAX_LOCKDOWN_AGE_MS;
  let saved = stored;
  let issued = 0;
  const unlocked = [];
  let hb = { status: 200, body: { ok: true, state: "active", strikes: 0, action: "none", message: "" } };
  let releaseRecording = () => {};
  const chrome = {
    windows: { WINDOW_ID_NONE: -1, get: async (id) => ({ id, state: "maximized" }), update: async (id, info) => calls.push(["windows.update", id, info]), remove: async (id) => calls.push(["windows.remove", id]), getAll: async () => [{ id: 1 }] },
    tabs: { remove: async (id) => calls.push(["tabs.remove", id]), update: async () => {}, sendMessage: async () => undefined, query: async () => [SENDER.tab], get: async (id) => ({ id }), getZoom: async () => 1 },
    permissions: { contains: async () => true },
    system: { display: { getInfo: async () => [{ id: "d1" }] } },
    management: { getAll: async () => [] },
    runtime: { id: "own-id" },
  };
  const fetchFn = async (url, init) => {
    const p = new URL(url).pathname;
    const body = JSON.parse(init.body);
    requests.push({ p, body });
    if (p === "/lockdown/verify") {
      // Like the server: the first verify binds the sitting and issues the key; later ones need it.
      if (issued++ === 0) return { ok: true, status: 200, json: async () => ({ ok: true, session_id: "enr-1", state: "active", allowed_origin: "http://localhost:8787", client_key: "KEY-1" }) };
      if (body.client_key === "KEY-1") return { ok: true, status: 200, json: async () => ({ ok: true, session_id: "enr-1", state: "active", allowed_origin: "http://localhost:8787" }) };
      return { ok: false, status: 403, json: async () => ({ ok: false, error: "this sitting is bound to another client" }) };
    }
    return { ok: hb.status < 400 && hb.body.ok !== false, status: hb.status, json: async () => hb.body };
  };
  const ld = createLockdown({
    chrome,
    record: async () => {},
    fetchFn,
    load: async () => saved,
    save: async (s) => { saved = structuredClone(s); },
    getBaseUrl: async () => "http://localhost:8787",
    beginRecording: async () => { if (slowRecording) await new Promise((r) => (releaseRecording = r)); },
    onUnlocked: async (reason) => unlocked.push(reason),
    now: () => clock,
    timers: { set: () => 0, clear: () => {} },
  });
  return { ld, calls, requests, unlocked, saved: () => saved, setHb: (status, body) => (hb = { status, body }), release: () => releaseRecording(), advance: (ms) => (clock += ms) };
}

test("a second start while the first is in flight does not wipe its token and key", async () => {
  const ctx = setup({ slowRecording: true });
  const first = ctx.ld.start({ token: "tok", sender: SENDER });
  await new Promise((r) => setImmediate(r));
  const second = ctx.ld.start({ token: "tok", sender: SENDER });
  ctx.release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.deepEqual(b, a);
  assert.equal(ctx.requests.filter((r) => r.p === "/lockdown/verify").length, 1);
  assert.equal(ctx.ld.state.token, "tok");
  assert.equal(ctx.ld.state.client_key, "KEY-1");
  await ctx.ld.heartbeat();
  assert.equal(ctx.requests.at(-1).body.client_key, "KEY-1");
});

test("a start with another token while one is in flight is refused", async () => {
  const ctx = setup({ slowRecording: true });
  const first = ctx.ld.start({ token: "tok", sender: SENDER });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await ctx.ld.start({ token: "other", sender: SENDER }), { ok: false, error: "lockdown start in progress" });
  ctx.release();
  assert.equal((await first).ok, true);
  assert.equal(ctx.ld.state.client_key, "KEY-1");
});

test("after the first start finishes, a new start runs normally (no stale in-flight promise)", async () => {
  const ctx = setup();
  assert.equal((await ctx.ld.start({ token: "tok", sender: SENDER })).ok, true);
  assert.equal((await ctx.ld.start({ token: "tok", sender: SENDER })).ok, true);
  assert.equal((await ctx.ld.start({ token: "x", sender: SENDER })).error, "lockdown already active");
});

test(`${HB_REJECT_LIMIT} heartbeats in a row refused by the server unlock the browser`, async () => {
  const ctx = setup();
  await ctx.ld.start({ token: "tok", sender: SENDER });
  ctx.setHb(403, { ok: false, error: "this sitting is bound to another client" });
  for (let i = 1; i < HB_REJECT_LIMIT; i++) {
    assert.deepEqual(await ctx.ld.heartbeat(), { ok: false, status: 403 });
    assert.equal(ctx.ld.isActive(), true);
  }
  assert.deepEqual(await ctx.ld.heartbeat(), { ok: false, status: 403, unlocked: true });
  assert.equal(ctx.ld.isActive(), false);
  assert.deepEqual(ctx.unlocked, ["server_rejected"]);
  assert.equal(ctx.saved().active, false);
});

test("network errors, 5xx, 408 and 429 never unlock, and reset the rejection count", async () => {
  const ctx = setup();
  await ctx.ld.start({ token: "tok", sender: SENDER });
  for (const status of [0, 500, 502, 408, 429]) {
    ctx.setHb(status, { ok: false });
    for (let i = 0; i < HB_REJECT_LIMIT + 2; i++) await ctx.ld.heartbeat();
    assert.equal(ctx.ld.isActive(), true, `status ${status}`);
  }
  // Rejections interrupted by a good beat start counting again.
  ctx.setHb(401, { ok: false });
  for (let i = 1; i < HB_REJECT_LIMIT; i++) await ctx.ld.heartbeat();
  ctx.setHb(200, { ok: true, state: "active", strikes: 0, action: "none", message: "" });
  assert.deepEqual(await ctx.ld.heartbeat(), { ok: true });
  ctx.setHb(401, { ok: false });
  for (let i = 1; i < HB_REJECT_LIMIT; i++) await ctx.ld.heartbeat();
  assert.equal(ctx.ld.isActive(), true);
});

const STORED = { active: true, session_id: "enr-1", token: "tok", base: "http://localhost:8787", allowed_origin: "http://localhost:8787", test_url: "http://localhost:8787/t", test_tab_id: 7, window_id: 1, client_key: "KEY-1" };

test("init drops a stored lockdown with no token (it could never heartbeat or end)", async () => {
  const ctx = setup({ stored: { ...STORED, token: null, client_key: null, started_at: 10 * MAX_LOCKDOWN_AGE_MS } });
  assert.equal(await ctx.ld.init(), false);
  assert.equal(ctx.saved().active, false);
});

test("init drops a damaged lockdown: it could only trap the candidate", async () => {
  for (const bad of [{ active: "yes" }, { token: 5 }, { session_id: "a b" }, { base: null }, { base: "https://evil.example" }, { allowed_origin: null }, { test_url: undefined }, { test_url: "https://evil.example/" }]) {
    assert.equal(await setup({ stored: { ...STORED, ...bad } }).ld.init(), false, JSON.stringify(bad));
  }
});

test("init drops a stored lockdown older than the max age, keeps a recent one", async () => {
  const old = setup({ stored: { ...STORED, started_at: 10 * MAX_LOCKDOWN_AGE_MS - MAX_LOCKDOWN_AGE_MS - 1 } });
  assert.equal(await old.ld.init(), false);
  assert.equal(old.saved().active, false);
  const edge = setup({ stored: { ...STORED, started_at: 10 * MAX_LOCKDOWN_AGE_MS - MAX_LOCKDOWN_AGE_MS } });
  assert.equal(await edge.ld.init(), true);
  const legacy = setup({ stored: { ...STORED } }); // no started_at: kept
  assert.equal(await legacy.ld.init(), true);
  assert.equal(legacy.ld.state.client_key, "KEY-1");
});
