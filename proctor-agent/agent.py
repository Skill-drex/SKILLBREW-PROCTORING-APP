"""SkillBrew desktop proctor agent (prototype). Python 3.9+ standard library only.

What a browser cannot see, this process can: running remote-access / screen-capture / AI-overlay apps, whether the
desktop itself is a remote session (Windows RDP), live inbound remote-access sessions, extra or virtual displays,
extra or virtual keyboards / mice (the drivers remote-control tools install), virtual cameras / microphones, and
whether the machine is a VM.

Every scan is diffed against the previous one and each change is sent to the ingest service as one event
(source "agent"), so a reviewer sees exactly when AnyDesk started or a second keyboard was plugged in. A heartbeat
goes out every scan interval, even while a slow scan is still running; the app and the server treat a silent agent
as "agent_missing".

Modules: probes (read-only OS probes), remote_live (is an inbound connection a live session), ingest_client
(transport + outbox), sitting (binding, key, page liveness, self-uninstall), control_server (local API),
focus_guard (focus return + browser sweep), signing (code-signing identity), toolrun (absolute tool paths,
minimal env, scan deadline).

Run:   python3 proctor-agent/agent.py [--session enr-123] [--ingest https://ingest.example/ingest] [--interval 5]
       (plain http:// only to a loopback ingest, e.g. http://127.0.0.1:8787/ingest)
       The SkillBrew backend instead of the lab ingest service: an ingest URL ending in "/ingest/", e.g.
       --ingest https://api.skillbrew.ai/api/v1/cheating-detector/proctor/ingest/ (ingest_client.is_backend_url).
Packaged build (installer.py): opened with no arguments from outside its install root, it installs itself for this user
and starts the installed copy; the installed copy runs the agent. --install, --uninstall, --status, --version.
The developer app binds the session itself: POST http://127.0.0.1:8791/session {"session_id": "enr-123", "key": "<agent key>"}.
"""
from __future__ import annotations

import argparse
import dataclasses
import json
import logging
import os
import sys
import threading
import time
import urllib.error  # noqa: F401 - tests patch urllib.request through this module
import urllib.request  # noqa: F401
import uuid
from http.server import ThreadingHTTPServer

import browser_hygiene  # noqa: F401 - re-exported for callers of the old single-module API
import control_server
import focus_guard
import ingest_client
import install_state
import installer
import probes
import remote_live
import sitting
import toolrun
import uninstaller
from focus_guard import (GUARD_EVENT_MIN_GAP_S, GUARD_INTERVAL_S, GUARD_PING_TIMEOUT_S, GUARD_SERVER_GRACE_S,  # noqa: F401
                         GUARD_SYSTEM_APPS, PERMISSION_RECOVERY_STATES, RECOVERY_APPS, SWEEP_BROWSERS, SWEEP_INTERVAL_S,
                         SWEEP_SCRIPT, FocusGuard, activate_app, frontmost_app, page_marker, sweep_browser)
from sitting import KEY_RE, LOCKDOWN_FINAL_STATES, SESSION_RE  # noqa: F401

from version import VERSION  # noqa: E402

PROD_INGEST_URL = "https://api.skillbrew.ai/ingest"  # a packaged build's default (a source checkout defaults to loopback)
DEV_INGEST_URL = "http://127.0.0.1:8787/ingest"
# POST /uninstall with nothing bound: allowed once the install has had no sitting activity for this long.
LOCAL_UNINSTALL_IDLE_S = 15 * 60
PLATFORM_NAMES = {"Darwin": "macos", "Windows": "windows", "Linux": "linux"}
HOST_RE = control_server.HOST_RE
FINISH_WAIT_S = 5.0  # embedded: the app ends the process after 8 s
SCAN_DEADLINE_S = 12.0  # a whole scan, every tool run included; the server marks the agent stale after 20 s
log = logging.getLogger("proctor-agent")


def diff_findings(prev: dict, cur: dict) -> list[dict]:
    """Events for every finding that appeared or disappeared between two scans. Pure, unit-tested."""
    events = []
    for etype in list(cur) + [t for t in prev if t not in cur]:
        items, severity = cur.get(etype, ({}, prev[etype][1] if etype in prev else "low"))
        before = prev.get(etype, ({}, severity))[0]
        for key, payload in items.items():
            if key not in before:
                # A payload may carry its own severity (one type mixes severities, e.g. extra_display). "info" findings are
                # context for a reviewer (an app is installed / running); only the rest are evidence.
                sev = payload.get("severity", severity)
                events.append({"type": etype, "payload": {**payload, "flagged": sev != "info", "severity": sev}})
        for key, payload in before.items():
            if key not in items:
                events.append({"type": etype + "_cleared", "payload": {**{k: v for k, v in payload.items() if k != "severity"}, "flagged": False}})
    return events


MAX_PEERS = 5  # peer addresses sent per finding
SYNTHETIC_KEYS_PER_WINDOW = 5  # synthetic_input_os: more software-posted key events than this in one window, browser in front
CONFIRM_SCANS = 2  # a finding appears or clears only after this many consecutive scans agree


def stabilize(reported: dict, raw: dict, streaks: dict, need: int = CONFIRM_SCANS) -> dict:
    """Hysteresis. `reported` is what has been announced so far, `raw` the findings of this scan, `streaks` the
    mutable {(type, key): consecutive scans that disagree with `reported`}. A finding enters or leaves the reported
    state only once `need` consecutive scans agree, so a process that blinks in and out of the process list (parsecd)
    or a connection seen once cannot produce events. Returns the new reported findings. Pure apart from `streaks`."""
    flat = lambda f: {(t, k): (p, sev) for t, (items, sev) in f.items() for k, p in items.items()}  # noqa: E731
    rep, cur = flat(reported), flat(raw)
    out = dict(rep)
    for key in set(rep) | set(cur) | set(streaks):  # a streak whose finding is absent from both sides is broken: reset it below
        if (key in cur) == (key in rep):
            streaks.pop(key, None)
            if key in cur:
                out[key] = cur[key]  # same finding, fresher details (pids)
            continue
        streaks[key] = streaks.get(key, 0) + 1
        if streaks[key] >= need:
            streaks.pop(key)
            if key in cur:
                out[key] = cur[key]
            else:
                del out[key]
    result: dict = {}
    for (t, k), (p, sev) in out.items():
        result.setdefault(t, ({}, sev))[0][k] = p
    return result


def findings_from_scan(scan: dict, baseline_inputs: set | None) -> dict:
    """Maps one scan to {event_type: ({key: payload}, severity)}."""
    f: dict = {}
    procs = scan["processes"]

    def put(etype, sev, key, payload):
        # Severity is per finding: a type's first finding must not decide the severity of the others (a present-at-start
        # keyboard listed after a new one would otherwise be reported as evidence).
        f.setdefault(etype, ({}, sev))[0][key] = {**payload, "severity": sev}

    # Context only (flagged false): an app that is installed and running proves nothing about a live session.
    for p in procs.get("remote_access", []):
        put("remote_access_process", "info", p["name"], {"app": p["name"], "pids": p["pids"]})
    for p in procs.get("remote_client", []):
        put("prohibited_process", "info", "client:" + p["name"], {"app": p["name"], "category": "remote_client", "pids": p["pids"]})
    for p in procs.get("screen_capture", []):
        put("screen_capture_process", "info", p["name"], {"app": p["name"], "pids": p["pids"]})
    for p in procs.get("prohibited", []):
        put("prohibited_process", "info", p["name"], {"app": p["name"], "category": "prohibited", "pids": p["pids"]})
    for p in procs.get("vm_host", []):
        put("prohibited_process", "info", "vm:" + p["name"], {"app": p["name"], "category": "vm_host", "pids": p["pids"]})
    net = scan["network"]
    for c in net.get("listening", []):
        put("remote_server_listening", "info", f"{c['app']}:{c['port']}", c)
    # An inbound connection to a remote-access app is context: a LAN peer probing an idle AnyDesk, or an ARD console
    # polling 3283, connects too. The one hard remote-access finding is a session that is LIVE right now: an inbound
    # connection plus an app-specific live-session signal (remote_live: a session-only process, or a sustained
    # connection moving real traffic), or the OS saying this desktop is a remote session (Windows SM_REMOTESESSION).
    for c in net.get("established", []):
        put("remote_inbound_connection", "info", f"{c['app']}:{c['port']}",
            {"app": c["app"], "port": c["port"], "protocol": c.get("protocol"), "peers": c.get("peers", [])[:MAX_PEERS]})
    for c in net.get("live", []):
        put("remote_session_active", "high", c["app"], {"app": c["app"], "via": c["via"], "port": c["port"], "peers": c.get("peers", [])[:MAX_PEERS],
                                                        **{k: c[k] for k in ("signal", "bytes") if k in c}})
    rs = scan["remote_session"]
    if rs.get("remote"):
        put("remote_session_active", "high", "os:remote_session", {"app": "Windows remote session", "via": "os", "reasons": rs["reasons"]})
    disp = scan["displays"]
    if disp.get("count", 0) > 1:
        put("extra_display", "medium", f"count:{disp['count']}", {"count": disp["count"], "displays": [d.get("name") for d in disp["displays"]]})
    for name in disp.get("virtual", []):
        put("extra_display", "high", "virtual:" + name, {"virtual": True, "name": name})
    inp = scan["inputs"]
    for d in inp.get("virtual", []):
        # A known remote-tool driver is context: it is installed by the app whether or not anyone is connected.
        key = f"{d['kind']}:{d['product']}"
        put("virtual_input_driver", "info", key, {**d, "added_during_session": baseline_inputs is not None and key not in baseline_inputs})
    for d in inp.get("external", []):
        key = f"{d['kind']}:{d['product']}"
        # Devices present at start are context; one plugged in mid-test is the interesting signal.
        sev = "info" if baseline_inputs is None or key in baseline_inputs else "medium"
        put("extra_input_device", sev, key, {**d, "added_during_session": baseline_inputs is not None and key not in baseline_inputs})
    media = scan["media"]
    for d in media.get("virtual_devices") or [{"name": n, "kind": None, "active": False} for n in media.get("virtual", [])]:
        # An installed virtual camera / microphone driver is context; it is evidence only while it is the default input
        # the test records from. The key changes with `active`, so switching to it mid-test is a new event.
        active = bool(d.get("active"))
        put("virtual_media_device", "high" if active else "info", d["name"] + (":active" if active else ""),
            {"name": d["name"], "kind": d.get("kind"), "active": active, "in_use": active})
    for b in scan.get("automation", {}).get("debuggable", []):
        put("browser_remote_debugging", "high", f"{b['browser']}:{b['pid']}", b)
    vm = scan["vm"]
    if vm.get("vm"):
        put("vm_detected", "high", "vm", {"reasons": vm["reasons"]})
    # System checks. Every key is optional: a scan without them (unsupported OS) yields nothing.
    for t in scan.get("ai_tools", []):  # context: identified by team id / bundle id first, name as fallback
        put("ai_tool_running", "info", t["name"], t)
    for w in scan.get("capture", {}).get("excluded", []):  # empty unless the OS reports sharing state reliably (see probes)
        put("capture_excluded_window", "high", f"{w['owner_pid']}:{w['owner_name']}", w)
    iw, front = scan.get("input_window"), scan.get("frontmost")
    syn = probes.synthetic_from_counters(iw)
    if syn and syn["synthetic_key_events"] > SYNTHETIC_KEYS_PER_WINDOW and probes.is_browser(front):
        put("synthetic_input_os", "high", "os", {"window_ms": iw["window_ms"], **syn, "frontmost_app": front.get("name")})
    for d in inp.get("external", []):  # a keyboard / mouse attached after the sitting started (present-at-start stays context above)
        if baseline_inputs is not None and f"{d['kind']}:{d['product']}" not in baseline_inputs:
            put("hid_attached", "medium", f"{d['kind']}:{d['product']}",
                {"vendor_id": d.get("vendor_id"), "product_id": d.get("product_id"), "name": d["product"], "transport": d.get("transport")})
    return f


def capture_scan(procs: list[dict]) -> dict:
    try:
        return probes.capture_excluded_windows(probes.window_list(), probes.SIGS, procs)
    except Exception as e:  # noqa: BLE001 - never let one probe stop the scan
        return {"reliable": False, "windows": 0, "excluded": [], "error": str(e)[:200]}


SLOW_PROBE_TTL_S = 30.0  # system_profiler costs 0.3-0.4 s per call; devices change rarely, so the media probe is cached this long
_slow_cache: dict[str, tuple[float, object]] = {}


def cached_probe(name: str, fn, ttl: float | None, clock=time.monotonic):
    """Runs `fn` at most once per `ttl` seconds (ttl None = once per process) and returns the last result in between."""
    now = clock()
    hit = _slow_cache.get(name)
    if hit and (ttl is None or now - hit[0] < ttl):
        return hit[1]
    value = fn()
    _slow_cache[name] = (now, value)
    return value


def scan_once(deadline_s: float = SCAN_DEADLINE_S) -> dict:
    """One scan of every probe. All tool runs in it share one deadline, so a hung tool cannot hold the scan past it
    (a probe that runs out of time reports an error and the scan goes on)."""
    t0 = time.monotonic()
    with toolrun.scan_deadline(deadline_s):
        procs, perr = probes.list_processes()
        classified = probes.classify_processes(procs, os.getpid())
        network = probes.network_probe(classified["remote_access"])
        scan = {
            "proc_table": procs,
            "ai_tools": probes.ai_tools_running(procs, probes.SIGS, os.getpid()),
            "capture": capture_scan(procs),
            "counters": probes.input_counters_snapshot(),
            "frontmost": probes.frontmost_info({p["pid"]: probes.process_name(p["cmd"]) for p in procs}),
            "processes": classified,
            "remote_session": probes.remote_session_probe(),
            "network": network,
            "conn_bytes": remote_live.connection_bytes(network.get("established", [])),
            "displays": probes.displays_probe(),
            "inputs": probes.input_probe(),
            "media": cached_probe("media", probes.media_devices_probe, SLOW_PROBE_TTL_S),
            "vm": cached_probe("vm", probes.vm_probe, None),  # a machine does not turn into a VM mid-sitting
            "automation": probes.browser_automation_probe(),
            "process_count": len(procs),
        }
    if perr:
        scan["process_error"] = perr
    scan["scan_ms"] = round((time.monotonic() - t0) * 1000)
    return scan


class Agent:
    """Scan state and orchestration. Transport lives in IngestClient, the sitting binding and its end in
    SittingLifecycle, the local API in control_server and the focus guard in focus_guard."""

    def __init__(self, ingest_url: str, interval: float = 5.0, session_id: str | None = None, slow_every: int = 6, embedded: bool = False):
        self.test_browser: str | None = None  # the browser the test page was found in (control_server /browser)
        self.embedded = embedded  # a child of the desktop app: no install of its own, so nothing to remove
        self.mirroring: bool | None = None
        self.interval = interval
        self.instance_id = f"agent-{uuid.uuid4().hex[:12]}"
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self.client = ingest_client.IngestClient(ingest_url, self.instance_id, self._lock)
        self.sitting = sitting.SittingLifecycle(session_id, None if embedded else install_state.load())  # install record: None in a source checkout
        self.prev: dict = {}
        self.streaks: dict = {}
        self.baseline_inputs: set | None = None
        self.prev_counters: dict | None = None
        self.new_procs = probes.NewProcessTracker()
        self.live = remote_live.LiveSessionTracker()
        self.last_scan: dict | None = None
        self.last_scan_at: float | None = None
        self.last_heartbeat_at = 0.0  # monotonic: last agent_heartbeat queued (by a scan or the heartbeat thread)
        self.slow_every = slow_every
        self._n = 0
        self.guard = FocusGuard(self, embedded=embedded)

    # ---- delegated state (kept as attributes of the agent for callers and tests)
    def _delegate(name, target):  # noqa: N805 - class-body helper
        return property(lambda self: getattr(getattr(self, target), name), lambda self, v: setattr(getattr(self, target), name, v))

    ingest_url = _delegate("url", "client")
    outbox = _delegate("outbox", "client")
    seq = _delegate("seq", "client")
    sent = _delegate("sent", "client")
    failed = _delegate("failed", "client")
    session_id = _delegate("session_id", "sitting")
    source_key = _delegate("source_key", "sitting")
    lockdown = _delegate("lockdown", "sitting")
    sitting_active_at = _delegate("sitting_active_at", "sitting")
    install_rec = _delegate("install_rec", "sitting")
    _ending = _delegate("ending", "sitting")
    del _delegate

    def _reset_scan_state(self):
        self.prev, self.streaks, self.baseline_inputs = {}, {}, None
        self._n = 0
        self.prev_counters, self.new_procs = None, probes.NewProcessTracker()
        self.live = remote_live.LiveSessionTracker()

    def bind(self, session_id: str, key: str | None = None, ingest_url: str | None = None) -> bool:
        """ingest_url (embedded only): the server this sitting belongs to. The same id on another server is another sitting."""
        if not self.sitting.valid(session_id, key):
            return False
        with self._lock:
            if self.embedded and (session_id != self.session_id or (ingest_url and ingest_url != self.client.url)):
                self.client.archive(self.session_id, self.source_key)
            if ingest_url and ingest_url != self.client.url:
                self.sitting.unbind()
                self.client.url = ingest_url
            first_key = key is not None and self.source_key is None
            if self.sitting.bind(session_id, key):
                self._reset_scan_state()
                self.client.clear()
                self._queue("agent_hello", {"version": VERSION, "host": host_info(), "interval_s": self.interval})
            elif first_key:
                # The app binds before the lockdown issues the key. The server ignores what was sent unsigned, so announce
                # everything still active again. The device baseline and process / live-session trackers carry on. Not for
                # a replaced key: its findings are already stored signed, and a second start would count them twice.
                self.prev, self.streaks = {}, {}
                self._queue("agent_hello", {"version": VERSION, "host": host_info(), "interval_s": self.interval})
        install_state.touch_active(self.install_rec, session_id, key=self.source_key)
        return True

    def event(self, etype: str, payload: dict):
        """Queue one event from outside the scan loop and send it right away."""
        with self._lock:
            if not self.session_id:
                return
            self._queue(etype, payload)
        threading.Thread(target=self.flush, daemon=True).start()

    def unbind(self):
        """Detach from the sitting after a last flush, so heartbeats stop once the test is over."""
        self.flush()
        with self._lock:
            if self.embedded:
                self.client.archive(self.session_id, self.source_key)
            self.sitting.unbind()
            self._reset_scan_state()

    def _queue(self, etype: str, payload: dict):
        self.client.queue(etype, payload)

    def tick(self, scan: dict | None = None):
        scan = scan or scan_once()
        mirroring = probes.mirroring_probe(scan["displays"]) if self.embedded else None
        with self._lock:
            self.mirroring = mirroring
            self.last_scan, self.last_scan_at = scan, time.time()
            if not self.session_id:
                return []
            if self._n < CONFIRM_SCANS:
                # Devices present at the start: the union of the first scans, so one that blinked out of the first listing
                # (a sleeping Bluetooth mouse) is not later reported as plugged in mid-test.
                self.baseline_inputs = (self.baseline_inputs or set()) | {f"{d['kind']}:{d['product']}" for d in scan["inputs"].get("external", [])}
            scan = {**scan, "input_window": probes.counter_window(self.prev_counters, scan.get("counters"))}
            net = scan.get("network") or {}
            if "live" not in net:
                names = {probes.process_name(p["cmd"]) for p in scan.get("proc_table") or []}
                scan["network"] = {**net, "live": self.live.update(net.get("established", []), names, scan.get("conn_bytes"))}
            self.prev_counters = scan.get("counters")
            cur = stabilize(self.prev, findings_from_scan(scan, self.baseline_inputs), self.streaks)
            events = diff_findings(self.prev, cur)
            self.prev = cur
            for e in events:
                self._queue(e["type"], e["payload"])
            self._n += 1
            hb = {"scan_ms": scan["scan_ms"], "process_count": scan["process_count"],
                  "active_findings": {k: len(v[0]) for k, v in cur.items()},
                  "displays": scan["displays"].get("count"), "keyboards": scan["inputs"].get("keyboards"),
                  "pointers": scan["inputs"].get("pointers")}
            # Contract fields: omitted (never zero / null) when the platform cannot supply them.
            if scan.get("input_window"):
                hb["input_counters"] = scan["input_window"]
            if scan.get("frontmost"):
                hb["frontmost_app"] = scan["frontmost"]
            if scan.get("capture"):  # lets the verdict engine tell "no hidden windows" from "the OS cannot tell us"
                hb["window_probe"] = {"reliable": scan["capture"].get("reliable", False), "windows": scan["capture"].get("windows", 0)}
            for e in self._new_process_events(scan):
                self._queue("new_process", e)
            self._queue("agent_heartbeat", hb)
            self.last_heartbeat_at = time.monotonic()
        self.flush()
        return events

    def heartbeat_if_due(self, now: float | None = None) -> bool:
        """Called by the heartbeat thread: when no scan has queued a heartbeat for two intervals (a slow scan is still
        running), send one so the server never sees a busy agent as gone. It repeats the last known active findings so
        the verdict engine's finding intervals are not cut short."""
        now = time.monotonic() if now is None else now
        with self._lock:
            if not self.session_id or now - self.last_heartbeat_at < self.interval * 2:
                return False
            self._queue("agent_heartbeat", {"scan_pending": True, "active_findings": {k: len(v[0]) for k, v in self.prev.items()}})
            self.last_heartbeat_at = now
        self.flush()
        return True

    def _new_process_events(self, scan: dict) -> list[dict]:
        """new_process payloads (context, flagged false) for processes that started after the sitting began. Caller holds the lock."""
        procs = scan.get("proc_table") or []
        cands = self.new_procs.update(procs, {os.getpid()})
        if not cands:
            return []
        probes.SIGS.resolve([p["cmd"] for p in cands], budget=8)  # per-scan cap; the rest wait in the tracker for the next scan
        out = []
        for p in cands:
            sig = probes.SIGS.get(p["cmd"])
            if sig is None and p["cmd"].startswith(("/", "C:", "c:")):
                continue  # signature lookup deferred to a later scan
            self.new_procs.mark(p)
            out.append({**probes.new_process_payload(p, sig or {}), "flagged": False, "severity": "info"})
        return out

    def flush(self):
        res = self.client.flush(lambda: (self.session_id, self.source_key))
        if res is not None:
            with self._lock:
                # A late answer about an earlier sitting says nothing about this one.
                if res.get("target", (self.session_id, self.ingest_url)) == (self.session_id, self.ingest_url):
                    self.sitting.on_ingest_response(res["response"], res["keyed"])
        self._check_sitting_over()

    def _check_sitting_over(self):
        """The sitting reached a final state (the test ended or was terminated): a managed install removes itself."""
        self.sitting.check_over(self.stop)

    def status(self) -> dict:
        with self._lock:
            active = {k: list(v[0].values()) for k, v in self.prev.items()}
            return {"ok": True, "agent": "skillbrew-proctor-agent", "version": VERSION, "session_id": self.session_id,
                    "last_scan_at": self.last_scan_at, "alive": self.last_scan_at is not None and time.time() - self.last_scan_at < 3 * self.interval + 10,
                    "findings": active, "queued": len(self.outbox), "sent": self.sent, "failed": self.failed,
                    "lockdown": self.lockdown, "focus_guard": self.guard.state(),
                    **({"displays": {"count": (self.last_scan or {}).get("displays", {}).get("count"), "mirroring": self.mirroring}} if self.embedded else {})}

    def health(self) -> dict:
        """GET /health: public and read-only, so the extension can tell whether an agent is installed and which."""
        return {"ok": True, "agent": "skillbrew-proctor-agent", "version": VERSION,
                "managed": install_state.is_managed(self.install_rec),
                "platform": PLATFORM_NAMES.get(probes.SYSTEM, probes.SYSTEM.lower())}

    def uninstall_decision(self, now: float | None = None) -> tuple[bool, str, dict | None]:
        """POST /uninstall: may this agent remove itself now? Only a managed install, and only when its sitting is final
        per a fresh ingest check (the bound one, else the one in install.json), or when nothing is bound or recorded
        and it has had no sitting activity for LOCAL_UNINSTALL_IDLE_S. Returns (ok, reason, install record)."""
        if not install_state.is_managed(self.install_rec):
            return False, "not_managed", None
        rec = install_state.load()
        if not install_state.is_managed(rec) or rec.get("install_root") != self.install_rec.get("install_root"):
            rec = self.install_rec
        with self._lock:
            sid, key = self.session_id, self.source_key
        if not sid:
            sid = rec.get("session_id")
            key = install_state.saved_key(rec) if sid else None
        if sid:
            st = fetch_sitting_status(self.ingest_url, sid, key)
            if st is None:
                return False, "server_unreachable", None
            return (True, "sitting_final", rec) if st.get("final") is True else (False, "sitting_active", None)
        now = time.time() if now is None else now
        last = max(float(rec.get("last_active_at") or 0), float(rec.get("installed_at") or 0))
        if now - last < LOCAL_UNINSTALL_IDLE_S:
            return False, "recently_active", None
        return True, "idle_no_session", rec

    uninstall_delay_s = 0.3  # lets the 200 reach the caller before the files go
    exit_process = staticmethod(os._exit)

    def schedule_uninstall(self, rec: dict, reason: str) -> bool:
        """After /uninstall answered: stop scanning, remove this install and end the process. Runs once."""
        with self._lock:
            if self._ending:
                return False
            self._ending = True

        def go():
            time.sleep(self.uninstall_delay_s)
            self.stop()
            try:
                self.flush()
            except Exception:  # noqa: BLE001 - a last flush is best effort
                pass
            result = uninstaller.perform(rec)
            log.info("self-uninstall (local request, %s): %s", reason, result)
            self.exit_process(0)

        threading.Thread(target=go, daemon=True, name="self-uninstall").start()
        return True

    def _heartbeat_loop(self):
        while not self._stop.wait(max(1.0, self.interval / 2)):
            try:
                self.heartbeat_if_due()
                if self.client.archived:
                    self.client.flush_archived()
            except Exception:  # noqa: BLE001 - must never die
                log.exception("heartbeat failed")

    def run(self):
        threading.Thread(target=self.guard.run, args=(self._stop,), daemon=True, name="focus-guard").start()
        threading.Thread(target=self._heartbeat_loop, daemon=True, name="heartbeat").start()
        ticks = 0
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception:  # noqa: BLE001 - a probe bug must never kill the agent
                log.exception("scan failed")
            ticks += 1
            if ticks % 12 == 0:  # ~once a minute: keep the install record's last-active time fresh for the stale check
                install_state.touch_active(self.install_rec, self.session_id, key=self.source_key)
            self._stop.wait(self.interval)

    def finish(self, wait_s: float = FINISH_WAIT_S):
        """The app is gone or done with us: send everything that is left, within the time the app waits for us."""
        end = time.monotonic() + wait_s
        with self._lock:
            self.client.archive(self.session_id, self.source_key)
        while not self.client.flush_archived() and time.monotonic() < end:
            time.sleep(0.5)

    def stop(self):
        self._stop.set()


def host_info() -> dict:
    """OS facts for agent_hello. No hostname (not even hashed: a 12-hex unsalted hash of a hostname is a lookup away)."""
    return probes.host_info()


def make_handler(agent: Agent, origins=None):
    """The local control API (control_server). The browser pre-check is looked up here at call time."""
    return control_server.make_handler(agent, lambda origin, close, marker: browser_precheck(origin, close=close, marker=marker), origins)


def browser_precheck(origin: str, close: bool, marker: str | None = None, front=None, sweep=None) -> dict:
    return focus_guard.browser_precheck(origin, close, marker, front=front or frontmost_app, sweep=sweep)


def fetch_sitting_status(ingest_url: str, sid: str, key: str | None = None) -> dict | None:
    """Ask the ingest server whether a sitting is over: {state, final} or None when it cannot be reached. The agent
    uses this for the login-time self-check. Sends the sitting's agent key when the install record has it."""
    return ingest_client.fetch_sitting_status(ingest_url, sid, key)


def login_time_self_check(ingest_url: str, rec: dict | None = None) -> bool:
    """On startup, a managed install removes itself when its recorded sitting is already over (or the install is a
    stale leftover). Returns True when it removed itself (the caller should not start). A source checkout is skipped."""
    rec = rec if rec is not None else install_state.load()
    if not install_state.is_managed(rec):
        return False
    key = install_state.saved_key(rec)
    remove, reason = uninstaller.should_uninstall_on_start(rec, lambda sid: fetch_sitting_status(ingest_url, sid, key))
    if remove:
        uninstaller.self_remove_and_exit(rec, reason, exit_fn=lambda _c=0: None)
        return True
    log.info("login-time self-check: keep running (%s)", reason)
    return False


def default_ingest_url(environ=None, frozen=None) -> str:
    environ = os.environ if environ is None else environ
    frozen = getattr(sys, "frozen", False) if frozen is None else frozen
    return environ.get("INGEST_URL") or (PROD_INGEST_URL if frozen else DEV_INGEST_URL)


def run_embedded(ingest: str, interval: float, stdin=None, stdout=None, agent=None) -> int:
    """Child process of the desktop app (proctor-app/src/main/agent-process.mjs). The first stdin line is the app's secret;
    the answer is one line {"ready": true, "port": n}. When stdin closes the app is gone: send what is left and end."""
    stdin, stdout = stdin or sys.stdin, stdout or sys.stdout
    secret = stdin.readline().strip()
    if not control_server.APP_SECRET_RE.fullmatch(secret):
        print("proctor-agent: --embedded needs the app's secret on stdin", file=sys.stderr)
        return 2
    agent = agent or Agent(ingest, interval, embedded=True)
    handler = control_server.make_handler(
        agent, browser_precheck, app_secret=secret)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    def wait_for_app():
        try:
            while stdin.readline():
                pass
        except (OSError, ValueError):
            pass
        agent.stop()

    threading.Thread(target=wait_for_app, daemon=True, name="app-watch").start()
    print(json.dumps({"ready": True, "port": srv.server_address[1]}), file=stdout, flush=True)
    try:
        agent.run()
        agent.finish()
    finally:
        srv.shutdown()
        srv.server_close()
    return 0


def _strip_launch_args(argv: list[str]) -> list[str]:
    """macOS LaunchServices may add -psn_0_<n> when an .app is opened from Finder; it is not ours."""
    return [a for a in argv if not a.startswith("-psn_")]


def main(argv=None, ctx=None):
    argv = _strip_launch_args(list(sys.argv[1:] if argv is None else argv))
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--session", help="session id (enr-<enrollId>); the app can also bind it via POST /session")
    ap.add_argument("--ingest", default=None,
                    help="https:// ingest endpoint (plain http:// only to a loopback host); default INGEST_URL, else "
                         f"{PROD_INGEST_URL} in a packaged build and {DEV_INGEST_URL} from source")
    ap.add_argument("--interval", type=float, default=float(os.environ.get("AGENT_INTERVAL_S", 5)))
    ap.add_argument("--port", type=int, default=int(os.environ.get("AGENT_PORT", 8791)))
    ap.add_argument("--embedded", action="store_true", help="run as a child process of the desktop app (secret on stdin, free port)")
    ap.add_argument("--once", action="store_true", help="print one scan as JSON and exit")
    ap.add_argument("--install", action="store_true", help="install this packaged build for this user (or upgrade) and start it")
    ap.add_argument("--uninstall", action="store_true", help="remove this install (startup entry + files) and exit")
    ap.add_argument("--status", action="store_true", help="print the install status as JSON and exit")
    ap.add_argument("--version", action="store_true", help="print the version and exit")
    ap.add_argument("--dry-run", action="store_true",
                    help="with --install / --uninstall: change files only, run no OS tools and start nothing (testing)")
    a = ap.parse_args(argv)
    if a.version:
        print(f"SkillBrewProctor {VERSION}")
        return None
    ctx = ctx or installer.Ctx()
    dry = None
    if a.dry_run:
        dry = installer.DryRun()
        ctx = dataclasses.replace(ctx, run=dry.run, spawn=dry.spawn, kill=lambda pids: None, pids_running=lambda exe: [])
    if a.status:
        print(json.dumps(installer.status(ctx, a.port)))
        return None
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if a.once:
        print(json.dumps({k: v for k, v in scan_once().items() if k != "proc_table"}, indent=1))
        return None
    if a.uninstall:
        if dry:
            print(json.dumps({**installer.uninstall(ctx, dry_run=True), "dry_run_commands": dry.calls}))
        else:
            print(json.dumps(uninstaller.perform(install_state.load() or {})))
        return None
    if a.install or (not argv and ctx.frozen and not installer.running_from_install(ctx)):
        # The downloaded copy, double-clicked: install for this user, start the installed copy, tell the candidate.
        if a.ingest and ingest_client.check_ingest_url(a.ingest):
            print(f"proctor-agent: refusing to install: --ingest {ingest_client.check_ingest_url(a.ingest)}", file=sys.stderr)
            return 2
        res = installer.install_and_notify(ctx, a.ingest) if not a.install else installer.install(ctx, a.ingest)
        print(json.dumps({**res, **({"dry_run_commands": dry.calls} if dry else {})}))
        return None if res.get("ok") else 1
    ingest = a.ingest or default_ingest_url(frozen=ctx.frozen)
    err = ingest_client.check_ingest_url(ingest)
    if err:
        log.error("refusing to start: --ingest %s", err)
        print(f"proctor-agent: refusing to start: {err}", file=sys.stderr)
        return 2
    if a.embedded:
        return run_embedded(ingest, a.interval)
    if login_time_self_check(ingest):
        log.info("sitting is over; removed self and exiting")
        return None
    agent = Agent(ingest, a.interval)
    if a.session:
        agent.bind(a.session)
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), make_handler(agent))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    log.info("proctor agent %s on http://127.0.0.1:%s (ingest %s)", VERSION, a.port, ingest)
    try:
        agent.run()
    except KeyboardInterrupt:
        pass
    finally:
        srv.shutdown()
    return None


if __name__ == "__main__":
    sys.exit(main())
