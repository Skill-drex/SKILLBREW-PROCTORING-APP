// Event envelope builder, severity mapping and small URL helpers. Pure module.

export function createEventBuilder({ startSeq = 0, now = Date.now } = {}) {
  let seq = startSeq;
  return {
    build(type, payload = {}) {
      seq += 1;
      return { seq, type, t_wall: now(), t_mono: null, payload };
    },
    get seq() {
      return seq;
    },
  };
}

export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Query string and fragment can carry tokens (OAuth codes, magic links, signed URLs): recorded URLs keep only the
// scheme, host and path. Credentials are dropped; data: / javascript: URLs keep only their scheme.
export function redactUrl(url) {
  if (typeof url !== "string" || !url) return "";
  let u;
  try {
    u = new URL(url);
  } catch {
    return url.split(/[?#]/)[0].slice(0, 2048);
  }
  if (u.protocol === "data:" || u.protocol === "javascript:") return u.protocol;
  const hierarchical = url.slice(u.protocol.length).startsWith("//");
  return (hierarchical ? `${u.protocol}//${u.host}${u.pathname}` : `${u.protocol}${u.pathname.split(/[?#]/)[0]}`).slice(0, 2048);
}

// A page without a <title> shows its URL as the tab title: strip the query and fragment there too.
export function redactTitle(title) {
  const t = String(title ?? "");
  return /^\S+$/.test(t) && /^([a-z][\w+.-]*:\/\/)?[^\s/?#]+[/?#]/i.test(t) ? t.split(/[?#]/)[0] : t;
}

// File name without directory (never expose the full local path).
export function baseName(path) {
  return String(path || "").split(/[\\/]/).pop();
}

export function isNewTabUrl(url) {
  return /^(chrome:\/\/(newtab|new-tab-page)\/?|chrome-search:\/\/local-ntp\/|about:newtab)/i.test(url || "");
}

export function isFlagged(event) {
  return event?.payload?.flagged === true;
}

// Severity drives timeline colour: high | medium | low | info.
export function severityOf(event) {
  const p = event?.payload || {};
  if (p.flagged) return "high";
  switch (event?.type) {
    case "FOCUS_LEFT_CHROME":
      return "high";
    case "EXTENSION_INSTALLED":
    case "EXTENSION_ENABLED":
      return "high";
    case "EXTENSIONS_SNAPSHOT":
      return (p.extensions || []).some((e) => e.development) ? "high" : "info";
    case "DISPLAYS_SNAPSHOT":
    case "DISPLAY_CHANGED":
      return p.count > 1 || p.mirroring ? "high" : "info";
    case "PAGE_CLIPBOARD":
      return p.action === "paste" ? "high" : "medium";
    case "PAGE_VISIBILITY":
      return p.visibility === "hidden" ? "medium" : "low";
    case "PAGE_PRINT":
    case "DOWNLOAD_CREATED":
    case "DOWNLOAD_NAMED":
    case "NEW_TAB_PAGE":
    case "EXTENSION_UNINSTALLED":
    case "EXTENSION_DISABLED":
      return "medium";
    case "IDLE_STATE":
      return p.state === "active" ? "low" : "medium";
    case "WINDOW_STATE":
      return p.state === "minimized" ? "medium" : "low";
    case "PAGE_FULLSCREEN":
      return p.fullscreen ? "low" : "medium";
    case "TAB_ACTIVATED":
    case "TAB_CREATED":
    case "TAB_REMOVED":
    case "TAB_REPLACED":
    case "TAB_MOVED":
    case "TAB_UPDATED":
    case "NAV_COMMITTED":
    case "WINDOW_CREATED":
    case "WINDOW_REMOVED":
    case "FOCUS_RETURNED":
      return "low";
    default:
      return "info";
  }
}
