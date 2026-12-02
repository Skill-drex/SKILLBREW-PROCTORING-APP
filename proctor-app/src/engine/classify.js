// Host / URL classification for AI assistants and cheating-reference sites.
// Pure module: used by the service worker, options page and tests.

export const DEFAULT_AI_HOSTS = [
  "chatgpt.com",
  "chat.openai.com",
  "claude.ai",
  "gemini.google.com",
  "copilot.microsoft.com",
  "perplexity.ai",
  "chat.deepseek.com",
  "poe.com",
  "you.com",
  "phind.com",
];

// Solution / editorial pages of coding-practice sites. Matched by host suffix + path.
export const REFERENCE_RULES = [
  { host: "leetcode.com", pathRe: /\/(solutions?|discuss|editorial)(\/|$)/i },
  { host: "leetcode.cn", pathRe: /\/(solutions?|discuss|editorial)(\/|$)/i },
  { host: "geeksforgeeks.org", pathRe: /./ },
];

export function normalizeHost(entry) {
  let h = String(entry || "").trim().toLowerCase();
  if (!h) return "";
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "");
  return h.replace(/^www\./, "");
}

export function normalizeHostList(textOrArray) {
  const raw = Array.isArray(textOrArray) ? textOrArray : String(textOrArray || "").split(/[\s,]+/);
  return [...new Set(raw.map(normalizeHost).filter(Boolean))];
}

export function hostMatches(host, pattern) {
  const h = normalizeHost(host);
  return !!h && !!pattern && (h === pattern || h.endsWith("." + pattern));
}

export function classifyUrl(url, aiHosts = DEFAULT_AI_HOSTS) {
  let host = "";
  let pathname = "";
  try {
    const u = new URL(url);
    host = u.hostname;
    pathname = u.pathname;
  } catch {
    return { category: "other", flagged: false };
  }
  if (aiHosts.some((p) => hostMatches(host, p))) return { category: "ai", flagged: true };
  for (const rule of REFERENCE_RULES) {
    if (hostMatches(host, rule.host) && rule.pathRe.test(pathname)) {
      return { category: "reference", flagged: true };
    }
  }
  return { category: "other", flagged: false };
}

export function classifyHost(host, aiHosts = DEFAULT_AI_HOSTS) {
  return classifyUrl(`https://${host}/`, aiHosts);
}
