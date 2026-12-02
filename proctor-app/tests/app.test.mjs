import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentProcess, SECRET_HEADER } from "../src/main/agent-process.mjs";
import { forbiddenSwitch, linkIn, parseLink, resolveConfig, siteOf } from "../src/main/config.mjs";
import { launcherEntry, launcherPath, registerAppImage } from "../src/main/linux-link.mjs";
import { createFinisher, createUploadWatch } from "../src/main/finish.mjs";
import { DEB_PACKAGE, REMOVE_SCRIPT, installId, remove, removalDecision, removalPlan } from "../src/main/self-remove.mjs";
import { createUiHandler, resolveFile } from "../src/main/ui-protocol.mjs";
import { createAgent } from "../src/engine/lib/agent.js";
import { createFlushers } from "../src/engine/lib/flushers.js";
import { archiveSession } from "../src/engine/lib/outbox.js";
import { idbGetMany, idbSetMany } from "../src/engine/lib/idb.js";
import "../src/engine/lib/origins.js";
import "../src/engine/lib/bridge.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const built = JSON.parse(readFileSync(path.join(root, "src/main/config.json"), "utf8"));
const CONFIG = resolveConfig({ packaged: true, built });
const [AI, IO] = CONFIG.sites;
const PAIR = "a".repeat(43);

test("a packaged app ignores the environment", () => {
  const env = { SB_PAGE_PORT: "5", SB_APP_URL: "http://localhost:1", SB_INGEST_URL: "http://localhost:2/ingest", SB_SITES: "[]" };
  assert.deepEqual(resolveConfig({ packaged: true, built, env }), { dev: false, pagePort: 8795, sites: built.sites });
  // A build made with package.mjs --local is for this computer's own servers: plain http on localhost.
  const local = { local: true, sites: [{ id: "local", domains: ["localhost"], appUrl: "http://localhost:3001", apiUrl: "http://localhost:8000/api/", ingestUrl: "http://localhost:8787/ingest", uninstallUrl: "" }] };
  const localConfig = resolveConfig({ packaged: true, built: local, env });
  assert.equal(localConfig.dev, true);
  assert.equal(siteOf(localConfig, "http://localhost:3001/assessment/1")?.id, "local");
  assert.equal(siteOf(CONFIG, "http://localhost:3001/assessment/1"), null, "a real build never accepts http");
  assert.equal(resolveConfig({ packaged: true, built: { ...built, local: "true" }, env }).dev, false, "only the exact flag");
  assert.equal(resolveConfig({ packaged: false, built, env: { SB_INGEST_URL: env.SB_INGEST_URL } }).sites[0].ingestUrl, env.SB_INGEST_URL);
});

test("skillbrew.ai and skillbrew.io are both built in, and no address crosses over", () => {
  assert.deepEqual([AI.id, IO.id], ["ai", "io"]);
  const prod = globalThis.SBOrigins.forBuild(false);
  for (const site of CONFIG.sites) {
    for (const k of ["appUrl", "apiUrl", "ingestUrl", "uninstallUrl"]) {
      assert.ok(prod.isAllowedIngestUrl(site[k]), k);
      assert.equal(siteOf(CONFIG, site[k]), site, k);
    }
    assert.ok(site.ingestUrl.endsWith("/ingest/"));
  }
  for (const bad of ["http://skillbrew.ai", "https://skillbrew.ai.evil.example", "https://evilskillbrew.io", "https://skillbrew.com", "", null, undefined]) {
    assert.equal(siteOf(CONFIG, bad), null, String(bad));
  }
});

test("a link pairs only a page of a SkillBrew site, and only with a strong secret", () => {
  const link = (params) => parseLink(`skillbrew-proctor://open?${new URLSearchParams(params)}`, CONFIG);
  assert.deepEqual(link({ origin: "https://app.skillbrew.ai", pair: PAIR }), { origin: "https://app.skillbrew.ai", site: AI, pair: PAIR });
  assert.deepEqual(link({ origin: "https://app.skillbrew.io", pair: PAIR, path: "//evil.example" }), { origin: "https://app.skillbrew.io", site: IO, pair: PAIR });
  for (const origin of ["https://evil.example", "http://app.skillbrew.io", "https://u:p@app.skillbrew.io", "https://app.skillbrew.io.evil.example", "https://app.skillbrew.ai/", "https://app.skillbrew.ai/x", "null", ""]) {
    assert.equal(link({ origin, pair: PAIR }), null, origin);
  }
  assert.equal(link({ pair: PAIR }), null, "the page's site must be named");
  for (const pair of ["", "short", "a".repeat(42), "a".repeat(129), `${"a".repeat(42)}!`]) assert.equal(link({ origin: "https://app.skillbrew.ai", pair }), null, pair);
  assert.equal(link({ origin: "https://app.skillbrew.ai", code: PAIR }), null, "the old sign-in link is refused");
  for (const bad of [`https://open?pair=${PAIR}`, `skillbrew-proctor://other?origin=https://app.skillbrew.ai&pair=${PAIR}`, "nonsense"]) assert.equal(parseLink(bad, CONFIG), null, bad);
  assert.equal(linkIn(["app", "--x", "skillbrew-proctor://open"]), "skillbrew-proctor://open");
});

test("a server that is down does not hold up the other one, and neither gets the other's events", async () => {
  const run = (id, ingest_url) => ({ session_id: "enr-1", instance_id: id, ingest_url, sentSeq: 0, events: [{ seq: 1, type: id }] });
  const targets = [run("old-io", IO.ingestUrl), run("live-ai", AI.ingestUrl)]; // the stuck one is first in line
  let down = true;
  const got = [];
  const replies = [];
  const flusher = createFlushers({
    getTargets: () => targets,
    urlOf: (t) => t.ingest_url,
    currentUrl: () => AI.ingestUrl,
    onSent: (key, seq) => ((targets.find((t) => t.instance_id === key.instance_id).sentSeq = seq), true),
    onResponse: (body, key, url) => replies.push([key.instance_id, url]),
    fetchFn: async (url, init) => {
      if (down && url === IO.ingestUrl) throw new Error("down");
      got.push([url, JSON.parse(init.body).instance_id]);
      return { ok: true, status: 200, json: async () => ({ ok: true, accepted: 1 }) };
    },
  });
  assert.equal((await flusher.flush()).sent, 1);
  assert.deepEqual(got, [[AI.ingestUrl, "live-ai"]]);
  assert.equal(flusher.status.failures, 0);
  down = false;
  await flusher.flush({ ignoreBackoff: true });
  assert.deepEqual(got[1], [IO.ingestUrl, "old-io"]);
  assert.deepEqual(replies, [["live-ai", AI.ingestUrl], ["old-io", IO.ingestUrl]]);
});

test("leftover events keep their server", () => {
  const { outboxes } = archiveSession([], { session_id: "enr-1", instance_id: "i", ingest_url: IO.ingestUrl, sentSeq: 0, events: [{ seq: 1 }] });
  assert.equal(outboxes[0].ingest_url, IO.ingestUrl);
});

test("the agent is told the server of the page's own site; a page cannot choose another", async () => {
  const calls = [];
  const agent = createAgent({ host: { siteOf: (o) => siteOf(CONFIG, o), agentRequest: async (...a) => (calls.push(a), { status: 200, body: { ok: true } }) } });
  const body = globalThis.SBBridge.validatePayload("agent_request", { route: "session", body: { session_id: "enr-1", ingest_url: "https://evil.example" } }).value.body;
  await agent.request("session", body, { origin: "https://app.skillbrew.io", locked: false, testTab: false });
  assert.deepEqual(calls[0][2], { session_id: "enr-1", ingest_url: IO.ingestUrl });
  assert.equal((await agent.request("session", body, { origin: "https://evil.example" })).ok, false);
  assert.equal(calls.length, 1);
});

test("automation and fake-camera switches are refused", () => {
  assert.equal(forbiddenSwitch((s) => s === "use-file-for-fake-video-capture"), "use-file-for-fake-video-capture");
  assert.equal(forbiddenSwitch((s) => s === "remote-debugging-port"), "remote-debugging-port");
  assert.equal(forbiddenSwitch(() => false), null);
});

test("self-removal only ever names this app's own install, and the data folder goes last", () => {
  const base = { pid: 42, productName: "SkillBrew Proctor" };
  const mac = { ...base, platform: "darwin", userData: "/Users/a/Library/Application Support/SkillBrew Proctor" };
  const exe = "/SkillBrew Proctor.app/Contents/MacOS/SkillBrew Proctor";
  assert.deepEqual(removalPlan({ ...mac, execPath: `/Applications${exe}` }).args.slice(3), ["42", "/Applications/SkillBrew Proctor.app", mac.userData]);
  for (const p of [`/Volumes/Disk${exe}`, `/private/var/AppTranslocation/X/d${exe}`]) {
    assert.deepEqual(removalPlan({ ...mac, execPath: p }).args.slice(3), ["42", mac.userData], p);
  }
  assert.equal(removalPlan({ ...mac, execPath: "/x/Electron.app/Contents/MacOS/Electron" }).kind, "none");
  assert.deepEqual(removalPlan({ ...mac, execPath: `/Applications${exe}`, userData: "/Users/a" }).args.slice(3), ["42", "/Applications/SkillBrew Proctor.app"]);
  const win = removalPlan({ ...base, platform: "win32", userData: "C:\\x", execPath: "C:\\Apps\\SkillBrew Proctor\\SkillBrew Proctor.exe" });
  assert.deepEqual([win.cmd, win.args], ["C:\\Apps\\SkillBrew Proctor\\Uninstall SkillBrew Proctor.exe", ["/S"]]);
  const linux = { ...base, platform: "linux", userData: "/home/a/.config/SkillBrew Proctor", execPath: "/tmp/.mount/x" };
  assert.deepEqual(removalPlan({ ...linux, appImage: "/home/a/SB.AppImage", launcher: "/l.desktop" }).args.slice(3), ["42", "/home/a/SB.AppImage", "/l.desktop", linux.userData]);
  assert.equal(removalPlan({ ...linux, appImage: "/home/a" }).kind, "none");
  assert.equal(removalPlan(linux).kind, "none");
  const deb = removalPlan({ ...linux, execPath: "/opt/SkillBrew Proctor/skillbrew-proctor" });
  assert.deepEqual([deb.kind, deb.cmd, deb.args, deb.after.args.slice(3)], ["admin", "pkexec", ["dpkg", "--remove", "skillbrew-proctor"], ["42", linux.userData]]);
});

test("the .deb name the app removes is the one that is built", () => {
  const require = createRequire(import.meta.url);
  assert.equal(require("../electron-builder.config.cjs").deb.packageName, DEB_PACKAGE);
});

test("a .deb's data goes only after the password was accepted; a failed start is not a removal", async () => {
  const plan = { kind: "admin", cmd: "pkexec", args: [], after: { kind: "spawn", cmd: "/bin/sh", args: [] } };
  const fake = (codes) => {
    const ran = [];
    return { ran, spawn: (cmd) => {
      ran.push(cmd);
      const p = Object.assign(new EventEmitter(), { unref() {}, kill() {} });
      setImmediate(() => (cmd === "pkexec" ? p.emit("exit", codes) : p.emit("spawn")));
      return p;
    } };
  };
  const yes = fake(0);
  assert.equal(await remove(plan, yes), true);
  assert.deepEqual(yes.ran, ["pkexec", "/bin/sh"]);
  const no = fake(126);
  assert.equal(await remove(plan, no), false);
  assert.deepEqual(no.ran, ["pkexec"]);
  assert.equal(await remove(plan, { adminTimeoutMs: 5, spawn: () => Object.assign(new EventEmitter(), { kill() {} }) }), false);
  assert.equal(await remove({ kind: "spawn", cmd: "/does/not/exist", args: [] }, { spawn }), false);
  assert.equal(await remove({ kind: "none" }, { spawn: () => assert.fail("nothing to start") }), false);
});

test("the real removal script waits for the app, then deletes exactly what it was given", { skip: process.platform === "win32", timeout: 20000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sb-remove-"));
  const [bundle, data, other] = ["My App.app", "data $(touch pwned)", "other"].map((n) => path.join(dir, n));
  for (const d of [bundle, data, other]) mkdirSync(d);
  writeFileSync(path.join(bundle, "file"), "x");
  symlinkSync(other, path.join(bundle, "link")); // a link inside is removed, not followed
  writeFileSync(path.join(other, "keep"), "x");
  const app = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  const script = spawn("/bin/sh", ["-c", REMOVE_SCRIPT, "sh", String(app.pid), bundle, data], { cwd: dir });
  const ended = new Promise((r) => script.once("exit", r));
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(existsSync(bundle) && existsSync(data), "nothing may go while the app runs");
  app.kill();
  assert.equal(await ended, 0);
  assert.deepEqual(readdirSync(dir), ["other"]);
  assert.deepEqual(readdirSync(other), ["keep"]);
});

test("an interrupted removal is finished at the next start, but never during a test or for a fresh reinstall", () => {
  const saved = { url: null, install: "1:2:3", attempts: 1 };
  const at = (over, state) => removalDecision(over === null ? null : { ...saved, ...over }, { install: "1:2:3", locked: false, ...state });
  assert.equal(at({}), "remove");
  assert.equal(at({}, { locked: true }), "forget");
  assert.equal(at({}, { install: "1:9:9" }), "forget");
  assert.equal(at({ install: null }, { install: null }), "forget");
  assert.equal(at({ attempts: 3 }), "manual");
  assert.equal(at(null), "forget");
  const file = path.join(mkdtempSync(path.join(tmpdir(), "sb-id-")), "app");
  writeFileSync(file, "same");
  const first = installId(file, statSync);
  assert.equal(installId(file, statSync), first);
  writeFileSync(`${file}.new`, "same");
  renameSync(`${file}.new`, file); // the same path and content, installed again
  assert.notEqual(installId(file, statSync), first);
  assert.equal(installId("/does/not/exist", statSync), null);
});

test("the app closes only after the uploads and events are through, and at the latest after the limit", () => {
  let t = 0;
  let pending = true;
  let locked = false;
  let connected = true;
  const tracker = createUploadWatch({ connected: () => connected, now: () => t });
  const calls = [];
  const make = () => createFinisher({ quietFor: tracker.quietFor, hasPending: () => pending, isLocked: () => locked, now: () => t, onDone: (r) => calls.push(r), onCancel: () => calls.push("cancel"), minMs: 30, quietMs: 20, maxMs: 1000, pollMs: 1e6 });
  const f = make();
  f.start();
  tracker.note({ uploads: 1 });
  t = 500;
  f.check(); // a long upload is still running
  tracker.note({ uploads: 0 });
  t = 510;
  f.check(); // it may be tried again in a moment
  t = 525;
  f.check(); // quiet, but the engine still has events
  assert.deepEqual(calls, []);
  pending = false;
  f.check();
  assert.deepEqual(calls, [{ timedOut: false }]);
  assert.equal(f.active, false);

  tracker.note({ uploads: 1 });
  t += 100;
  assert.equal(tracker.quietFor(), 0);
  connected = false; // the tab was closed in the middle of an upload: it cannot finish any more
  assert.equal(tracker.quietFor(), 100);

  pending = true; // a server that never answers
  const stuck = make();
  stuck.start();
  t += 1000;
  stuck.check();
  assert.deepEqual(calls[1], { timedOut: true });

  const next = make();
  next.start();
  locked = true;
  t += 5000;
  next.check();
  assert.equal(calls[2], "cancel");
  assert.equal(next.active, false);
});

test("an AppImage registers itself for links, and takes that back when it is removed", () => {
  const launcher = launcherPath({ env: {}, home: "/home/a" });
  assert.equal(launcher, "/home/a/.local/share/applications/skillbrew-proctor-appimage.desktop");
  assert.equal(launcherPath({ env: { XDG_DATA_HOME: "relative" }, home: "/home/a" }), launcher);
  const entry = (appImage) => launcherEntry({ appImage, scheme: "skillbrew-proctor", name: "SkillBrew Proctor" });
  assert.match(entry("/home/a/My Apps/SB.AppImage"), /^Exec="\/home\/a\/My Apps\/SB\.AppImage" %u$/m);
  assert.ok(entry('/a/100%$x".AppImage').includes('Exec="/a/100%%\\\\$x\\\\".AppImage" %u'));
  assert.equal(entry("/a\nExec=evil"), null);
  assert.equal(entry("SB.AppImage"), null);
  const wrote = [];
  const ran = [];
  registerAppImage({ appImage: "/a/SB.AppImage", env: {}, home: "/home/a", scheme: "skillbrew-proctor", name: "S", mkdirSync() {}, writeFileSync: (f) => wrote.push(f), spawn: (c, a) => (ran.push([c, ...a]), { on() {} }) });
  assert.deepEqual([wrote, ran[0][0], ran[0][3]], [[launcher], "xdg-mime", "x-scheme-handler/skillbrew-proctor"]);
  assert.ok(removalPlan({ platform: "linux", execPath: "/x", pid: 1, userData: "/y", appImage: "/a/SB.AppImage", launcher, productName: "S" }).args.includes(launcher));
});

test("the app's pages: only listed files, only calibration can be framed", async () => {
  for (const bad of ["../main/main.mjs", "background.js", "lib/../../main/main.mjs", "%2e%2e/main/main.mjs", "lib/%2e%2e/background.js", "content.js", "lib/..%5cx.js"]) {
    assert.equal(resolveFile(`skillbrew-proctor-ui://app/${bad}`), null, bad);
  }
  assert.equal(resolveFile("skillbrew-proctor-ui://other/popup.html"), null);
  const serve = createUiHandler({ engineDir: path.join(root, "src/engine"), build: { DEV: false } });
  const site = "https://app.skillbrew.io";
  const calib = await serve({ url: "skillbrew-proctor-ui://app/calibrate.html" }, site);
  assert.match(calib.headers.get("content-security-policy"), /frame-ancestors https:\/\/app\.skillbrew\.io$/, "the connected site and no other");
  assert.equal(calib.headers.get("referrer-policy"), "no-referrer");
  assert.match((await serve({ url: "skillbrew-proctor-ui://app/calibrate.html" })).headers.get("content-security-policy"), /frame-ancestors 'none'/);
  for (const own of ["popup.html", "timeline.html", "ready.html", "finishing.html"]) {
    assert.equal((await serve({ url: `skillbrew-proctor-ui://app/${own}` })).status, 200, own);
    assert.equal((await serve({ url: `skillbrew-proctor-ui://app/${own}` }, site)).status, 404, `${own} is never served to the browser`);
  }
  assert.match(await calib.text(), /<script src="sb-page.js">/);
  const popup = await serve({ url: "skillbrew-proctor-ui://app/popup.html" });
  assert.match(popup.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  for (const f of ["vendor/mediapipe/vision_bundle.mjs", "vendor/mediapipe/wasm/vision_wasm_internal.wasm", "vendor/models/face_landmarker.task", "vendor/gaze/calibration.js", "lib/warmup.js"]) {
    assert.equal((await serve({ url: `skillbrew-proctor-ui://app/${f}` })).status, 200, f);
  }
});

test("the store keeps state, events and outboxes together and survives a damaged file", async () => {
  globalThis.SBDataDir = path.join(mkdtempSync(path.join(tmpdir(), "sb-")), "engine");
  assert.deepEqual(await idbGetMany(["state", "lockdown"]), { state: undefined, lockdown: undefined });
  const state = { seq: 1 };
  const write = idbSetMany({ state, events: [1], outboxes: [] });
  state.seq = 99; // changed after the call: the value at the call counts
  await write;
  await idbSetMany({ lockdown: { active: true, client_key: "k" } });
  await idbSetMany({ state: { seq: 2 } }); // part of a group keeps the rest
  assert.deepEqual(await idbGetMany(["state", "events", "outboxes", "lockdown"]), { state: { seq: 2 }, events: [1], outboxes: [], lockdown: { active: true, client_key: "k" } });
  const file = path.join(globalThis.SBDataDir, "lockdown.json");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  writeFileSync(file, '{"half');
  assert.equal((await idbGetMany(["lockdown"])).lockdown, undefined);
  await assert.rejects(idbSetMany({ "../x": 1 }));
});

test("a page reaches only the allowed system-check routes", async () => {
  const v = (payload) => globalThis.SBBridge.validatePayload("agent_request", payload);
  assert.deepEqual(v({ route: "browser", body: { action: "close", extra: 1 } }).value, { route: "browser", body: { action: "close" } });
  assert.deepEqual(v({ route: "browser", body: { action: "check", marker: "sb-12345678", origin: "https://evil.example" } }).value.body, { action: "check", marker: "sb-12345678" });
  assert.deepEqual(v({ route: "guard", body: { enabled: true, marker: "x\ny" } }).value.body, { enabled: true });
  for (const bad of [{ route: "uninstall" }, { route: "toString" }, { route: "browser", body: { action: "x" } }, { route: "session", body: { session_id: "a b" } }, { route: "session", body: { session_id: "enr-1", key: "a\r\nX: 1" } }, {}]) {
    assert.equal(v(bad).ok, false, JSON.stringify(bad));
  }
  const calls = [];
  const markers = [];
  const agent = createAgent({ host: { agentRequest: async (...a) => (calls.push(a), { status: 200, body: { ok: true, status: "clean" } }), pullToFront: () => true, setMarker: (m) => markers.push(m) } });
  assert.equal((await agent.request("browser", { action: "close" }, { locked: true, testTab: false })).error, "forbidden");
  assert.equal((await agent.request("guard", { enabled: false, marker: "sb-12345678" }, { locked: true, testTab: true })).managed_by, "app");
  assert.deepEqual(markers, ["sb-12345678"], "a page loaded again has a new marker; another page cannot set one");
  assert.deepEqual(calls, []); // a page cannot switch the guard off
  assert.equal((await agent.request("browser", { action: "check" }, { locked: false, testTab: false, origin: "https://app.skillbrew.io" })).status, "clean");
  assert.deepEqual(calls[0], ["POST", "/browser", { action: "check", origin: "https://app.skillbrew.io" }]);
  const down = createAgent({ host: { agentRequest: async () => ({ status: 0, body: {} }) } });
  assert.equal((await down.request("status", {}, {})).error, "agent_missing");
});

function fakeAgent(options = {}) {
  const calls = [];
  let n = 0;
  let guard = false;
  const agent = createAgentProcess({
    ...options,
    ingestUrl: "u",
    command: () => ({ cmd: "x", args: [] }),
    fetchFn: async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname === "/guard") guard = JSON.parse(init.body).enabled;
      calls.push([init.method, pathname, init.body]);
      return { status: 200, json: async () => ({ ok: true, focus_guard: { enabled: guard } }) };
    },
    spawn: () => {
      n += 1;
      guard = false;
      const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      p.stdin = Object.assign(new PassThrough(), { end: () => p.emit("exit", 0) });
      setImmediate(() => p.stdout.write('{"ready": true, "port": 1234}\n'));
      return p;
    },
  });
  return { agent, calls, starts: () => n };
}

test("after the app restarted in the middle of a test, its agent belongs to that test again, and only to that one", async () => {
  const saved = [];
  const first = fakeAgent({ onSession: (s) => saved.push(structuredClone(s)) });
  await first.agent.start();
  // The address the app itself gives the agent for a page of this site (what lockedSession() in the engine looks up).
  let url = null;
  await createAgent({ host: { siteOf: (o) => siteOf(CONFIG, o), agentRequest: async (_m, _p, b) => ((url = b.ingest_url), { status: 200, body: {} }) } }).request("session", { session_id: "enr-1" }, { origin: "https://app.skillbrew.ai" });
  assert.equal(url, siteOf(CONFIG, "https://app.skillbrew.ai").ingestUrl);
  await first.agent.request("POST", "/session", { session_id: "enr-1", ingest_url: url });
  await first.agent.request("POST", "/session", { session_id: "enr-1", key: "k", ingest_url: url });
  await first.agent.request("POST", "/session", { session_id: "enr-1", ingest_url: url }); // the page was loaded again
  assert.deepEqual(saved.at(-1), { session_id: "enr-1", key: "k", ingest_url: url }, "the key is kept");
  await first.agent.stop();

  const next = fakeAgent();
  const start = next.agent.start();
  const locked = { sessionId: "enr-1", ingestUrl: url };
  for (const other of [null, undefined, "x", { session_id: "enr-2", key: "k", ingest_url: url }, { session_id: "enr-1", key: "k", ingest_url: IO.ingestUrl }, { session_id: "enr-1", ingest_url: url }]) {
    assert.equal(await next.agent.resume(other, locked), false, JSON.stringify(other));
  }
  assert.equal(await next.agent.resume(saved.at(-1), { sessionId: null, ingestUrl: null }), false, "no test is locked");
  assert.ok(!next.calls.some(([, p]) => p === "/session"));
  assert.equal(await next.agent.resume(saved.at(-1), locked), true);
  await start;
  assert.deepEqual(JSON.parse(next.calls.find(([, p]) => p === "/session")[2]), saved.at(-1));
  await next.agent.stop();
});

test("the focus guard follows the test page: off while it is gone, on again with the sitting when it is back", async () => {
  const { agent, calls } = fakeAgent();
  const page = { origin: "https://app.skillbrew.ai", marker: "sb-11111111" };
  const sync = async (locked, p) => {
    calls.length = 0;
    await agent.syncGuard(locked, p);
    return calls.filter(([, path]) => path !== "/status").map(([, path, body]) => [path, JSON.parse(body)]);
  };
  await agent.start();
  await agent.request("POST", "/session", { session_id: "enr-1", key: "k" });
  assert.deepEqual((await sync(true, page)).at(-1), ["/guard", { enabled: true, ...page }]);
  assert.deepEqual(await sync(true, page), [], "nothing is sent again while nothing changed");
  const reloaded = { ...page, marker: "sb-22222222" };
  assert.deepEqual(await sync(true, reloaded), [["/guard", { enabled: true, ...reloaded }]]);
  assert.deepEqual(await sync(true, { origin: null }), [["/guard", { enabled: false }]], "never hold the candidate in a browser without the test");
  assert.deepEqual(await sync(true, { origin: null }), []);
  assert.deepEqual(await sync(true, reloaded), [["/session", { session_id: "enr-1", key: "k" }], ["/guard", { enabled: true, ...reloaded }]]);
  assert.deepEqual(await sync(false, page), [["/guard", { enabled: false }]]);
  await agent.stop();
});

test("the next test gets its system checks back, without anything of the previous one", async () => {
  const { agent, calls, starts } = fakeAgent();
  const PAGE = { origin: "https://app.skillbrew.ai", marker: "sb-12345678" };
  await agent.start();
  await agent.request("POST", "/session", { session_id: "enr-1", key: "old" });
  await agent.syncGuard(true, PAGE);
  await agent.stop(); // the end of the first test
  assert.equal(agent.isRunning(), false);
  calls.length = 0;
  await agent.syncGuard(true, PAGE); // the next one is locked
  assert.equal(agent.isRunning(), true);
  assert.equal(starts(), 2);
  assert.ok(!calls.some(([, p]) => p === "/session"), "the old test must not be bound again");
  assert.ok(calls.some(([, p, body]) => p === "/guard" && body.includes("true")));
  await agent.stop();
});

// Starts the real agent. Read-only calls only: never /guard or /browser, which would close this machine's browsers.
test("the real agent starts embedded, answers only with the secret, and ends with the app", { timeout: 60000 }, async (t) => {
  let child;
  let used;
  const agent = createAgentProcess({
    spawn: (...a) => (child = spawn(...a)),
    ingestUrl: "http://127.0.0.1:9/ingest",
    command: () => ({ cmd: process.platform === "win32" ? "python" : "python3", args: [path.join(root, "../proctor-agent/agent.py")] }),
    fetchFn: (url, init) => ((used = { url, init }), fetch(url, init)),
  });
  t.after(() => agent.stop());
  assert.equal(await agent.start(), true);
  assert.equal((await agent.request("GET", "/health")).body.managed, false);
  assert.ok(!child.spawnargs.join(" ").includes(used.init.headers[SECRET_HEADER]), "the secret must not be on the command line");
  assert.equal((await fetch(used.url)).status, 401);
  const gone = new Promise((r) => child.once("exit", r));
  await agent.stop();
  assert.equal(await gone, 0);
  assert.equal((await agent.request("GET", "/health")).status, 0);
});
