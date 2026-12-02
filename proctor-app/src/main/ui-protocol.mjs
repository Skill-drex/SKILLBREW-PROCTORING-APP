// Serves the app's own pages from src/engine/: status, timeline and the end as skillbrew-proctor-ui://app/<file> in the
// app's windows, and calibration over page-link.mjs, where only the connected test page may frame it.
// Only the files those pages need.
import { readFile } from "node:fs/promises";
import path from "node:path";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".wasm": "application/wasm", ".task": "application/octet-stream" };
const PAGES = ["ready.html", "calibrate.html", "popup.html", "timeline.html", "finishing.html"];
const FILES = new Set([...PAGES, "calibrate.js", "calibrate.css", "popup.js", "timeline.js", "ui.css", "classify.js", "sb-page.js"]);

// Gives the page the small part of `chrome` it uses: on top of the preload script in the app's own windows, over HTTP
// (its own address, so its own token) when the test page frames it.
const pageScript = (build, framed) => `(() => {
  const host = ${framed ? `{ sendMessage: (msg) => fetch("message", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg) }).then((r) => r.json()) }` : "globalThis.sbHost"};
  Object.defineProperty(globalThis, "SBBuild", { value: Object.freeze(${JSON.stringify(build)}) });
  const value = Object.freeze({ runtime: Object.freeze({
    id: "skillbrew-proctor",
    getURL: (p) => new URL(String(p).replace(/^\\/+/, ""), location.href.replace(/[^/]*([?#].*)?$/, "")).toString(),
    sendMessage: (msg) => host.sendMessage(msg),
    connect: () => ({ postMessage() {}, disconnect() {}, onDisconnect: { addListener() {} } }),
  }) });
  Object.defineProperty(globalThis, "chrome", { value, configurable: true });
})();`;

export function resolveFile(url) {
  let name;
  try {
    const u = new URL(url);
    if (u.host !== "app") return null;
    name = decodeURIComponent(u.pathname).replace(/^\/+/, "");
  } catch {
    return null;
  }
  if (name.includes("\\") || name.includes("\0") || path.posix.normalize(name) !== name || name.startsWith("..")) return null;
  if (!FILES.has(name) && !/^(lib|vendor)\/[\w./-]+$/.test(name)) return null;
  return Object.hasOwn(TYPES, path.extname(name)) ? name : null;
}

export function createUiHandler({ engineDir, build }) {
  /** framedBy: the test page's origin (calibration only), or nothing for the app's own windows. */
  return async (request, framedBy = null) => {
    const name = resolveFile(request.url);
    const page = PAGES.includes(name);
    if (!name || (framedBy && page && name !== "calibrate.html")) return new Response("not found", { status: 404 });
    const headers = {
      "Content-Type": TYPES[path.extname(name)],
      "Content-Security-Policy": `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${framedBy && page ? framedBy : "'none'"}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer", // the calibration address carries its token
    };
    if (name === "sb-page.js") return new Response(pageScript(build, !!framedBy), { headers });
    try {
      let body = await readFile(path.join(engineDir, name));
      if (page) body = body.toString("utf8").replace(/<meta charset="utf-8">/, '$&<script src="sb-page.js"></script>');
      return new Response(body, { headers });
    } catch {
      return new Response("not found", { status: 404 });
    }
  };
}
