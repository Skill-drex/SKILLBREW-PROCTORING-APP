import { severityOf, isFlagged } from "./lib/events.js";

const $ = (id) => document.getElementById(id);
const RANK = { info: 0, low: 1, medium: 2, high: 3 };
let all = [];
let instanceId = null;
let lastSeq = 0;
let lastResponse = null;

function summary(ev) {
  const p = ev.payload || {};
  const bits = [p.host, p.title, p.state, p.transition_type, p.action && `${p.action} (${p.length})`, p.visibility, p.name, p.filename, p.duration_ms != null && `${Math.round(p.duration_ms / 1000)}s away`];
  return bits.filter(Boolean).join(" | ");
}

function render() {
  const type = $("type").value;
  const flaggedOnly = $("flagged").checked;
  const minSev = RANK[$("sev").value] ?? -1;
  const showHb = $("hb").checked;
  const list = $("list");
  list.replaceChildren();
  let n = 0;
  for (const ev of all) {
    if (type && ev.type !== type) continue;
    if (flaggedOnly && !isFlagged(ev)) continue;
    if (!showHb && ev.type === "HEARTBEAT" && type !== "HEARTBEAT") continue;
    const sev = severityOf(ev);
    if (RANK[sev] < minSev) continue;
    n++;
    const div = document.createElement("div");
    div.className = `ev ${sev}`;
    const head = document.createElement("div");
    head.className = "head";
    const t = document.createElement("span");
    t.className = "mono";
    t.textContent = `#${ev.seq} ${new Date(ev.t_wall).toLocaleTimeString()}`;
    const ty = document.createElement("span");
    ty.className = "type";
    ty.textContent = ev.type;
    head.append(t, ty);
    if (isFlagged(ev)) {
      const b = document.createElement("span");
      b.className = "badge";
      b.textContent = `FLAGGED ${ev.payload.category}`;
      head.append(b);
    }
    const s = document.createElement("span");
    s.className = "muted";
    s.textContent = summary(ev);
    head.append(s);
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(ev.payload);
    div.append(head, pre);
    list.append(div);
  }
  $("count").textContent = `${n} of ${all.length} events`;
}

function syncTypes() {
  const sel = $("type");
  const cur = sel.value;
  const types = [...new Set(all.map((e) => e.type))].sort();
  sel.replaceChildren(new Option("all", ""), ...types.map((t) => new Option(t, t)));
  sel.value = types.includes(cur) ? cur : "";
}

// Incremental: asks the background only for events newer than lastSeq (reset when the session run changes).
async function load() {
  const res = await chrome.runtime.sendMessage({ type: "getEvents", since: lastSeq, instance_id: instanceId }).catch(() => null);
  if (!res?.ok) return;
  lastResponse = res;
  if (res.reset) all = [];
  instanceId = res.instance_id;
  if (!res.reset && !res.events.length) return;
  all = all.concat(res.events);
  lastSeq = all.length ? all[all.length - 1].seq : 0;
  syncTypes();
  render();
}

$("export").addEventListener("click", async () => {
  await load();
  const blob = new Blob([JSON.stringify({ session: lastResponse?.session, instance_id: instanceId, counters: lastResponse?.counters, dropped: lastResponse?.dropped, events: all }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `skillbrew-activity-${lastResponse?.session?.session_id || "session"}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});
for (const id of ["type", "flagged", "sev", "hb"]) $(id).addEventListener("change", render);
setInterval(load, 2000);
load();
