"""Branch coverage and review regressions for agent.py. Nothing here contacts the real agent (port 8791), the real ingest service or
any OS command: probes are patched, HTTP runs against throwaway servers on port 0."""
import http.client
import io
import json
import logging
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import agent as A  # noqa: E402
import probes as P  # noqa: E402
from test_agent import fake_scan  # noqa: E402


def finding(items, sev="info"):
    return (items, sev)


class DiffAndStabilize(unittest.TestCase):
    def test_diff_appear_disappear_and_severity(self):
        prev = {"gone": finding({"a": {"x": 1, "severity": "high"}}, "high")}
        cur = {"new": finding({"b": {"y": 2}}, "high"), "ctx": finding({"c": {}}, "info")}
        ev = {e["type"]: e["payload"] for e in A.diff_findings(prev, cur)}
        self.assertEqual(ev["new"], {"y": 2, "flagged": True, "severity": "high"})
        self.assertFalse(ev["ctx"]["flagged"])
        self.assertEqual(ev["gone_cleared"], {"x": 1, "flagged": False}, "a cleared event never claims a severity")

    def test_per_finding_severity_wins_over_the_types_first(self):
        cur = {"extra_input_device": finding({"k1": {"severity": "info"}, "k2": {"severity": "medium"}}, "info")}
        ev = A.diff_findings({}, cur)
        self.assertEqual([(e["payload"]["severity"], e["payload"]["flagged"]) for e in ev], [("info", False), ("medium", True)])

    def test_stabilize_confirm_blink_and_fresh_details(self):
        streaks = {}
        raw = {"t": finding({"k": {"pids": [1]}}, "high")}
        rep = A.stabilize({}, raw, streaks)
        self.assertEqual(rep, {})
        rep = A.stabilize(rep, raw, streaks)
        self.assertIn("k", rep["t"][0])
        rep = A.stabilize(rep, {"t": finding({"k": {"pids": [2]}}, "high")}, streaks)
        self.assertEqual(rep["t"][0]["k"], {"pids": [2]})
        self.assertEqual(A.stabilize(rep, {}, streaks)["t"][0].keys(), {"k"}, "one scan without it is a blink")
        self.assertEqual(streaks, {("t", "k"): 1})
        A.stabilize(rep, raw, streaks)
        self.assertEqual(streaks, {})
        gone = A.stabilize(rep, {}, {("t", "k"): 1})
        self.assertEqual(gone, {})

    def test_stabilize_need_one_and_never_flaps_on_alternation(self):
        raw = {"t": finding({"k": {}})}
        self.assertIn("t", A.stabilize({}, raw, {}, need=1))
        rep, streaks = {}, {}
        for i in range(8):  # parsecd appearing every other scan never produces an event
            rep = A.stabilize(rep, raw if i % 2 == 0 else {}, streaks)
            self.assertEqual(rep, {})


class FindingsFromScan(unittest.TestCase):
    def test_every_source_is_mapped_with_the_documented_severity(self):
        procs = {"remote_access": [{"name": "Parsec", "pids": [1]}], "remote_client": [{"name": "VNC viewer", "pids": [2]}],
                 "screen_capture": [{"name": "OBS Studio", "pids": [3]}], "prohibited": [{"name": "Claude", "pids": [4]}],
                 "vm_host": [{"name": "UTM", "pids": [5]}]}
        scan = fake_scan(processes=procs,
                         network={"established": [{"app": "AnyDesk", "port": 7070, "peers": ["1.2.3.4"]}, {"app": "Parsec", "port": 8000}],
                                  "listening": [{"app": "Parsec", "port": 8000, "protocol": "Parsec"}],
                                  "live": [{"app": "AnyDesk", "port": 7070, "peers": ["1.2.3.4"], "via": "traffic", "bytes": 900000}]},
                         remote_session={"remote": True, "reasons": ["SM_REMOTESESSION"]},
                         displays={"count": 2, "displays": [{"name": "A"}, {"name": "Luna Display"}], "virtual": ["Luna Display"]},
                         inputs={"keyboards": 2, "pointers": 1, "external": [{"kind": "keyboard", "product": "Old", "vendor_id": "0x1"},
                                                                            {"kind": "pointer", "product": "New", "vendor_id": "0x2"}],
                                 "virtual": [{"kind": "pointer", "product": "Parsec Virtual Mouse"}]},
                         media={"virtual": ["OBS Virtual Camera", "BlackHole 2ch"],
                                "virtual_devices": [{"name": "OBS Virtual Camera", "kind": "camera", "active": False},
                                                    {"name": "BlackHole 2ch", "kind": "audio_input", "active": True}]},
                         vm={"vm": True, "reasons": ["x"]},
                         automation={"debuggable": [{"browser": "chrome", "pid": 9}]},
                         ai_tools=[{"name": "Claude"}], capture={"excluded": [{"owner_pid": 5, "owner_name": "Cluely"}]},
                         input_window={"window_ms": 5000, "hw_key_events": 0, "all_key_events": 20, "hw_mouse_events": 0, "all_mouse_events": 0},
                         frontmost={"name": "Google Chrome", "bundle_id": "com.google.Chrome", "pid": 1})
        f = A.findings_from_scan(scan, {"keyboard:Old"})
        sev = lambda t: {k: p["severity"] for k, p in f[t][0].items()}  # noqa: E731
        self.assertEqual(sev("remote_access_process"), {"Parsec": "info"})
        self.assertEqual(sev("prohibited_process"), {"client:VNC viewer": "info", "Claude": "info", "vm:UTM": "info"})
        self.assertEqual(sev("screen_capture_process"), {"OBS Studio": "info"})
        self.assertEqual(sev("remote_server_listening"), {"Parsec:8000": "info"})
        self.assertEqual(sev("remote_inbound_connection"), {"AnyDesk:7070": "info", "Parsec:8000": "info"}, "a bare inbound connection is context")
        self.assertEqual(sev("remote_session_active"), {"AnyDesk": "high", "os:remote_session": "high"}, "only a live signal is a session")
        self.assertEqual(f["remote_session_active"][0]["AnyDesk"]["via"], "traffic")
        self.assertEqual(sev("extra_display"), {"count:2": "medium", "virtual:Luna Display": "high"})
        self.assertEqual(sev("virtual_input_driver"), {"pointer:Parsec Virtual Mouse": "info"})
        self.assertEqual(sev("extra_input_device"), {"keyboard:Old": "info", "pointer:New": "medium"})
        self.assertEqual(sev("virtual_media_device"), {"OBS Virtual Camera": "info", "BlackHole 2ch:active": "high"})
        self.assertEqual({k: (p["active"], p["in_use"]) for k, p in f["virtual_media_device"][0].items()},
                         {"OBS Virtual Camera": (False, False), "BlackHole 2ch:active": (True, True)})
        self.assertEqual(sev("browser_remote_debugging"), {"chrome:9": "high"})
        self.assertEqual(sev("vm_detected"), {"vm": "high"})
        self.assertEqual(sev("ai_tool_running"), {"Claude": "info"})
        self.assertEqual(sev("capture_excluded_window"), {"5:Cluely": "high"})
        self.assertEqual(sev("synthetic_input_os"), {"os": "high"})
        self.assertEqual(list(f["hid_attached"][0]), ["pointer:New"])
        self.assertTrue(f["virtual_input_driver"][0]["pointer:Parsec Virtual Mouse"]["added_during_session"])

    def test_idle_screen_capture_app_is_not_flagged(self):
        f = A.findings_from_scan(fake_scan(processes={**fake_scan()["processes"], "screen_capture": [{"name": "Loom", "pids": [1]}]}), None)
        ev = A.diff_findings({}, f)
        self.assertEqual([(e["type"], e["payload"]["flagged"]) for e in ev], [("screen_capture_process", False)])

    def test_synthetic_input_needs_a_browser_in_front_and_more_than_the_threshold(self):
        iw = {"window_ms": 5000, "hw_key_events": 0, "all_key_events": A.SYNTHETIC_KEYS_PER_WINDOW, "hw_mouse_events": 0, "all_mouse_events": 0}
        chrome = {"name": "Google Chrome", "bundle_id": None, "pid": 1}
        self.assertNotIn("synthetic_input_os", A.findings_from_scan(fake_scan(input_window=iw, frontmost=chrome), None), "exactly at the threshold")
        over = {**iw, "all_key_events": A.SYNTHETIC_KEYS_PER_WINDOW + 1}
        self.assertIn("synthetic_input_os", A.findings_from_scan(fake_scan(input_window=over, frontmost=chrome), None))
        self.assertNotIn("synthetic_input_os", A.findings_from_scan(fake_scan(input_window=over, frontmost={"name": "Code", "bundle_id": None, "pid": 2}), None))
        self.assertNotIn("synthetic_input_os", A.findings_from_scan(fake_scan(input_window=over), None), "frontmost unknown")
        self.assertNotIn("synthetic_input_os", A.findings_from_scan(fake_scan(input_window={**iw, "all_key_events": 99, "hw_key_events": 99}, frontmost=chrome), None))

    def test_no_baseline_means_devices_are_context(self):
        s = fake_scan(inputs={"keyboards": 1, "pointers": 0, "external": [{"kind": "keyboard", "product": "K"}], "virtual": []})
        f = A.findings_from_scan(s, None)
        self.assertEqual(f["extra_input_device"][0]["keyboard:K"]["severity"], "info")
        self.assertNotIn("hid_attached", f)


class IdleHonestMachine(unittest.TestCase):
    """Honest candidates' ordinary machines must not produce a single flagged event."""

    def test_idle_remote_apps_apple_daemons_and_ordinary_peripherals_stay_context(self):
        procs = P.classify_processes([
            {"pid": 1, "cmd": "/System/Library/PrivateFrameworks/CoreParsec.framework/parsecd"},
            {"pid": 2, "cmd": "/Applications/Parsec.app/Contents/MacOS/parsecd"},
            {"pid": 3, "cmd": "/Applications/Claude.app/Contents/MacOS/Claude"},
            {"pid": 4, "cmd": "/Applications/Discord.app/Contents/MacOS/Discord"},
            {"pid": 5, "cmd": "/Applications/AnyDesk.app/Contents/MacOS/AnyDesk"}])
        lsof = ("COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n"
                "parsecd 1 u 5u IPv4 0 0t0 TCP 10.0.0.2:51000->17.253.1.1:443 (ESTABLISHED)\n"
                "Parsec 2 u 6u IPv4 0 0t0 TCP 10.0.0.2:51001->54.1.1.1:5938 (ESTABLISHED)\n"
                "AnyDesk 5 u 7u IPv4 0 0t0 TCP *:7070 (LISTEN)\n"
                "AnyDesk 5 u 8u IPv4 0 0t0 TCP 10.0.0.2:51002->3.3.3.3:7070 (ESTABLISHED)\n")
        net = P.remote_connections(P.parse_lsof(lsof), procs["remote_access"])
        inputs = {"keyboards": 2, "pointers": 2, "virtual": [], "external": [
            {"kind": "keyboard", "product": "Karabiner DriverKit VirtualHIDKeyboard"}, {"kind": "keyboard", "product": "Remote Control Keyboard"},
            {"kind": "pointer", "product": "Universal Control Mouse"}]}
        baseline = {f"{d['kind']}:{d['product']}" for d in inputs["external"]}
        ag = A.Agent("", session_id=None)
        ag.bind("enr-honest")
        scan = fake_scan(processes=procs, network=net, inputs=inputs)
        events = []
        for _ in range(4):
            events += ag.tick(scan)
        self.assertEqual([e for e in events if e["payload"]["flagged"]], [], baseline and events)
        self.assertEqual({e["type"] for e in events}, {"remote_access_process", "remote_server_listening", "extra_input_device", "prohibited_process"})


class AgentState(unittest.TestCase):
    def test_bind_validation_and_key_rules(self):
        ag = A.Agent("")
        for bad in ("", "has space", "x" * 65, None):
            self.assertFalse(ag.bind(bad))
        for key in ("a\nb", "kéy", "", "x" * 129, 5, ["k"], "sp ace", "k\r"):
            self.assertFalse(ag.bind("enr-1", key), repr(key))
        self.assertIsNone(ag.session_id)
        self.assertTrue(ag.bind("enr-1", "AbC-_.~+/=09"))
        self.assertTrue(ag.bind("enr-1"))
        self.assertEqual(ag.source_key, "AbC-_.~+/=09", "rebinding the same sitting without a key keeps it")
        self.assertTrue(ag.bind("enr-1", "k2"))
        self.assertEqual(ag.source_key, "k2")
        self.assertEqual(sum(e["type"] == "agent_hello" for e in ag.outbox), 1)

    def test_status_never_contains_the_key(self):
        ag = A.Agent("")
        ag.bind("enr-1", "SECRETKEY123")
        ag.tick(fake_scan())
        self.assertNotIn("SECRETKEY123", json.dumps(ag.status()))
        self.assertNotIn("SECRETKEY123", json.dumps(ag.outbox))

    def test_event_without_session_is_dropped_and_with_session_is_sent(self):
        ag = A.Agent("")
        ag.event("x", {})
        self.assertEqual(ag.outbox, [])
        ag.bind("enr-1")
        with mock.patch.object(ag, "flush") as fl:
            ag.event("x", {"a": 1})
            for _ in range(50):
                if fl.called:
                    break
                time.sleep(0.01)
            fl.assert_called()
        self.assertEqual(ag.outbox[-1]["type"], "x")

    def test_queue_is_bounded(self):
        ag = A.Agent("")
        ag.bind("enr-1")
        for i in range(2100):
            ag._queue("e", {"i": i})
        self.assertEqual(len(ag.outbox), 2000)
        self.assertEqual(ag.outbox[-1]["payload"]["i"], 2099)

    def test_tick_without_session_still_records_the_scan(self):
        ag = A.Agent("")
        self.assertEqual(ag.tick(fake_scan()), [])
        self.assertIsNotNone(ag.last_scan_at)
        self.assertEqual(ag.outbox, [])

    def test_tick_uses_scan_once_by_default_and_heartbeat_contract(self):
        ag = A.Agent("")
        ag.bind("enr-1")
        scan = fake_scan(counters={"t": 1.0, "hw_key": 0, "all_key": 0, "hw_mouse": 0, "all_mouse": 0},
                         frontmost={"name": "Code", "bundle_id": None, "pid": 1}, capture={"reliable": True, "windows": 3, "excluded": []},
                         proc_table=[])
        with mock.patch.object(A, "scan_once", return_value=scan):
            ag.tick()
        hb0 = [e for e in ag.outbox if e["type"] == "agent_heartbeat"][-1]["payload"]
        self.assertNotIn("input_counters", hb0, "the first scan has no previous snapshot: omitted, never zeros")
        self.assertEqual(hb0["window_probe"], {"reliable": True, "windows": 3})
        self.assertEqual(hb0["frontmost_app"]["name"], "Code")
        ag.tick({**scan, "counters": {"t": 6.0, "hw_key": 3, "all_key": 9, "hw_mouse": 0, "all_mouse": 0}})
        hb1 = [e for e in ag.outbox if e["type"] == "agent_heartbeat"][-1]["payload"]
        self.assertEqual(hb1["input_counters"]["all_key_events"], 9)

    def test_baseline_is_the_union_of_the_first_scans_only(self):
        mk = lambda *names: fake_scan(inputs={"keyboards": 1, "pointers": 1, "virtual": [],  # noqa: E731
                                             "external": [{"kind": "pointer", "product": n} for n in names]})
        ag = A.Agent("")
        ag.bind("enr-1")
        ag.tick(mk("Magic Mouse"))
        ag.tick(mk())  # the Bluetooth mouse blinked out of the second listing
        for _ in range(2):
            ag.tick(mk("Magic Mouse"))
        self.assertEqual(ag.baseline_inputs, {"pointer:Magic Mouse"})
        self.assertEqual(ag.prev["extra_input_device"][0]["pointer:Magic Mouse"]["severity"], "info", "a sleepy mouse is not 'plugged in mid-test'")
        for _ in range(2):
            ag.tick(mk("Magic Mouse", "Gaming Mouse"))
        self.assertEqual(ag.prev["extra_input_device"][0]["pointer:Gaming Mouse"]["severity"], "medium")
        self.assertEqual(ag.prev["extra_input_device"][0]["pointer:Magic Mouse"]["severity"], "info")

    def test_new_process_events(self):
        ag = A.Agent("")
        ag.bind("enr-1")
        base = [{"pid": 1, "ppid": 0, "started_at": "t0", "cmd": "/sbin/launchd"}]
        new = base + [{"pid": 20, "ppid": 1, "started_at": "t1", "cmd": "/Applications/Cluely.app/Contents/MacOS/Cluely"},
                      {"pid": 21, "ppid": 1, "started_at": "t1", "cmd": "/opt/deferred"}, {"pid": 22, "ppid": 1, "started_at": "t1", "cmd": "bare"}]
        sigs = mock.Mock()
        sigs.get.side_effect = lambda cmd: {"/opt/deferred": None}.get(cmd, {"team_id": "T", "signer": "S", "signed": True})
        with mock.patch.object(P, "SIGS", sigs):
            ag.tick(fake_scan(proc_table=base))
            ag.tick(fake_scan(proc_table=new))
            ag.tick(fake_scan(proc_table=new))
        evs = [e["payload"] for e in ag.outbox if e["type"] == "new_process"]
        self.assertEqual(sorted(e["name"] for e in evs), ["Cluely", "bare"])
        self.assertTrue(all(e["flagged"] is False and e["severity"] == "info" for e in evs))
        self.assertTrue(any(c.args[0] == ["/opt/deferred"] or "/opt/deferred" in c.args[0] for c in sigs.resolve.call_args_list))

    def test_unbind_resets_and_stops_heartbeats(self):
        ag = A.Agent("")
        ag.bind("enr-1", "k")
        ag.tick(fake_scan())
        ag.unbind()
        self.assertIsNone(ag.session_id)
        self.assertEqual((ag.prev, ag._n), ({}, 0))
        n = len(ag.outbox)
        ag.tick(fake_scan())
        self.assertEqual(len(ag.outbox), n)

    def test_run_loop_survives_a_failing_scan_and_stops(self):
        ag = A.Agent("", interval=0.01)
        calls = []

        def boom(scan=None):
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError("probe bug")
            ag.stop()
        with mock.patch.object(ag, "tick", side_effect=boom), mock.patch.object(ag.guard, "run"):
            with self.assertLogs("proctor-agent", level="ERROR"):
                ag.run()
        self.assertEqual(len(calls), 2)

    def test_status_alive_window(self):
        ag = A.Agent("", interval=5)
        self.assertFalse(ag.status()["alive"])
        ag.last_scan_at = time.time()
        self.assertTrue(ag.status()["alive"])
        ag.last_scan_at = time.time() - 26
        self.assertFalse(ag.status()["alive"])

    def test_host_info_sends_no_hostname_not_even_hashed(self):
        import hashlib
        with mock.patch.object(P.platform, "node", return_value="my-laptop"):
            h = A.host_info()
        self.assertNotIn("hostname_hash", h)
        self.assertNotIn("my-laptop", json.dumps(h))
        self.assertNotIn(hashlib.sha256(b"my-laptop").hexdigest()[:12], json.dumps(h))


class ScanOnce(unittest.TestCase):
    def test_assembles_a_scan_and_survives_probe_errors(self):
        procs = [{"pid": 1, "ppid": 0, "started_at": None, "cmd": "/sbin/launchd"}]
        patches = {"list_processes": (procs, "ps failed"), "ai_tools_running": [], "input_counters_snapshot": None,
                   "frontmost_info": None, "remote_session_probe": {"remote": False, "reasons": []},
                   "network_probe": {"established": [], "listening": []}, "displays_probe": {"count": 1, "displays": [], "virtual": []},
                   "input_probe": {"keyboards": 1, "pointers": 1, "external": [], "virtual": []},
                   "media_devices_probe": {"devices": [], "virtual": []}, "vm_probe": {"vm": False, "reasons": []},
                   "browser_automation_probe": {"debuggable": []}, "window_list": {"error": "boom"}}
        A._slow_cache.clear()
        with mock.patch.multiple(P, **{k: mock.Mock(return_value=v) for k, v in patches.items()}):
            s = A.scan_once()
        self.assertEqual(s["process_error"], "ps failed")
        self.assertEqual(s["process_count"], 1)
        self.assertFalse(s["capture"]["reliable"])
        self.assertIn("scan_ms", s)
        with mock.patch.multiple(P, **{k: mock.Mock(return_value=v) for k, v in patches.items()}), \
                mock.patch.object(P, "list_processes", return_value=(procs, None)):
            self.assertNotIn("process_error", A.scan_once())

    def test_capture_scan_never_raises(self):
        with mock.patch.object(P, "window_list", side_effect=RuntimeError("x" * 500)):
            r = A.capture_scan([])
        self.assertEqual((r["reliable"], r["excluded"], len(r["error"])), (False, [], 200))

    def test_slow_probes_are_not_rerun_every_scan(self):
        A._slow_cache.clear()
        calls = []
        clock = {"t": 100.0}
        fn = lambda: calls.append(1) or len(calls)  # noqa: E731
        c = lambda ttl: A.cached_probe("k", fn, ttl, clock=lambda: clock["t"])  # noqa: E731
        self.assertEqual((c(30), c(30)), (1, 1))
        clock["t"] += 29.9
        self.assertEqual(c(30), 1, "just inside the ttl")
        clock["t"] += 0.2
        self.assertEqual(c(30), 2, "expired")
        clock["t"] += 10 ** 6
        self.assertEqual(c(None), 2, "ttl None = once per process")
        A._slow_cache.clear()


class FocusGuardMore(unittest.TestCase):
    def test_frontmost_app_and_activate(self):
        runs = {("lsappinfo", "front"): ("ASN:1\n", None), ("lsappinfo", "info"): ('"LSDisplayName"="Slack"', None)}
        fake = lambda cmd, timeout=8.0, env=None: runs.get(tuple(cmd[:2]), ("", "x"))  # noqa: E731
        with mock.patch.object(P, "SYSTEM", "Linux"):
            self.assertIsNone(A.frontmost_app())
        with mock.patch.object(P, "SYSTEM", "Darwin"):
            with mock.patch.object(P, "run", side_effect=fake):
                self.assertEqual(A.frontmost_app(), "Slack")
            with mock.patch.object(P, "run", return_value=("", "denied")):
                self.assertIsNone(A.frontmost_app())
            with mock.patch.object(P, "run", side_effect=lambda cmd, timeout=8.0, env=None: ("ASN:1", None) if cmd[1] == "front" else ("junk", None)):
                self.assertIsNone(A.frontmost_app())
            running = "  7 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n"
            with mock.patch.object(P, "run", side_effect=lambda cmd, timeout=8.0, env=None: (running, None) if cmd[0] == "ps" else ("", None)) as m:
                self.assertTrue(A.activate_app("Google Chrome"))
                self.assertEqual(m.call_args.args[0], ["open", "-a", "/Applications/Google Chrome.app"])
                self.assertFalse(A.activate_app("X"), "not running: never started")
                self.assertEqual(m.call_args.args[0][0], "ps")
            with mock.patch.object(P, "run", side_effect=lambda cmd, timeout=8.0, env=None: (running, None) if cmd[0] == "ps" else ("", "open: failed")):
                self.assertFalse(A.activate_app("Google Chrome"))

    def make(self, supported=True, fronts=()):
        ag = A.Agent("")
        ag.bind("enr-g")
        seq = iter(fronts)
        act = []
        t = {"v": 0.0}
        g = A.FocusGuard(ag, front=lambda: next(seq, None), activate=act.append, clock=lambda: t["v"])
        g.supported = lambda: supported
        return ag, g, act, t

    def test_unsupported_platform_keeps_sweeping_but_never_pulls_focus(self):
        ag, g, act, _ = self.make(supported=False, fronts=["Safari"])
        st = g.enable()
        self.assertEqual((st["enabled"], st["focus"]), (True, False))
        self.assertFalse(g.pull())
        self.assertIn("focus_guard_unsupported", [e["type"] for e in ag.outbox])
        g.tick()
        self.assertEqual(act, [])

    def test_supported_reads_the_platform(self):
        ag = A.Agent("")
        with mock.patch.object(P, "SYSTEM", "Darwin"):
            self.assertTrue(A.FocusGuard(ag).supported())
        with mock.patch.object(P, "SYSTEM", "Windows"):
            self.assertFalse(A.FocusGuard(ag).supported())

    def test_enable_defaults_to_chrome_and_disable_is_idempotent(self):
        ag, g, act, _ = self.make(fronts=[None])
        g.enable()
        self.assertEqual(g.browser, "Google Chrome")
        g.enable("Arc")
        self.assertEqual(g.browser, "Arc")
        g.disable()
        n = len(ag.outbox)
        g.disable()
        self.assertEqual(len(ag.outbox), n, "second disable reports nothing")

    def test_pull_without_browser_and_tick_edge_cases(self):
        ag, g, act, t = self.make(fronts=["Safari", None, "Safari", "loginwindow", "Slack", "Slack", "Slack"])
        g.enabled, g.browser = True, None
        self.assertFalse(g.pull())
        g.enable("Safari")
        g.tick()  # in front: nothing
        g.tick()  # unknown front: nothing
        g.tick()
        g.tick()  # loginwindow: allowed
        self.assertEqual(act, [])
        g.tick()  # Slack: returned and reported
        g.tick()  # Slack again within 2 s: returned, not re-reported
        self.assertEqual(g.returns, 2)
        self.assertEqual(sum(e["type"] == "focus_guard_returned" for e in ag.outbox), 1)
        t["v"] += A.GUARD_EVENT_MIN_GAP_S + 0.1
        g.ping()
        g.tick()
        self.assertEqual(sum(e["type"] == "focus_guard_returned" for e in ag.outbox), 2)

    def test_tick_when_disabled_does_nothing(self):
        _, g, act, _ = self.make(fronts=["Slack"])
        g.tick()
        self.assertEqual(act, [])

    def test_run_loop_survives_exceptions(self):
        _, g, _, _ = self.make()
        stop = threading.Event()
        n = []

        def tick():
            n.append(1)
            if len(n) == 1:
                raise RuntimeError("x")
            stop.set()
        g.tick = tick
        g.interval = 0.001
        with self.assertLogs("proctor-agent", level="ERROR"):
            g.run(stop)
        self.assertEqual(len(n), 2)


class IngestServer:
    """A throwaway ingest endpoint: scripted responses, records headers and bodies."""

    def __init__(self, script):
        self.script, self.seen, outer = list(script), [], self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                outer.seen.append({"key": self.headers.get("X-SB-Client-Key"), "body": json.loads(body)})
                step = outer.script.pop(0) if outer.script else (200, b'{"ok": true}')
                if step == "drop":
                    self.connection.close()
                    return
                self.send_response(step[0])
                self.send_header("Content-Length", str(len(step[1])))
                self.end_headers()
                self.wfile.write(step[1])
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}/ingest"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class Flush(unittest.TestCase):
    def agent(self, script, key=None):
        s = IngestServer(script)
        self.addCleanup(s.close)
        ag = A.Agent(s.url)
        ag.bind("enr-f", key)
        return ag, s

    def test_nothing_to_send(self):
        ag = A.Agent("http://127.0.0.1:1/x")
        ag.flush()  # no session
        ag.bind("enr-f")
        ag.outbox.clear()
        ag.flush()  # empty outbox
        ag.ingest_url = ""
        ag._queue("x", {})
        ag.flush()  # no ingest url
        self.assertEqual((ag.sent, ag.failed), (0, 0))

    def test_success_sends_key_stores_lockdown_and_drains(self):
        ag, s = self.agent([(200, json.dumps({"ok": True, "lockdown": {"state": "active"}}).encode())], key="KEY-1")
        ag.flush()
        self.assertEqual(s.seen[0]["key"], "KEY-1")
        self.assertEqual(s.seen[0]["body"]["source"], "agent")
        self.assertEqual((ag.outbox, ag.sent, ag.lockdown), ([], 1, {"state": "active"}))
        self.assertEqual(ag.status()["lockdown"], {"state": "active"})

    def test_non_object_and_empty_responses(self):
        ag, _ = self.agent([(200, b"[1,2]")])
        ag.flush()
        self.assertIsNone(ag.lockdown)
        # A 200 that does not say ok: true saved nothing (a sign-in page, a proxy): the event stays and is sent again.
        for reply in (b"", b"{}", b"null", b"[]", b'"ok"', b'{"ok": false}', b'{"ok": "true"}', b"<html>Sign in</html>"):
            ag, _ = self.agent([(200, reply)])
            ag.flush()
            self.assertEqual((ag.sent, len(ag.outbox)), (0, 1), reply)
            ag.flush()
            self.assertEqual((ag.sent, ag.outbox), (1, []), reply)

    def test_server_down_keeps_the_batch_for_retry(self):
        ag, _ = self.agent([(503, b"{}")])
        with self.assertLogs("proctor-agent", level="WARNING"):
            ag.flush()
        self.assertEqual((ag.failed, len(ag.outbox)), (1, 1))
        ag.flush()
        self.assertEqual((ag.sent, ag.outbox), (1, []))

    def test_unreachable_and_garbage_and_truncated_responses_are_survived(self):
        ag = A.Agent("http://127.0.0.1:1/ingest")
        ag.bind("enr-f")
        with self.assertLogs("proctor-agent", level="WARNING"):
            ag.flush()
        self.assertEqual(ag.failed, 1)
        ag, _ = self.agent([(200, b"<html>not json")])
        with self.assertLogs("proctor-agent", level="WARNING"):
            ag.flush()
        self.assertEqual(len(ag.outbox), 1)
        ag, _ = self.agent(["drop"])
        with self.assertLogs("proctor-agent", level="WARNING"):
            ag.flush()
        self.assertEqual(len(ag.outbox), 1)

    def test_incomplete_read_is_an_http_exception_not_a_crash(self):
        ag = A.Agent("https://x/ingest")
        ag.bind("enr-f")
        resp = mock.MagicMock()
        resp.__enter__.return_value.read.side_effect = http.client.IncompleteRead(b"ab")
        with mock.patch.object(A.urllib.request, "urlopen", return_value=resp), self.assertLogs("proctor-agent", level="WARNING"):
            ag.flush()
        self.assertEqual((ag.failed, len(ag.outbox)), (1, 1))

    def test_a_batch_the_server_will_never_accept_is_dropped(self):
        for code in (400, 413, 422):
            ag, s = self.agent([(code, b"{}")])
            with self.assertLogs("proctor-agent", level="WARNING"):
                ag.flush()
            self.assertEqual((ag.outbox, ag.failed), ([], 1), code)
        ag, _ = self.agent([(401, b"{}")])
        with self.assertLogs("proctor-agent", level="WARNING"):
            ag.flush()
        self.assertEqual(len(ag.outbox), 1, "401 may be fixed by a later key: keep")

    def test_dropped_batch_of_a_previous_sitting_does_not_delete_the_new_outbox(self):
        ag, s = self.agent([(200, b"{}")])
        orig = urllib.request.urlopen

        def rebind(req, timeout=None):
            ag.bind("enr-other")
            return orig(req, timeout=timeout)
        with mock.patch.object(A.urllib.request, "urlopen", rebind):
            ag.flush()
        self.assertEqual([e["type"] for e in ag.outbox], ["agent_hello"], "the new sitting's hello is still queued")

    def test_a_rejected_batch_of_a_previous_sitting_does_not_delete_the_new_outbox(self):
        ag, s = self.agent([(400, b"{}")])
        orig = urllib.request.urlopen

        def rebind(req, timeout=None):
            ag.bind("enr-other")
            return orig(req, timeout=timeout)
        with mock.patch.object(A.urllib.request, "urlopen", rebind), self.assertLogs("proctor-agent", level="WARNING"):
            ag.flush()
        self.assertEqual([e["type"] for e in ag.outbox], ["agent_hello"])

    def test_concurrent_flushes_send_each_event_exactly_once(self):
        s = IngestServer([])
        self.addCleanup(s.close)
        ag = A.Agent(s.url)
        ag.bind("enr-f")
        for i in range(450):
            ag._queue("e", {"i": i})
        ts = [threading.Thread(target=ag.flush) for _ in range(6)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        ag.flush()
        ag.flush()
        sent = [e["seq"] for r in s.seen for e in r["body"]["events"]]
        self.assertEqual(sorted(sent), list(range(1, 452)), "no duplicates and nothing lost")
        self.assertEqual(ag.outbox, [])

    def test_the_key_never_reaches_the_logs(self):
        # Even if a key somehow reached the header, the ValueError text (which repr()s it) must be redacted.
        ag = A.Agent("http://127.0.0.1:1/ingest")
        ag.bind("enr-f")
        ag.source_key = "SECRET\nKEY"  # bypasses bind()'s validation on purpose
        buf = io.StringIO()
        h = logging.StreamHandler(buf)
        logging.getLogger("proctor-agent").addHandler(h)
        try:
            ag.flush()
        finally:
            logging.getLogger("proctor-agent").removeHandler(h)
        self.assertNotIn("SECRET", buf.getvalue())
        self.assertEqual(ag.failed, 1)


class Http(unittest.TestCase):
    def setUp(self):
        self.ag = A.Agent("", interval=60)
        self.ag.tick = lambda *a, **k: []
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), A.make_handler(self.ag))
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.port = self.srv.server_address[1]
        self.addCleanup(lambda: (self.srv.shutdown(), self.srv.server_close()))

    def call(self, method, path, body=None, headers=None, raw=None, host=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.putrequest(method, path, skip_host=host is not None)
        if host is not None:
            c.putheader("Host", host)
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        hdrs = dict(headers or {})
        if data is not None and "Content-Length" not in hdrs:
            hdrs["Content-Length"] = str(len(data))
        for k, v in hdrs.items():
            c.putheader(k, v)
        c.endheaders(data)
        r = c.getresponse()
        payload = r.read()
        out = (r.status, dict(r.getheaders()), json.loads(payload) if payload else None)
        c.close()
        return out

    ORIGIN = {"Origin": "http://localhost:3001"}

    def test_get_status_and_404(self):
        st, h, b = self.call("GET", "/status?x=1")
        self.assertEqual((st, b["agent"], h["Cache-Control"]), (200, "skillbrew-proctor-agent", "no-store"))
        self.assertNotIn("Access-Control-Allow-Origin", h, "no origin, no CORS grant")
        self.assertEqual(self.call("GET", "/nope")[0], 404)
        self.assertEqual(self.call("POST", "/nope", {})[0], 404)

    def test_status_ping_keeps_the_guard_alive(self):
        self.ag.guard.last_ping = -5
        self.call("GET", "/status")
        self.assertGreater(self.ag.guard.last_ping, 0)

    def test_cors_only_for_the_pinned_origins(self):
        allowed = ["http://localhost:3001", "http://127.0.0.1:3001", "https://app.skillbrew.ai"]
        for o in allowed:
            st, h, _ = self.call("GET", "/status", headers={"Origin": o})
            self.assertEqual((st, h["Access-Control-Allow-Origin"], h["Vary"]), (200, o, "Origin"), o)
            self.assertEqual(h["Access-Control-Allow-Private-Network"], "true")
        refused = ["https://evil.example", "https://skillbrew.ai.evil.example", "https://evilskillbrew.ai", "http://skillbrew.ai", "null",
                   "http://localhost:3001.evil.example", "http://localhost:99999999", "https://skillbrew.ai/", "https://localhost:3001 ", "file://",
                   "http://localhost.evil.example",
                   # no longer allowed: any other localhost port, the apex and every other *.skillbrew.ai subdomain
                   "http://localhost", "http://127.0.0.1:3000", "http://localhost:8080", "https://skillbrew.ai", "https://a.b.skillbrew.ai",
                   "https://evil.skillbrew.ai"]
        for o in refused:
            st, h, _ = self.call("GET", "/status", headers={"Origin": o})
            self.assertNotIn("Access-Control-Allow-Origin", h, o)
            st, _, b = self.call("POST", "/session", {"session_id": "enr-1"}, headers={"Origin": o})
            self.assertEqual(st, 403, o)
        self.assertIsNone(self.ag.session_id, "no refused origin may bind the agent")

    def test_allowed_origins_are_configurable(self):
        import control_server as C
        self.assertEqual(C.allowed_origins({}), frozenset(C.DEFAULT_ALLOWED_ORIGINS))
        self.assertEqual(C.allowed_origins({"AGENT_ALLOWED_ORIGINS": " https://exam.example , http://localhost:5173,bad, https://x/y"}),
                         frozenset({"https://exam.example", "http://localhost:5173"}))

    def test_a_post_without_origin_is_refused(self):
        for path in ("/session", "/guard", "/guard/pull", "/browser"):
            self.assertEqual(self.call("POST", path, {"session_id": "enr-1", "enabled": False})[0], 403, path)
        self.assertIsNone(self.ag.session_id)

    def test_a_foreign_page_cannot_start_the_guard_or_pull_the_browser(self):
        self.ag.bind("enr-1", "K-1")
        for path in ("/guard", "/guard/pull"):
            self.assertEqual(self.call("POST", path, {"enabled": True}, headers={"Origin": "https://evil.example", "X-SB-Client-Key": "K-1"})[0], 403)
        self.assertFalse(self.ag.guard.enabled)
        self.assertEqual(self.ag.guard.returns, 0)

    def test_state_changing_routes_need_the_sitting_key(self):
        self.ag.bind("enr-1", "K-1")
        self.ag.guard.supported = lambda: True
        self.ag.guard.front = lambda: "Safari"
        for hdrs in ({}, {"X-SB-Client-Key": "wrong"}, {"X-SB-Client-Key": ""}):
            for path, body in (("/guard", {"enabled": False}), ("/guard", {"enabled": True}), ("/guard/pull", {}), ("/browser", {"action": "close"})):
                self.assertEqual(self.call("POST", path, body, headers={**self.ORIGIN, **hdrs})[0], 401, (path, body, hdrs))
        self.assertEqual(self.ag.session_id, "enr-1", "a keyless disable must not detach the agent")
        self.assertFalse(self.ag.guard.enabled)

    def test_a_live_keyed_binding_cannot_be_hijacked(self):
        self.ag.bind("enr-1", "K-1")
        self.ag.sitting_active_at = A.time.monotonic()  # the server just saw the page heartbeat
        st, _, b = self.call("POST", "/session", {"session_id": "enr-evil", "key": "EVIL"}, headers=self.ORIGIN)
        self.assertEqual(st, 409)
        st, _, _ = self.call("POST", "/session", {"session_id": "enr-1", "key": "EVIL"}, headers=self.ORIGIN)
        self.assertEqual(st, 409, "swapping the key of the live sitting")
        self.assertEqual((self.ag.session_id, self.ag.source_key), ("enr-1", "K-1"))
        st, _, _ = self.call("POST", "/session", {"session_id": "enr-1", "key": "K-1"}, headers=self.ORIGIN)
        self.assertEqual(st, 200, "re-binding the same sitting with its key (a page reload) is fine")
        st, _, _ = self.call("POST", "/session", {"session_id": "enr-1"}, headers=self.ORIGIN)
        self.assertEqual(st, 200, "same sitting, no key: keeps the key")
        self.assertEqual(self.ag.source_key, "K-1")
        st, _, _ = self.call("POST", "/session", {"session_id": "enr-2", "key": "K-2"}, headers={**self.ORIGIN, "X-SB-Client-Key": "K-1"})
        self.assertEqual(st, 200, "with the current key the binding may move")
        self.assertEqual((self.ag.session_id, self.ag.source_key), ("enr-2", "K-2"))

    def test_a_stale_binding_can_be_taken_over(self):
        self.ag.bind("enr-1", "K-1")
        self.ag.sitting_active_at = A.time.monotonic() - 60  # the page heartbeat stopped a minute ago (crashed tab)
        st, _, _ = self.call("POST", "/session", {"session_id": "enr-2", "key": "K-2"}, headers=self.ORIGIN)
        self.assertEqual((st, self.ag.session_id), (200, "enr-2"))
        self.ag.sitting_active_at = A.time.monotonic()
        self.ag.lockdown = {"state": "ended"}
        st, _, _ = self.call("POST", "/session", {"session_id": "enr-3", "key": "K-3"}, headers=self.ORIGIN)
        self.assertEqual((st, self.ag.session_id), (200, "enr-3"), "an ended sitting releases the binding")

    def test_request_socket_has_a_timeout(self):
        import socket
        self.assertEqual(A.make_handler(self.ag).timeout, A.control_server.REQUEST_TIMEOUT_S)
        with mock.patch.object(A.control_server, "REQUEST_TIMEOUT_S", 0.3):
            srv = ThreadingHTTPServer(("127.0.0.1", 0), A.make_handler(self.ag))
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close()))
        for req in (b"", b"POST /session HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://localhost:3001\r\nContent-Length: 50\r\n\r\n"):
            s = socket.create_connection(("127.0.0.1", srv.server_address[1]), timeout=5)
            try:
                s.sendall(req)
                t0 = time.time()
                data = s.recv(4096)  # a silent client / a missing body: the server gives up after its timeout
                self.assertLess(time.time() - t0, 3)
                self.assertTrue(data == b"" or b"400" in data.split(b"\r\n")[0], data)
            finally:
                s.close()

    def test_dns_rebinding_host_is_refused(self):
        for host in ("evil.example", "evil.example:8791", "127.0.0.1.evil.example", "localhost.evil.example:8791", "192.168.1.5:8791", "", "[::1]:8791"):
            self.assertEqual(self.call("GET", "/status", host=host)[0], 403, host)
            self.assertEqual(self.call("POST", "/session", {"session_id": "enr-1"}, host=host)[0], 403, host)
        self.assertIsNone(self.ag.session_id)
        for host in ("127.0.0.1", f"127.0.0.1:{self.port}", "localhost", f"LocalHost:{self.port}"):
            self.assertEqual(self.call("GET", "/status", host=host)[0], 200, host)

    def test_session_bind_with_key(self):
        st, _, b = self.call("POST", "/session", {"session_id": "enr-5", "key": "abc-DEF_123"}, headers=self.ORIGIN)
        self.assertEqual((st, b["session_id"]), (200, "enr-5"))
        self.assertEqual(self.ag.source_key, "abc-DEF_123")
        self.assertNotIn("abc-DEF_123", json.dumps(b))

    def test_session_rejects_bad_input(self):
        for body in ({"session_id": "bad id"}, {}, {"session_id": "enr-1", "key": "a b"}, {"session_id": "enr-1", "key": "k\nz"},
                     {"session_id": "enr-1", "key": 7}, {"session_id": "x" * 65}):
            st, _, b = self.call("POST", "/session", body, headers=self.ORIGIN)
            self.assertEqual((st, b["ok"]), (400, False), body)
        self.assertIsNone(self.ag.session_id)

    def test_malformed_bodies(self):
        self.assertEqual(self.call("POST", "/session", raw=b"{nope", headers=self.ORIGIN)[0], 400)
        self.assertEqual(self.call("POST", "/session", raw=b"\xff\xfe", headers=self.ORIGIN)[0], 400)
        self.assertEqual(self.call("POST", "/session", raw=b"", headers=self.ORIGIN)[0], 400, "empty body = {} = no session id")
        for raw in (b"[]", b'"enr-1"', b"null", b"5"):
            st, _, b = self.call("POST", "/session", raw=raw, headers=self.ORIGIN)
            self.assertEqual((st, b["error"]), (400, "body must be a JSON object"), raw)
        self.assertEqual(self.call("POST", "/session", raw=b"{}", headers={**self.ORIGIN, "Content-Length": "abc"})[0], 400)

    def test_negative_content_length_does_not_hang(self):
        t0 = time.time()
        st, _, _ = self.call("POST", "/session", raw=b'{"session_id":"enr-1"}', headers={**self.ORIGIN, "Content-Length": "-5"})
        self.assertLess(time.time() - t0, 3)
        self.assertEqual(st, 400)

    def test_oversized_body_is_truncated_to_invalid_json(self):
        big = json.dumps({"session_id": "enr-1", "pad": "x" * 5000}).encode()
        self.assertEqual(self.call("POST", "/session", raw=big, headers=self.ORIGIN)[0], 400)

    KEYED = {"Origin": "http://localhost:3001", "X-SB-Client-Key": "K-1"}

    def test_guard_endpoints(self):
        st, _, b = self.call("POST", "/guard", {"enabled": True}, headers=self.KEYED)
        self.assertEqual((st, b["error"]), (409, "bind a session with its key first"))
        self.ag.bind("enr-1")
        st, _, b = self.call("POST", "/guard", {"enabled": True}, headers=self.KEYED)
        self.assertEqual(st, 409, "a keyless binding cannot drive the guard")
        self.ag.bind("enr-1", "K-1")
        self.ag.guard.supported = lambda: True
        self.ag.guard.front = lambda: "Safari"
        st, _, b = self.call("POST", "/guard", {"enabled": True}, headers=self.KEYED)
        self.assertEqual((st, b["enabled"], b["browser"]), (200, True, "Safari"))
        self.assertEqual(self.ag.guard.origin, "http://localhost:3001")
        with mock.patch.object(self.ag.guard, "activate"):
            self.assertTrue(self.call("POST", "/guard/pull", {}, headers=self.KEYED)[2]["pulled"])
        st, _, b = self.call("POST", "/guard", {"enabled": False}, headers=self.KEYED)
        self.assertEqual((st, b["enabled"]), (200, False))
        self.assertIsNone(self.ag.session_id, "disabling the guard detaches from the sitting")
        self.assertEqual(self.call("POST", "/guard/pull", {}, headers=self.KEYED)[0], 409, "unbound: nothing to pull for")

    def test_browser_precheck_endpoint(self):
        self.assertEqual(self.call("POST", "/browser", {"action": "check"})[0], 403, "no Origin: refused")
        self.assertEqual(self.call("POST", "/browser", {}, headers={"Origin": "https://evil.example"})[0], 403)
        with mock.patch.object(A, "browser_precheck", return_value={"ok": True, "status": "clean"}) as pc:
            st, _, b = self.call("POST", "/browser", {"action": "check"}, headers=self.ORIGIN)
            self.assertEqual((st, b["status"]), (200, "clean"), "a check needs no binding")
            self.assertFalse(pc.call_args.kwargs["close"])
            self.assertEqual(self.call("POST", "/browser", {"action": "close"}, headers=self.KEYED)[0], 409, "close needs a bound sitting")
            self.ag.bind("enr-1", "K-1")
            self.assertEqual(self.call("POST", "/browser", {"action": "close"}, headers=self.ORIGIN)[0], 401, "close needs the key")
            self.assertEqual(pc.call_count, 1)
        with mock.patch.object(A, "browser_precheck", return_value={"ok": True, "status": "dirty"}) as pc:
            self.assertEqual(self.call("POST", "/browser", {"action": "close"}, headers=self.KEYED)[0], 200)
            self.assertTrue(pc.call_args.kwargs["close"])
            self.call("POST", "/browser", {"action": "check"}, headers=self.ORIGIN)
        self.assertEqual([e["type"] for e in self.ag.outbox if e["type"].startswith("browser_precheck")], ["browser_precheck_closed"])


class Main(unittest.TestCase):
    def test_once_prints_a_scan_without_the_process_table(self):
        with mock.patch.object(A, "scan_once", return_value={"proc_table": [1], "vm": {"vm": False}}), mock.patch("builtins.print") as pr:
            self.assertIsNone(A.main(["--once"]))
        out = json.loads(pr.call_args.args[0])
        self.assertEqual(out, {"vm": {"vm": False}})

    def run_main(self, argv, env=None):
        srv = mock.MagicMock()
        agent = mock.MagicMock()
        agent.run.side_effect = KeyboardInterrupt
        with mock.patch.object(A, "ThreadingHTTPServer", return_value=srv) as http_cls, mock.patch.object(A, "Agent", return_value=agent) as ag_cls, \
                mock.patch.object(A.threading, "Thread"), mock.patch.dict(A.os.environ, env or {}, clear=False):
            A.main(argv)
        return http_cls, ag_cls, agent, srv

    def test_module_entry_point(self):
        import runpy
        with mock.patch.object(sys, "argv", ["agent.py", "--help"]), mock.patch("sys.stdout", io.StringIO()), self.assertRaises(SystemExit) as cm:
            runpy.run_path(str(Path(A.__file__)), run_name="__main__")
        self.assertEqual(cm.exception.code, 0)

    def test_serves_on_loopback_only_binds_the_session_and_shuts_down(self):
        http_cls, ag_cls, agent, srv = self.run_main(["--session", "enr-9", "--port", "8899", "--interval", "2", "--ingest", "https://x/ingest"])
        self.assertEqual(http_cls.call_args.args[0], ("127.0.0.1", 8899))
        ag_cls.assert_called_once_with("https://x/ingest", 2.0)
        agent.bind.assert_called_once_with("enr-9")
        srv.shutdown.assert_called_once()

    def test_without_session_and_env_defaults(self):
        http_cls, ag_cls, agent, _ = self.run_main([], env={"AGENT_PORT": "8898", "AGENT_INTERVAL_S": "3", "INGEST_URL": "https://env/ingest"})
        agent.bind.assert_not_called()
        self.assertEqual(http_cls.call_args.args[0], ("127.0.0.1", 8898))
        ag_cls.assert_called_once_with("https://env/ingest", 3.0)

    def test_refuses_to_start_on_plain_http_to_a_remote_host(self):
        for url in ("http://x/ingest", "http://192.168.1.10:8787/ingest", "ftp://x/ingest", "file:///etc/passwd", "x/ingest", "http://127.0.0.1.evil.example/ingest"):
            with mock.patch.object(A, "login_time_self_check") as sc, mock.patch("sys.stderr", io.StringIO()), self.assertLogs("proctor-agent", "ERROR"):
                http_cls, ag_cls, _, _ = self.run_main(["--ingest", url])
            ag_cls.assert_not_called()
            http_cls.assert_not_called()
            sc.assert_not_called()
        for url in ("http://127.0.0.1:8787/ingest", "http://127.5.6.7/ingest", "http://localhost:8787/ingest", "http://[::1]:8787/ingest",
                    "https://ingest.skillbrew.ai/ingest"):
            with mock.patch.object(A, "login_time_self_check", return_value=False):
                _, ag_cls, _, _ = self.run_main(["--ingest", url])
            ag_cls.assert_called_once_with(url, 5.0)


if __name__ == "__main__":
    unittest.main()
