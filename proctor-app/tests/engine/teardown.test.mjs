// lib/teardown.js: the post-sitting sequence (drain -> agent uninstall with 409 retries -> event -> setUninstallURL ->
// uninstallSelf), every guard rail, the drain timeout and the resume after a worker restart.
import test from "node:test";
import assert from "node:assert/strict";
import { makeChrome } from "./ext-env-test.mjs";
import { createAgent } from "../../src/engine/lib/agent.js";
import { createTeardown, teardownBlocker, drainOutbox, uninstallPageUrl, EVENT, DRAIN_MAX_MS } from "../../src/engine/lib/teardown.js";

const PREV = Object.freeze({ session_id: "enr-7", server_state: "ended", policy: {}, base: "https://api.skillbrew.ai", client_key: "CK" });
const URL_BASE = "https://skillbrew.ai/proctoring/sitting-complete";

function rig({ dev = false, devSelfUninstall = false, lockdownActive = false, agentRunning = true, marker = null, drainResult = true, uninstallSelf, onDrain = () => {} } = {}) {
  const log = [];
  const chrome = makeChrome();
  chrome.runtime.setUninstallURL = async (url) => log.push(["setUninstallURL", url]);
  chrome.management.uninstallSelf = uninstallSelf ?? (async (opts) => log.push(["uninstallSelf", opts]));
  let t = 0;
  const agent = createAgent({
    host: {
      agentRequest: async (method, path) => (log.push([`${method} ${path}`]), agentRunning ? { status: 200, body: { ok: true, version: "1" } } : { status: 0, body: {} }),
      agentStop: async () => log.push(["agentStop"]),
    },
  });
  const store = { marker };
  const markers = [];
  const td = createTeardown({
    chrome,
    dev,
    devSelfUninstall,
    uninstallUrl: URL_BASE,
    isLockdownActive: () => (typeof lockdownActive === "function" ? lockdownActive() : lockdownActive),
    loadMarker: async () => store.marker,
    saveMarker: async (m) => {
      store.marker = m;
      if (m) markers.push(m.phase);
    },
    drain: async (auth) => (onDrain(), log.push(["drain", auth?.client_key ?? null]), drainResult),
    agent,
    record: async (type, payload) => log.push(["record", type, payload]),
    now: () => t,
  });
  return { td, log, store, markers, chrome };
}

test("post-sitting order: drain -> stop the system checks -> event -> drain -> setUninstallURL -> uninstallSelf", async () => {
  const r = rig();
  const res = await r.td.run("ended", PREV);
  assert.deepEqual(res, { ok: true, agent: "scheduled", drained: true, event_sent: true });
  const steps = r.log.map((e) => e[0]);
  assert.deepEqual(steps, ["drain", "GET /health", "agentStop", "record", "drain", "setUninstallURL", "uninstallSelf"]);
  // the drain after the unlock stays authenticated with the sitting's key
  assert.deepEqual(r.log.filter((e) => e[0] === "drain"), [["drain", "CK"], ["drain", "CK"]]);
  const [, type, payload] = r.log.find((e) => e[0] === "record");
  assert.equal(type, EVENT);
  assert.equal(type, "agent_uninstall_requested");
  assert.deepEqual(payload, { status: "scheduled", http_status: 200, reason: null, attempts: 1, drained: true, session_id: "enr-7" });
  assert.deepEqual(r.log.find((e) => e[0] === "setUninstallURL"), ["setUninstallURL", `${URL_BASE}?agent=scheduled`]);
  assert.deepEqual(r.log.at(-1), ["uninstallSelf", { showConfirmDialog: false }]);
  // the marker is written before anything happens and marked done (without the key) before uninstallSelf
  assert.deepEqual(r.markers, ["drain", "agent", "self", "done"]);
  assert.equal(r.store.marker.auth, null);
  assert.equal(r.store.marker.agent, "scheduled");
});

test("system checks that already stopped are recorded and the app still removes itself", async () => {
  const none = rig({ agentRunning: false });
  assert.equal((await none.td.run("terminated", { ...PREV, server_state: "terminated_pending_review" })).agent, "not_running");
  assert.equal(none.log.at(-1)[0], "uninstallSelf");
  // a drain that timed out is reported, not fatal
  const slow = rig({ drainResult: false });
  const s = await slow.td.run("ended", PREV);
  assert.equal(s.drained, false);
  assert.equal(slow.log.find((e) => e[0] === "record")[2].drained, false);
});

test("guard rail: a dev build never removes itself unless DEV_SELF_UNINSTALL", async () => {
  const r = rig({ dev: true });
  assert.deepEqual(await r.td.run("ended", PREV), { ok: false, skipped: "dev_build" });
  assert.deepEqual(r.log, []);
  assert.equal(r.store.marker, null);
  const opted = rig({ dev: true, devSelfUninstall: true });
  assert.equal((await opted.td.run("ended", PREV)).ok, true);
});

test("guard rail: policy remove_tools_after_sitting === false (default: on)", async () => {
  const r = rig();
  assert.deepEqual(await r.td.run("ended", { ...PREV, policy: { remove_tools_after_sitting: false } }), { ok: false, skipped: "policy_disabled" });
  assert.deepEqual(r.log, []);
  for (const policy of [null, undefined, {}, { remove_tools_after_sitting: true }, { remove_tools_after_sitting: "false" }]) {
    assert.equal(teardownBlocker({ dev: false, reason: "ended", prev: { ...PREV, policy } }), null, JSON.stringify(policy));
  }
});

test("guard rail: never mid-sitting", async () => {
  const r = rig({ lockdownActive: true });
  assert.deepEqual(await r.td.run("ended", PREV), { ok: false, skipped: "mid_sitting" });
  assert.deepEqual(r.log, []);
});

test("guard rail: only an end the server confirmed (no crash / restart / rejection / stale drop)", async () => {
  for (const [reason, server_state] of [["server_rejected", "active"], ["server_rejected", "ended"], ["crash", "ended"], [undefined, "ended"], ["ended", "active"], ["ended", null], ["terminated", "suspended"], ["ended", undefined]]) {
    const r = rig();
    assert.deepEqual(await r.td.run(reason, { ...PREV, server_state }), { ok: false, skipped: "unconfirmed_end" }, `${reason}/${server_state}`);
    assert.deepEqual(r.log, []);
  }
  assert.equal(teardownBlocker({ reason: "ended", prev: undefined }), "unconfirmed_end");
  assert.equal(teardownBlocker({ reason: "terminated", prev: { server_state: "terminated_pending_review" } }), null);
});

test("concurrent calls share one run; every later sitting removes the app again, also after a failed removal", async () => {
  const r = rig();
  const [a, b] = await Promise.all([r.td.run("ended", PREV), r.td.run("ended", PREV)]);
  assert.equal(a, b);
  assert.equal(r.log.filter((e) => e[0] === "uninstallSelf").length, 1);
  assert.equal((await r.td.run("ended", { ...PREV, session_id: "enr-8" })).ok, true);
  assert.equal(r.log.filter((e) => e[0] === "uninstallSelf").length, 2);
  const seeded = rig({ marker: { session_id: "enr-1", phase: "drain", runs: 2 } });
  assert.equal((await seeded.td.run("ended", PREV)).ok, true);
});

test("a next test that started while the last events were sent keeps its system checks and the app", async () => {
  let locked = false;
  const r = rig({ lockdownActive: () => locked, onDrain: () => (locked = true) });
  assert.deepEqual(await r.td.run("ended", PREV), { ok: false, skipped: "mid_sitting" });
  assert.ok(!r.log.some((e) => e[0] === "agentStop" || e[0] === "uninstallSelf"));
  assert.equal(r.store.marker, null);
});

test("resume after a worker restart mid-teardown: once more at most, never in dev or mid-sitting", async () => {
  assert.equal(await rig().td.resume(), null, "nothing started");
  assert.equal(await rig({ marker: { phase: "done" } }).td.resume(), null);
  const r = rig({ marker: { session_id: "enr-7", reason: "ended", server_state: "ended", phase: "agent", runs: 1, auth: { base: "https://api.skillbrew.ai", client_key: "CK" } } });
  assert.equal((await r.td.resume()).ok, true);
  assert.equal(r.log.at(-1)[0], "uninstallSelf");
  assert.equal(r.store.marker.runs, 2);
  // Interrupted too often: no more sending, but the app is still removed.
  const last = rig({ marker: { reason: "ended", server_state: "ended", phase: "agent", runs: 2 } });
  assert.equal((await last.td.resume()).ok, true);
  assert.deepEqual(last.log.map((e) => e[0]), ["setUninstallURL", "uninstallSelf"]);
  assert.deepEqual(await rig({ dev: true, marker: { reason: "ended", server_state: "ended", phase: "agent", runs: 1 } }).td.resume(), { ok: false, skipped: "dev_build" });
  assert.deepEqual(await rig({ lockdownActive: true, marker: { reason: "ended", server_state: "ended", phase: "agent", runs: 1 } }).td.resume(), { ok: false, skipped: "mid_sitting" });
});

test("uninstallSelf failing (no permission, policy-installed) is reported; setUninstallURL needs an https page", async () => {
  const r = rig({
    uninstallSelf: async () => {
      throw new Error("not allowed");
    },
  });
  assert.deepEqual(await r.td.run("ended", PREV), { ok: false, error: "uninstall_self_failed", agent: "scheduled" });
  assert.equal(uninstallPageUrl("https://skillbrew.ai/done?x=1", "scheduled"), "https://skillbrew.ai/done?x=1&agent=scheduled");
  for (const bad of ["http://skillbrew.ai/done", "javascript:alert(1)", "", undefined]) assert.equal(uninstallPageUrl(bad, "scheduled"), null, String(bad));
});

test("drainOutbox: until nothing is pending, or gives up after the timeout", async () => {
  let pending = 3;
  let flushes = 0;
  assert.equal(await drainOutbox({ hasPending: () => pending > 0, flush: async () => (flushes++, (pending -= 1)), sleep: async () => {} }), true);
  assert.equal(flushes, 3);
  assert.equal(await drainOutbox({ hasPending: () => false, flush: async () => assert.fail("nothing to send"), sleep: async () => {} }), true);
  let t = 0;
  const sleeps = [];
  const stuck = await drainOutbox({
    hasPending: () => true,
    flush: async () => {
      throw new Error("ingest down");
    },
    sleep: async (ms) => (sleeps.push(ms), (t += ms)),
    now: () => t,
  });
  assert.equal(stuck, false);
  assert.equal(DRAIN_MAX_MS, 30000);
  assert.ok(t <= DRAIN_MAX_MS && t >= DRAIN_MAX_MS - 1000, `waited ${t}`);
});

test("a damaged or forged marker never removes the app", async () => {
  const ok = { phase: "agent", reason: "ended", server_state: "ended", runs: 1 };
  for (const marker of [5, "x", true, [], {}, { runs: 99 }, { phase: "evil" }, { ...ok, phase: "done" }, { ...ok, reason: "crash" }, { ...ok, reason: undefined }, { ...ok, server_state: "active" }, { ...ok, server_state: null }]) {
    const r = rig({ marker });
    assert.equal(await r.td.resume(), null, JSON.stringify(marker));
    assert.deepEqual(r.log, []);
  }
});
