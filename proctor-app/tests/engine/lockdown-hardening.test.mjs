// Regression tests for the lockdown hardening: focus pull-back with backoff and a cap, the page-dialog exemption,
// one fullscreen exit per episode on the polling paths, the tab-block dedup decided before its first await, redacted
// URLs in lockdown events, and the pinned ingest base.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createLockdown, FOCUS_GRACE_MS, REFOCUS_MS, REFOCUS_MAX_MS, MAX_REFOCUS_ATTEMPTS, refocusDelayMs,
  DIALOG_ARM_MS, DIALOG_MAX_MS, MAX_DIALOG_EXEMPTIONS,
} from "../../src/engine/lib/lockdown.js";

const ORIGIN = "http://localhost:8787";
const SENDER = { origin: ORIGIN, url: `${ORIGIN}/test`, tab: { id: 7, windowId: 1, url: `${ORIGIN}/test` } };
const TOP = { tab: { id: 7 }, frameId: 0 };

function rig({ windowState = () => "fullscreen", base = ORIGIN, policy = {}, verify = null, beginRecording = async () => {} } = {}) {
  let clock = 5_000_000;
  let nextId = 0;
  const timers = new Map();
  const calls = [];
  const events = [];
  let gate = null; // tabs.remove waits on this when set
  const chrome = {
    windows: {
      WINDOW_ID_NONE: -1,
      get: async (id) => ({ id, state: windowState(), width: 1440, height: 900, left: 0, top: 0 }),
      update: async (id, info) => calls.push(["windows.update", id, info]),
      remove: async (id) => calls.push(["windows.remove", id]),
      getAll: async () => [{ id: 1 }],
    },
    tabs: {
      remove: async (id) => {
        calls.push(["tabs.remove", id]);
        if (gate) await gate;
      },
      update: async (id, info) => calls.push(["tabs.update", id, info]),
      sendMessage: async (id, msg) => (msg?.type === "sb:viewport" ? { ok: true, w: 1440, h: 900 } : undefined),
      query: async () => [SENDER.tab],
      get: async (id) => ({ id }),
      getZoom: async () => 1,
    },
    permissions: { contains: async () => true },
    system: { display: { getInfo: async () => [{ id: "d", bounds: { left: 0, top: 0, width: 1440, height: 900 } }] } },
    management: { getAll: async () => [] },
    runtime: { id: "own" },
  };
  const ld = createLockdown({
    chrome,
    record: async (type, payload) => events.push({ type, payload }),
    fetchFn: async (url, init) => {
      calls.push(["fetch", url, init]);
      const p = new URL(url).pathname;
      const standard = { ok: true, session_id: "s-1", state: "active", allowed_origin: ORIGIN, client_key: "CK", policy: { refocus_on_blur: true, ...policy } };
      const body = p === "/lockdown/verify" ? (verify ? verify(JSON.parse(init.body), standard) : standard) : { ok: true, state: "active", strikes: 0, action: "none" };
      return { ok: true, status: 200, json: async () => body };
    },
    load: async () => null,
    save: async () => {},
    getBaseUrl: async () => base,
    beginRecording,
    now: () => clock,
    timers: { set: (fn, ms) => (timers.set(++nextId, { fn, ms }), nextId), clear: (id) => timers.delete(id) },
  });
  const pending = () => [...timers.values()];
  // runs (and consumes) the one pending timer with this delay
  const fire = async (ms) => {
    const hit = [...timers].find(([, t]) => t.ms === ms);
    assert.ok(hit, `a timer of ${ms} ms is pending (pending: ${pending().map((t) => t.ms)})`);
    timers.delete(hit[0]);
    await hit[1].fn();
  };
  return {
    ld, calls, events, timers, pending, fire,
    advance: (ms) => (clock += ms),
    hold: () => {
      let release;
      gate = new Promise((r) => (release = r));
      return () => {
        gate = null;
        release();
      };
    },
    count: (type) => events.filter((e) => e.type === type).length,
    focusCalls: () => calls.filter((c) => c[0] === "windows.update" && c[2].focused === true && !c[2].state).length,
  };
}
async function locked(opts) {
  const ctx = rig(opts);
  assert.equal((await ctx.ld.start({ token: "tok", sender: SENDER })).ok, true);
  ctx.calls.length = 0;
  ctx.events.length = 0;
  return ctx;
}

test("finding 1: focus pull-back backs off exponentially, is capped, and stops when focus is back", async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 9].map(refocusDelayMs), [0, REFOCUS_MS, 500, 1000, 2000, REFOCUS_MAX_MS, REFOCUS_MAX_MS, REFOCUS_MAX_MS]);
  const ctx = await locked();
  await ctx.ld.onFocusChanged(-1);
  const delays = [];
  for (let i = 0; i < MAX_REFOCUS_ATTEMPTS; i++) {
    const t = ctx.pending().find((x) => x.ms !== FOCUS_GRACE_MS);
    if (!t) break;
    delays.push(t.ms);
    await ctx.fire(t.ms);
  }
  assert.deepEqual(delays, Array.from({ length: MAX_REFOCUS_ATTEMPTS }, (_, i) => refocusDelayMs(i)));
  assert.equal(ctx.focusCalls(), MAX_REFOCUS_ATTEMPTS);
  // capped: nothing more is scheduled, a stray pullBack does nothing
  assert.deepEqual(ctx.pending().map((t) => t.ms), [FOCUS_GRACE_MS]);
  await ctx.ld.pullBack();
  assert.equal(ctx.focusCalls(), MAX_REFOCUS_ATTEMPTS);
  // the strike rule still applies
  ctx.advance(FOCUS_GRACE_MS);
  await ctx.fire(FOCUS_GRACE_MS);
  assert.equal(ctx.count("focus_lost"), 1);
  await ctx.ld.onFocusChanged(1);
  assert.equal(ctx.events.at(-1).payload.attempts, MAX_REFOCUS_ATTEMPTS);
  assert.equal(ctx.ld.state.refocus_attempts, 0);
});

test("finding 1: a window that stays out of fullscreen logs one fullscreen_exit, not one per pull or heartbeat", async () => {
  let state = "fullscreen";
  const ctx = await locked({ windowState: () => state });
  state = "minimized";
  await ctx.ld.onFocusChanged(-1);
  await ctx.fire(0);
  for (const ms of [REFOCUS_MS, 500, 1000]) await ctx.fire(ms);
  for (let i = 0; i < 3; i++) await ctx.ld.heartbeat();
  assert.equal(ctx.count("fullscreen_exit"), 1);
  // every poll still tried to restore the window
  assert.ok(ctx.calls.filter((c) => c[0] === "windows.update" && c[2].state === "fullscreen").length >= 4);
  // fullscreen seen again closes the episode: the next exit is logged (and dedup decides about the strike)
  state = "fullscreen";
  await ctx.ld.heartbeat();
  state = "normal";
  ctx.advance(10_000);
  await ctx.ld.heartbeat();
  assert.equal(ctx.count("fullscreen_exit"), 2);
  assert.equal(ctx.events.filter((e) => e.type === "fullscreen_exit").at(-1).payload.no_strike, undefined);
  // a Chrome bounds event (a user action) is always logged
  await ctx.ld.onBoundsChanged({ id: 1, state: "normal" });
  assert.equal(ctx.count("fullscreen_exit"), 3);
});

test("finding 1: a file picker the test page opened is exempt: no pull-back, no strike, logged, bounded", async () => {
  const ctx = await locked();
  assert.deepEqual(await ctx.ld.onPageSignal("dialog_open", { dialog: "file" }, TOP), { ok: true });
  assert.equal(ctx.count("focus_dialog_exempt"), 0, "armed only; nothing happened yet");
  await ctx.ld.onFocusChanged(-1);
  assert.equal(ctx.count("focus_dialog_exempt"), 1);
  assert.equal(ctx.pending().some((t) => t.ms === 0), false, "no focus stealing from the picker");
  ctx.advance(FOCUS_GRACE_MS * 5);
  await ctx.ld.checkFocusGrace();
  await ctx.ld.heartbeat();
  assert.equal(ctx.count("focus_lost"), 0);
  assert.equal(ctx.focusCalls(), 0);
  // the picker closes and focus comes back: nothing to strike
  await ctx.ld.onFocusChanged(1);
  assert.equal(ctx.ld.state.dialog, null);
  assert.equal(ctx.count("focus_lost"), 0);
});

test("finding 1: the exemption runs out after DIALOG_MAX_MS, then the normal pull-back and strike apply", async () => {
  const ctx = await locked();
  await ctx.ld.onPageSignal("dialog_open", { dialog: "media" }, TOP);
  await ctx.ld.onFocusChanged(-1);
  ctx.advance(DIALOG_MAX_MS);
  await ctx.fire(DIALOG_MAX_MS);
  assert.equal(ctx.ld.state.dialog, null);
  await ctx.fire(0);
  assert.equal(ctx.focusCalls(), 1);
  ctx.advance(FOCUS_GRACE_MS);
  await ctx.fire(FOCUS_GRACE_MS);
  const lost = ctx.events.find((e) => e.type === "focus_lost");
  assert.equal(lost.payload.away_ms, FOCUS_GRACE_MS, "away counts from the end of the exemption");
});

test("finding 1: dialog_closed while away resumes the normal rule; a stale arm or an iframe signal exempts nothing", async () => {
  const ctx = await locked();
  await ctx.ld.onPageSignal("dialog_open", { dialog: "file" }, TOP);
  await ctx.ld.onFocusChanged(-1);
  ctx.advance(1000);
  await ctx.ld.onPageSignal("dialog_closed", {}, TOP);
  assert.ok(ctx.pending().some((t) => t.ms === 0), "pull-back resumes");
  await ctx.ld.onFocusChanged(1);

  // armed, but focus left only after DIALOG_ARM_MS: normal pull-back
  await ctx.ld.onPageSignal("dialog_open", { dialog: "file" }, TOP);
  ctx.advance(DIALOG_ARM_MS + 1);
  await ctx.ld.onFocusChanged(-1);
  assert.equal(ctx.count("focus_dialog_exempt"), 1);
  assert.ok(ctx.pending().some((t) => t.ms === 0));
  await ctx.ld.onFocusChanged(1);

  // from an iframe of the test page, from another tab, or an unknown dialog kind: refused
  assert.equal((await ctx.ld.onPageSignal("dialog_open", { dialog: "file" }, { tab: { id: 7 }, frameId: 3 })).ok, false);
  assert.equal((await ctx.ld.onPageSignal("dialog_open", { dialog: "file" }, { tab: { id: 8 }, frameId: 0 })).ok, false);
  assert.equal((await ctx.ld.onPageSignal("dialog_open", { dialog: "print" }, TOP)).ok, false);
});

test("finding 1: at most MAX_DIALOG_EXEMPTIONS exemptions per lockdown", async () => {
  const ctx = await locked();
  for (let i = 0; i < MAX_DIALOG_EXEMPTIONS + 2; i++) {
    await ctx.ld.onPageSignal("dialog_open", { dialog: "file" }, TOP);
    await ctx.ld.onFocusChanged(-1);
    await ctx.ld.onFocusChanged(1);
  }
  assert.equal(ctx.count("focus_dialog_exempt"), MAX_DIALOG_EXEMPTIONS);
  assert.equal(ctx.ld.state.dialog_exemptions, MAX_DIALOG_EXEMPTIONS);
  await ctx.ld.onPageSignal("dialog_open", { dialog: "file" }, TOP);
  await ctx.ld.onFocusChanged(-1);
  assert.ok(ctx.pending().some((t) => t.ms === 0), "no exemption left: pulled back");
});

test("finding 7: one Ctrl+T is one strike even when the fullscreen exit arrives while the tab is being closed", async () => {
  const ctx = await locked();
  const release = ctx.hold();
  const created = ctx.ld.onTabCreated({ id: 30, windowId: 1, pendingUrl: "https://chatgpt.com/?q=secret#frag" });
  // Chrome reports the fullscreen exit caused by the new tab while tabs.remove is still pending
  await ctx.ld.onBoundsChanged({ id: 1, state: "normal" });
  release();
  await created;
  const blocked = ctx.events.find((e) => e.type === "tab_blocked");
  const exit = ctx.events.find((e) => e.type === "fullscreen_exit");
  assert.equal(blocked.payload.no_strike, undefined, "the tab is the strike");
  assert.equal(exit.payload.no_strike, true, "its fullscreen exit is the same action");
  assert.equal(blocked.payload.url, "https://chatgpt.com/", "query and fragment are never sent");
});

test("finding 7: nav_blocked URLs are sent without query string or fragment", async () => {
  const ctx = await locked();
  await ctx.ld.onBeforeNavigate({ tabId: 7, frameId: 0, url: `${ORIGIN}/test?attempt=1&token=abc#q2` });
  await ctx.ld.onBeforeNavigate({ tabId: 7, frameId: 0, url: "https://evil.example/login?code=XYZ#t" });
  const nav = ctx.events.find((e) => e.type === "nav_blocked");
  assert.equal(nav.payload.blocked_url, "https://evil.example/login");
  assert.equal(nav.payload.returned_to, `${ORIGIN}/test`);
  // the tab itself is still sent back to the full test URL
  assert.deepEqual(ctx.calls.find((c) => c[0] === "tabs.update")[2], { url: `${ORIGIN}/test?attempt=1&token=abc#q2` });
});

test("finding 3: the lockdown refuses an ingest base the build does not trust; requests carry the client key header", async () => {
  const bad = rig({ base: "https://proxy.example" });
  const r = await bad.ld.start({ token: "tok", sender: SENDER });
  assert.deepEqual(r, { ok: false, error: "ingest server not allowed in this build" });
  assert.equal(bad.calls.some((c) => c[0] === "fetch"), false, "nothing (no token) is sent to it");
  const ok = await locked();
  await ok.ld.heartbeat();
  const hb = ok.calls.find((c) => c[0] === "fetch" && c[1].endsWith("/lockdown/heartbeat"));
  assert.equal(hb[2].headers["X-SB-Client-Key"], "CK");
  assert.equal(JSON.parse(hb[2].body).client_key, "CK");
});

test("finding 7: lockdown uses the shared shortcut combo check (lib/shortcuts.js)", async () => {
  const ctx = await locked();
  assert.equal((await ctx.ld.onPageSignal("shortcut_blocked", { combo: "Cmd+Shift+c", source: "key" }, TOP)).ok, true);
  assert.equal((await ctx.ld.onPageSignal("shortcut_blocked", { combo: "<script>", source: "key" }, TOP)).ok, false);
  assert.equal(globalThis.SBShortcuts.isSafeCombo("Cmd+Shift+c"), true);
});

test("a start that fails after the server issued the client key keeps it: the retry is not refused as another client (seen live)", async () => {
  // The server issues the key on the first verify only and refuses a later verify without it.
  let verifies = 0;
  const verify = (body, standard) => {
    verifies += 1;
    if (verifies === 1) return { ...standard, allowed_origin: "http://127.0.0.1:8000" }; // the check after verify fails
    if (body.client_key !== "CK") return { ok: false, error: "This sitting is bound to another client." };
    const { client_key, ...rest } = standard; // a repeat verify gets no new key
    return rest;
  };
  const ctx = rig({ verify });
  assert.deepEqual(await ctx.ld.start({ token: "tok", sender: SENDER }), { ok: false, error: "token not valid for this page" });
  const retry = await ctx.ld.start({ token: "tok", sender: SENDER });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  ctx.calls.length = 0;
  await ctx.ld.heartbeat();
  const hb = ctx.calls.find((c) => c[0] === "fetch" && c[1].endsWith("/lockdown/heartbeat"));
  assert.equal(hb[2].headers["X-SB-Client-Key"], "CK", "the kept key authenticates the sitting");
});

test("the kept key belongs to its token only: another token's start never sends it", async () => {
  const sent = [];
  let first = true;
  const verify = (body, standard) => {
    sent.push(body.client_key ?? null);
    if (first) {
      first = false;
      return { ...standard, allowed_origin: "http://127.0.0.1:8000" };
    }
    return standard;
  };
  const ctx = rig({ verify });
  await ctx.ld.start({ token: "tok-a", sender: SENDER });
  assert.equal((await ctx.ld.start({ token: "tok-b", sender: SENDER })).ok, true);
  assert.deepEqual(sent, [null, null]);
});

test("recording failing after verify also keeps the key for the retry", async () => {
  let fail = true;
  const keys = [];
  const verify = (body, standard) => {
    keys.push(body.client_key ?? null);
    if (keys.length === 1) return standard;
    const { client_key, ...rest } = standard;
    return body.client_key === "CK" ? rest : { ok: false, error: "This sitting is bound to another client." };
  };
  const ctx = rig({ verify, beginRecording: async () => { if (fail) { fail = false; throw new Error("camera busy"); } } });
  await assert.rejects(ctx.ld.start({ token: "tok", sender: SENDER }), /camera busy/);
  assert.equal((await ctx.ld.start({ token: "tok", sender: SENDER })).ok, true);
  assert.deepEqual(keys, [null, "CK"]);
});
