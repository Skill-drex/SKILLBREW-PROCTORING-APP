const $ = (id) => document.getElementById(id);
let current = null;
let outboxCount = 0;

// Open port: keeps the service worker alive while the popup is open.
const port = chrome.runtime.connect({ name: "sb-keepalive" });
setInterval(() => { try { port.postMessage({ t: Date.now() }); } catch {} }, 20000);

function render(st) {
  current = st;
  const active = !!st?.session?.active;
  $("status").textContent = active ? "Recording" : "Not recording";
  $("sid").textContent = st?.session?.session_id ? `session: ${st.session.session_id}` : "";
  $("toggle").textContent = active ? "Stop session" : "Start session";
  $("toggle").className = active ? "stop" : "";
  const c = st?.counters || {};
  const awaySecs = active && st.focus?.leftAt ? Math.round((Date.now() - st.focus.leftAt) / 1000) : 0;
  $("c-tabs").textContent = c.tabSwitches ?? 0;
  $("c-focus").textContent = c.focusLeftCount ?? 0;
  $("c-secs").textContent = (c.focusLeftSeconds ?? 0) + awaySecs;
  $("c-flag").textContent = c.flaggedSites ?? 0;
  $("c-disp").textContent = c.displays ?? 0;
  const ing = st?.ingest;
  $("ingest").textContent = ing?.failures ? `ingest failing (${ing.failures})` : ing?.lastOkAt ? "ingest ok" : "";
  const warnings = [];
  if (st?.dropped > 0) warnings.push(`${st.dropped} events dropped (ingest down)`);
  if (ing?.anomaly) warnings.push(`ingest: ${ing.duplicates} duplicate(s), ${ing.notAccepted} not accepted`);
  if (ing?.rejected > 0) warnings.push(`${ing.rejected} event(s) rejected by ingest (4xx) and skipped`);
  if (outboxCount > 0) warnings.push(`${outboxCount} earlier session(s) still being sent`);
  $("warn").textContent = warnings.join("; ");
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: "sb:get-state" }).catch(() => null);
  if (!res?.ok) return;
  outboxCount = res.outboxes || 0;
  render(res.state);
}

$("toggle").addEventListener("click", async () => {
  $("toggle").disabled = true;
  const active = !!current?.session?.active;
  await chrome.runtime.sendMessage(active ? { type: "sb:stop" } : { type: "sb:start", session_id: crypto.randomUUID() });
  $("toggle").disabled = false;
  refresh();
});

// The desktop app (lib/agent.js through the worker): running, or a link to the install page.
async function refreshAgent() {
  const a = await chrome.runtime.sendMessage({ type: "sb:agent-status" }).catch(() => null);
  if (!a?.ok) return;
  $("agent").textContent = a.running ? `running${a.version ? ` (${a.version})` : ""}` : "not running";
}

setInterval(() => current && render(current), 1000);
setInterval(refreshAgent, 5000);
refreshAgent();
setInterval(refresh, 2000);
refresh();
