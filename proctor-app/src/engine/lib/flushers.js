// One flusher (lib/sender.js) per ingest server. skillbrew.ai and skillbrew.io are separate servers: each run's events go
// only to the server its sitting belongs to, and a server that is down must not hold up the events of the other.
import { createFlusher } from "./sender.js";

/**
 * options: createFlusher's, except
 *   urlOf(target)          -> the target's ingest URL
 *   onResponse(body, key, url)
 * status is the one of `currentUrl()`.
 */
export function createFlushers({ getTargets, urlOf, currentUrl, onResponse = () => {}, ...options }) {
  const byUrl = new Map();
  const forUrl = (url) => {
    if (!byUrl.has(url)) {
      byUrl.set(url, createFlusher({
        ...options,
        getUrl: () => url,
        getTargets: async () => (await getTargets()).filter((t) => urlOf(t) === url),
        onResponse: (body, key) => onResponse(body, key, url),
      }));
    }
    return byUrl.get(url);
  };
  return {
    get status() {
      return forUrl(currentUrl()).status;
    },
    /** -> the result for the current server, with `sent` / `dropped` summed over all of them. */
    async flush(opts) {
      const current = currentUrl();
      const urls = [...new Set([current, ...(await getTargets()).map(urlOf)])];
      const results = await Promise.all(urls.map((url) => forUrl(url).flush(opts)));
      const sum = (k) => results.reduce((n, r) => n + (r[k] ?? 0), 0);
      return { ...results[urls.indexOf(current)], sent: sum("sent"), dropped: sum("dropped") };
    },
  };
}
