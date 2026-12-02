// First part of the browser script (scripts/build-page.mjs joins it with the page scripts of src/engine/). It runs in
// the test page itself: a web page has no separate world for it, so nothing here is trusted by the app or the server.
// Connects the page to the app on this computer (src/main/page-link.mjs) and gives the page scripts the `chrome` they use.
const RETRY_MS = 1000;
const WATCH_MS = 1000;
const UPLOAD_METHODS = ["PUT", "POST", "PATCH"];
const messageListeners = [];
const storageListeners = [];
let uploads = 0;
let replies = [];
let latest = 0; // only the newest request goes on; the app answers an older one at once
let sentState = "";
let connected = false;
let lost = false;
const pageId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const realFetch = globalThis.fetch.bind(globalThis);

async function post(path, body) {
  const res = await realFetch(`http://127.0.0.1:${port}/page/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-SB-Page-Secret": secret, "X-SB-Page-Id": pageId },
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "omit",
    targetAddressSpace: "loopback",
  });
  if (!res.ok) throw new Error(`app answered ${res.status}`);
  return res.json();
}

const chrome = {
  runtime: {
    sendMessage: (msg) => post("message", msg),
    connect: () => ({ postMessage() {}, disconnect() {}, onMessage: { addListener() {} }, onDisconnect: { addListener() {} } }),
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
  },
  storage: {
    local: { get: () => post("message", { type: "sb:get-recording" }).then((r) => ({ sb_recording: { on: r?.on === true } })) },
    onChanged: { addListener: (fn) => storageListeners.push(fn) },
  },
};

// The browser window in fullscreen (F11) counts like the page in fullscreen. Sizes do not tell: its toolbar may stay.
const isFullscreen = () => !!document.fullscreenElement || globalThis.matchMedia("(display-mode: fullscreen)").matches;
const pageState = () => ({
  url: location.href,
  title: document.title,
  userAgent: navigator.userAgent,
  focused: document.hasFocus(),
  visible: document.visibilityState === "visible",
  fullscreen: isFullscreen(),
  pageFullscreen: !!document.fullscreenElement,
  width: globalThis.outerWidth,
  height: globalThis.outerHeight,
  innerWidth: globalThis.innerWidth,
  innerHeight: globalThis.innerHeight,
  uploads,
});

function receive({ id, msg, storage }) {
  if (storage) return storageListeners.forEach((fn) => fn(storage, "local"));
  let answered = false;
  let value;
  for (const fn of messageListeners) {
    try {
      fn(msg, {}, (v) => {
        if (!answered) value = v;
        answered = true;
      });
    } catch (err) {
      console.warn("[sb]", err);
    }
  }
  replies.push({ id, answered, value });
  return undefined;
}

// What the page missed while the app could not be reached (it was restarted, for one).
async function catchUp() {
  const [lockdown, recording] = await Promise.all([post("message", { type: "sb:lockdown-get" }), post("message", { type: "sb:get-recording" })]);
  if (lockdown?.ok) messageListeners.forEach((fn) => fn({ ...lockdown, type: "sb:lockdown" }, {}, () => {}));
  if (recording?.ok) storageListeners.forEach((fn) => fn({ sb_recording: { newValue: { on: recording.on === true } } }, "local"));
}

async function poll() {
  const mine = ++latest;
  const state = pageState();
  sentState = JSON.stringify(state);
  const sending = replies;
  replies = [];
  try {
    const { messages } = await post("poll", { state, replies: sending });
    if (!connected) {
      // Not earlier: the page scripts ask for the current state once, when they start.
      connected = true;
      runPageScripts();
      onConnected();
    } else if (lost) catchUp().catch(() => (lost = true));
    lost = false;
    messages.forEach(receive); // also from an older request: a message is delivered only once
    if (replies.length || mine === latest) void poll();
  } catch {
    lost = true;
    if (mine === latest) setTimeout(() => mine === latest && poll(), RETRY_MS);
  }
}

// A new request, never a cancelled one: the app may just have answered it, and that message would be lost.
const update = () => {
  if (JSON.stringify(pageState()) !== sentState) void poll();
};

// The app waits for the end of the recording upload before it closes and removes itself.
const uploading = (method) => UPLOAD_METHODS.includes(String(method ?? "GET").toUpperCase());
const track = (change) => {
  uploads += change;
  update();
};
globalThis.fetch = (input, init) => {
  const sent = realFetch(input, init);
  if (!uploading(init?.method ?? input?.method)) return sent;
  track(1);
  const done = () => track(-1);
  sent.then(done, done);
  return sent;
};
const { open: xhrOpen, send: xhrSend } = XMLHttpRequest.prototype;
const xhrMethods = new WeakMap();
XMLHttpRequest.prototype.open = function (method, ...rest) {
  xhrMethods.set(this, method);
  return xhrOpen.call(this, method, ...rest);
};
XMLHttpRequest.prototype.send = function (...args) {
  if (uploading(xhrMethods.get(this))) {
    track(1);
    this.addEventListener("loadend", () => track(-1), { once: true });
  }
  return xhrSend.apply(this, args);
};

for (const type of ["focus", "blur", "resize"]) globalThis.addEventListener(type, () => setTimeout(update, 0));
for (const type of ["visibilitychange", "fullscreenchange"]) document.addEventListener(type, update);
setInterval(update, WATCH_MS); // what has no event: the address of a single-page app, its title
