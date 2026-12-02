// The browser <-> app connection, over real HTTP.
import assert from "node:assert/strict";
import { request } from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { PAGE_ID_HEADER, PAGE_PORT, SECRET_HEADER, cleanState, createPageLink } from "../src/main/page-link.mjs";

const SITE = "https://app.skillbrew.ai";
const SECRET = "a".repeat(43);
const PAGE_ID = "page-one-0000000";
const STATE = { url: `${SITE}/assessment/1`, title: "Test", focused: true, visible: true, fullscreen: true, width: 1000, height: 700 };
let link;
let port;
let calls;
let locked;

// node:http, not fetch: fetch refuses to send its own Host and Origin.
const call = (path, { method = "POST", body, headers = {}, raw, onRequest } = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, agent: false, headers: { Origin: SITE, [SECRET_HEADER]: SECRET, [PAGE_ID_HEADER]: PAGE_ID, "Content-Type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    onRequest?.(req);
    req.end(raw ?? (method === "POST" ? JSON.stringify(body ?? {}) : undefined));
  });
const poll = (extra = {}, opts = {}) => call("/page/poll", { body: { state: STATE, ...extra }, ...opts });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  calls = { messages: [], ui: [], replies: [], gone: 0 };
  locked = null;
  link = createPageLink({
    isAllowedOrigin: (o) => /^https:\/\/([a-z0-9-]+\.)*skillbrew\.(ai|io)$/.test(o),
    isLocked: () => !!locked,
    lockedOrigin: () => locked,
    onMessage: async (msg, page) => (calls.messages.push([msg, page]), { ok: true, echo: msg.type }),
    onUiMessage: async (msg) => (calls.ui.push(msg), { ok: true }),
    onReply: (r) => calls.replies.push(r),
    onState: () => {},
    onGone: () => (calls.gone += 1),
    serveUi: async (name) => new Response(`file ${name}`, { status: name === "calibrate.html" ? 200 : 404, headers: { "Content-Type": "text/plain" } }),
    pollWaitMs: 60,
    goneMs: 80,
  });
  port = await link.listen(0);
});
afterEach(() => link.close());

test("nothing is accepted before the link paired a page", async () => {
  assert.equal((await poll()).status, 403);
  assert.equal((await call("/page/message", { body: { type: "hello" } })).status, 403);
  assert.deepEqual(calls.messages, []);
});

test("pairing needs a strong secret and a SkillBrew site", () => {
  for (const bad of [undefined, "", "short", "a".repeat(42), `${"a".repeat(42)}!`, "a".repeat(129)]) assert.equal(link.setPair({ secret: bad, origin: SITE }), false, String(bad));
  for (const bad of [undefined, "https://evil.example", "http://app.skillbrew.ai", "https://skillbrew.ai.evil.example", "null"]) assert.equal(link.setPair({ secret: SECRET, origin: bad }), false, String(bad));
  assert.equal(link.setPair({ secret: SECRET, origin: SITE }), true);
});

test("a connected page reaches the engine, with the address the app checked", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  assert.equal((await call("/page/message", { body: { type: "hello" } })).status, 409, "not before the first poll");
  await poll();
  const r = await call("/page/message", { body: { type: "hello", url: "https://evil.example/" } });
  assert.deepEqual([r.status, r.json, r.headers["access-control-allow-origin"]], [200, { ok: true, echo: "hello" }, SITE]);
  assert.deepEqual(calls.messages[0][1], { url: STATE.url, origin: SITE });
});

test("another site, another tab, a wrong secret or a rebound host name is refused", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  await poll();
  const cases = [
    [403, { Origin: "https://evil.example" }], [403, { Origin: "https://app.skillbrew.io" }], [403, { Origin: "null" }],
    [401, { [SECRET_HEADER]: "b".repeat(43) }], [401, { [SECRET_HEADER]: "" }], [401, { [SECRET_HEADER]: `${SECRET}a` }],
    [403, { Host: "evil.example" }], [403, { Host: "127.0.0.1.evil.example" }], [403, { Host: "localhost@evil.example" }],
    [400, { "Content-Type": "text/plain" }], [400, { [PAGE_ID_HEADER]: "" }], [400, { [PAGE_ID_HEADER]: "a b" }],
  ];
  for (const [status, headers] of cases) {
    for (const path of ["/page/message", "/page/poll"]) {
      const r = await call(path, { body: { state: STATE }, headers });
      assert.equal(r.status, status, `${path} ${JSON.stringify(headers)}`);
      if (status === 403) assert.equal(r.headers["access-control-allow-origin"], undefined);
    }
  }
  assert.deepEqual(calls.messages, []);
});

test("the preflight allows only the paired site", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  const ok = await call("/page/poll", { method: "OPTIONS", headers: { [SECRET_HEADER]: "" } });
  assert.deepEqual([ok.status, ok.headers["access-control-allow-origin"], ok.headers["access-control-allow-private-network"]], [204, SITE, "true"]);
  assert.equal((await call("/page/poll", { method: "OPTIONS", headers: { Origin: "https://evil.example" } })).status, 403);
});

test("bad bodies, methods and paths are refused", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  await poll();
  for (const raw of ["", "{", "[]", "null", "5", JSON.stringify({ x: "a".repeat(300 * 1024) })]) assert.equal((await call("/page/message", { raw })).status, 400, raw.slice(0, 20));
  assert.equal((await call("/page/message", { method: "GET" })).status, 405);
  for (const path of ["/", "/status", "/session", "/browser", "/page/", "/page/message/x"]) assert.equal((await call(path)).status, 404, path);
});

test("the page's state is checked and must be on its own site", () => {
  for (const bad of [null, {}, { url: 5 }, { url: "nope" }, { url: "https://evil.example/" }, { url: `${SITE}/${"a".repeat(2100)}` }]) assert.equal(cleanState(bad, SITE), null);
  assert.deepEqual(cleanState({ url: `${SITE}/x`, title: 5, focused: "yes", fullscreen: 1, width: -1, height: Infinity, extra: 1 }, SITE), {
    url: `${SITE}/x`, title: "", userAgent: "", focused: false, visible: false, fullscreen: false, pageFullscreen: false, width: null, height: null, innerWidth: null, innerHeight: null, uploads: 0,
  });
});

test("messages reach a waiting page at once, in order, and only once", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  assert.equal(link.send({ n: 0 }), false, "no page yet");
  await poll();
  link.send({ n: 1 });
  link.send({ n: 2 });
  assert.deepEqual((await poll()).json.messages, [{ n: 1 }, { n: 2 }]);
  const started = Date.now();
  const pending = poll();
  await wait(20);
  link.send({ n: 3 });
  assert.deepEqual((await pending).json.messages, [{ n: 3 }]);
  assert.ok(Date.now() - started < 60, "it did not wait for the poll to run out");
  assert.deepEqual((await poll({ replies: [{ id: 1 }] })).json.messages, []);
  assert.deepEqual(calls.replies, [{ id: 1 }]);
});

test("a closed tab is noticed, a reload is not", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  await poll();
  await wait(30); // a reload: the next poll comes a moment later
  await poll();
  assert.equal(calls.gone, 0);
  let req;
  const closed = poll({}, { onRequest: (r) => (req = r) }).catch(() => null);
  await wait(20);
  req.destroy();
  await closed;
  await wait(130);
  assert.deepEqual([calls.gone, link.state()], [1, null]);
  assert.equal((await call("/page/message", { body: { type: "hello" } })).status, 409);
  await poll();
  assert.equal(link.state().url, STATE.url, "the page can come back");
});

test("a newer poll of the same page replaces the older one", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  const first = poll();
  await wait(10);
  const second = poll();
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal(calls.gone, 0);
});

test("a running test cannot be taken over by another site; its own site can pair again", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  await poll();
  locked = SITE;
  assert.equal(link.setPair({ secret: "c".repeat(43), origin: "https://app.skillbrew.io" }), false);
  assert.equal((await poll()).status, 200, "the test page is still connected");
  assert.equal(link.setPair({ secret: "c".repeat(43), origin: SITE }), true);
  assert.equal((await poll()).status, 401, "the old secret ended");
  assert.equal((await poll({}, { headers: { [SECRET_HEADER]: "c".repeat(43) } })).status, 200);
});

test("calibration needs its own token, which ends with the pairing", async () => {
  assert.equal(link.calibrationBase(), null);
  link.setPair({ secret: SECRET, origin: SITE });
  const base = new URL(link.calibrationBase()).pathname;
  const own = { Origin: `http://127.0.0.1:${port}`, Host: `127.0.0.1:${port}` };
  assert.equal((await call(`${base}calibrate.html`, { method: "GET" })).text, "file calibrate.html");
  assert.equal((await call(`/ui/${"x".repeat(43)}/calibrate.html`, { method: "GET" })).status, 404);
  assert.equal((await call(`${base}message`, { body: { type: "x" } })).status, 403, "not from the test page itself");
  assert.equal((await call(`${base}message`, { body: { type: "x" }, headers: own })).status, 200);
  assert.deepEqual(calls.ui, [{ type: "x" }]);
  link.setPair({ secret: "d".repeat(43), origin: SITE });
  assert.equal((await call(`${base}calibrate.html`, { method: "GET" })).status, 404);
});

test("a duplicated tab has the secret too, but cannot take over or act while the test page is open", async () => {
  link.setPair({ secret: SECRET, origin: SITE });
  const copy = { headers: { [PAGE_ID_HEADER]: "page-two-0000000" } };
  let req;
  const open = poll({}, { onRequest: (r) => (req = r) }).catch(() => null);
  await wait(15);
  assert.equal((await poll({}, copy)).status, 409);
  assert.equal((await call("/page/message", { body: { type: "lockdown_end" }, ...copy })).status, 409);
  assert.deepEqual(calls.messages, []);
  await open; // answered: the test page is about to ask again, which is not a gap to slip into
  assert.equal((await poll({}, copy)).status, 409);
  const again = poll({}, { onRequest: (r) => (req = r) }).catch(() => null);
  await wait(15);
  req.destroy(); // the test page was loaded again: its new page id is accepted at once
  await again;
  await wait(10);
  assert.equal((await poll({}, copy)).status, 200);
  assert.equal(calls.gone, 0);
  assert.equal((await poll()).status, 409, "the old page is the stranger now");
});

test("the page script uses the app's port, which is not the separately installed agent's", async () => {
  const { pageScript } = await import("../scripts/build-page.mjs");
  assert.ok(pageScript().includes(`port = ${PAGE_PORT}`));
  assert.notEqual(PAGE_PORT, 8791);
});

test("a page that just connected gets its first answer at once", async () => {
  link.close();
  link = createPageLink({ isAllowedOrigin: () => true, isLocked: () => false, lockedOrigin: () => null, onMessage: async () => ({}), onUiMessage: async () => ({}), onReply() {}, onState() {}, onGone() {}, serveUi: async () => new Response(""), pollWaitMs: 3000, goneMs: 5000 });
  port = await link.listen(0);
  link.setPair({ secret: SECRET, origin: SITE });
  const started = Date.now();
  assert.deepEqual((await poll()).json, { ok: true, messages: [] });
  assert.ok(Date.now() - started < 1000, "it does not wait for a message first");
});

test("the page scripts start once the app has answered, and ask again after the connection was lost", async () => {
  const { pageScript } = await import("../scripts/build-page.mjs");
  const sent = [];
  const states = [];
  let windowFull = false;
  let up = false;
  let state = { active: true, policy: null, action: "hold" };
  let nextPoll = [];
  const shown = [];
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  const target = () => ({ addEventListener() {}, removeEventListener() {} });
  const element = () => ({ style: {}, dataset: {}, remove() {}, appendChild() {} });
  const doc = { ...target(), title: "t", visibilityState: "visible", fullscreenElement: null, hasFocus: () => true, activeElement: null, createElement: element, documentElement: element(), body: element() };
  const timers = [];
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype = { open() {}, send() {} };
  const ctx = {
    ...target(), console, crypto: globalThis.crypto, URL, Promise, JSON, Map, WeakMap, Set, Object, Array, Number, String, Date, Error, RegExp, performance, XMLHttpRequest, document: doc,
    location: { hostname: "app.skillbrew.ai", href: STATE.url, origin: SITE }, navigator: { platform: "MacIntel", userAgent: "UA" }, screen: { width: 1, height: 1 },
    matchMedia: (q) => ({ matches: q === "(display-mode: fullscreen)" && windowFull }),
    innerWidth: 1, innerHeight: 1, outerWidth: 1, outerHeight: 1, devicePixelRatio: 1,
    setTimeout: (fn, ms) => timers.push([fn, ms]), clearTimeout() {}, setInterval() {}, clearInterval() {}, postMessage: (m) => shown.push(m),
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body);
      sent.push(path === "/page/poll" ? "poll" : body.type);
      if (path === "/page/poll") states.push(body.state.fullscreen);
      if (!up) throw new TypeError("Failed to fetch");
      if (path === "/page/poll") return nextPoll.length ? { ok: true, json: async () => ({ ok: true, messages: nextPoll.shift() }) } : new Promise((_, reject) => (ctx.dropPoll = () => reject(new TypeError("gone"))));
      return { ok: true, json: async () => (body.type === "sb:lockdown-get" ? { ok: true, ...state } : { ok: true, on: true }) };
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.top = ctx;
  const { createContext, runInContext } = await import("node:vm");
  createContext(ctx);
  const settle = () => new Promise((r) => setTimeout(r, 15));
  const retry = async () => (timers.splice(0).forEach(([fn]) => fn()), settle());
  runInContext(pageScript(), ctx);
  let connected = false;
  ctx.SkillbrewProctor.connect({ secret: SECRET }).then(() => (connected = true));
  await settle();
  assert.deepEqual([sent, connected], [["poll"], false], "nothing but the poll before the app is there");
  assert.deepEqual(states, [false], "a page as large as the screen is not fullscreen");
  up = true;
  windowFull = true; // F11: the toolbar may stay, so the page is smaller than the screen
  nextPoll = [[]];
  await retry();
  assert.equal(states[1], true);
  assert.equal(connected, true);
  assert.equal(sent.filter((t) => t === "sb:lockdown-get").length, 1);
  assert.equal(shown.filter((m) => m.source === "sb-lockdown").at(-1)?.action, "hold", "a page loaded again in the middle of a test is covered again");
  up = false;
  ctx.dropPoll();
  await settle();
  await retry();
  state = { active: true, policy: null, action: "warn" };
  up = true;
  nextPoll = [[]];
  await retry();
  assert.equal(sent.filter((t) => t === "sb:lockdown-get").length, 2);
  assert.equal(shown.filter((m) => m.source === "sb-lockdown").at(-1)?.action, "warn");
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
});
