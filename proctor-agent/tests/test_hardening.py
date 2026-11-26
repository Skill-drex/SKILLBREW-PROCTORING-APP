"""Regression tests for the proctoring-hardening review findings (focus guard recovery and release, transport policy,
tool resolution, data minimisation, heartbeat independence). Every side effect is mocked."""
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import agent as A  # noqa: E402
import ingest_client as IC  # noqa: E402
import install_state as S  # noqa: E402
import probes as P  # noqa: E402
import sitting  # noqa: E402
import toolrun as T  # noqa: E402
import uninstaller as U  # noqa: E402
from test_agent import fake_scan  # noqa: E402


def guard(fronts, sweep_results):
    ag = A.Agent("", session_id=None)
    ag.bind("enr-g", "K")
    clock = {"t": 0.0}
    seq, sweeps = iter(fronts), iter(sweep_results)
    activated = []
    g = A.FocusGuard(ag, front=lambda: next(seq, None), activate=activated.append, clock=lambda: clock["t"],
                     sweep=lambda b, o: next(sweeps))
    g.supported = lambda: True
    return ag, g, clock, activated


DENIED = {"ok": False, "error": "not_authorized"}
CLEAN = {"ok": True, "windows": 0, "tabs": 0, "hosts": []}


class PermissionRecovery(unittest.TestCase):
    """Finding 4: while the Automation permission is declined, the candidate must reach System Settings; the guard must
    not yank them back or report it."""

    def test_focus_return_is_paused_and_unflagged_while_not_authorized(self):
        ag, g, clock, activated = guard(["Google Chrome"] + ["System Settings"] * 3 + ["Slack"], [DENIED] * 10)
        g.enable(origin="https://app.skillbrew.ai")
        self.assertEqual(g.sweep_status, "not_authorized")
        for i in range(4):
            clock["t"] += 0.25
            g.tick()
        self.assertEqual(activated, [], "never pulled back while the permission is being fixed")
        self.assertFalse(g.pull(), "the page's blur pull is paused too")
        types = [e["type"] for e in ag.outbox]
        self.assertNotIn("focus_guard_returned", types)
        self.assertEqual(types.count("focus_guard_paused"), 1)
        paused = next(e["payload"] for e in ag.outbox if e["type"] == "focus_guard_paused")
        self.assertEqual((paused["flagged"], paused["reason"]), (False, "permission_recovery"))
        self.assertTrue(g.state()["paused"])

    def test_resumes_once_granted_and_lets_system_settings_close(self):
        ag, g, clock, activated = guard(["Google Chrome", "System Settings", "System Settings", "Slack"], [DENIED, CLEAN, CLEAN, CLEAN, CLEAN])
        g.enable(origin="https://app.skillbrew.ai")
        g.tick()  # still denied (no sweep due yet): paused
        clock["t"] += A.SWEEP_INTERVAL_S
        g.tick()  # sweep ok -> resumed; System Settings is still in front: allowed for the grace period
        self.assertEqual(activated, [])
        self.assertIn("focus_guard_resumed", [e["type"] for e in ag.outbox])
        clock["t"] += 1
        g.tick()  # System Settings again, within the grace
        clock["t"] += 1
        g.tick()  # Slack: pulled back and reported as before
        self.assertEqual(activated, ["Google Chrome"])
        self.assertEqual([e["payload"]["app"] for e in ag.outbox if e["type"] == "focus_guard_returned"], ["Slack"])

    def test_system_settings_after_the_grace_is_pulled_back(self):
        ag, g, clock, activated = guard(["Google Chrome", "System Settings"], [CLEAN] * 5)
        g.enable(origin="https://app.skillbrew.ai")
        clock["t"] += 1
        g.tick()
        self.assertEqual(activated, ["Google Chrome"], "outside a recovery, System Settings is an ordinary app")


class CrashedTabRelease(unittest.TestCase):
    """Finding 5: the agent's own heartbeat must not keep the guard on for a page that crashed."""

    def test_agent_heartbeat_responses_for_a_dead_page_do_not_refresh_page_liveness(self):
        sl = sitting.SittingLifecycle()
        t = {"v": 1000.0}
        sl.clock = lambda: t["v"]
        sl.bind("enr-1", "K")
        t["v"] += 100
        # The server keeps answering the agent's heartbeat batches, but the page heartbeat stopped: hold / suspended.
        for lk in ({"state": "hold", "hold_reason": "heartbeat_timeout"}, {"state": "suspended", "hold_reason": "heartbeat_timeout"}):
            sl.on_ingest_response({"ok": True, "lockdown": lk}, keyed=True)
            self.assertEqual(sl.sitting_active_at, 1000.0)
        sl.on_ingest_response({"ok": True, "lockdown": {"state": "hold", "hold_reason": "agent_missing"}}, keyed=True)
        self.assertEqual(sl.sitting_active_at, 1100.0, "other holds still mean the page heartbeats")
        t["v"] += 5
        sl.on_ingest_response({"ok": True, "lockdown": {"state": "active", "hold_reason": None}}, keyed=True)
        self.assertEqual(sl.sitting_active_at, 1105.0)
        t["v"] += 5
        sl.on_ingest_response({"ok": True, "lockdown": {"state": "active"}}, keyed=False)
        self.assertEqual(sl.sitting_active_at, 1105.0, "an unauthenticated response proves nothing")

    def test_guard_releases_when_the_page_is_silent_despite_agent_heartbeats(self):
        ag, g, clock, activated = guard(["Google Chrome"] + ["Slack"] * 50, [CLEAN] * 100)
        g.enable(origin="https://app.skillbrew.ai")
        lk = {"state": "hold", "hold_reason": "heartbeat_timeout"}
        for _ in range(40):  # 40 s: the agent heartbeats every tick and the server answers each time
            clock["t"] += 1
            ag.sitting.clock = lambda: clock["t"]
            ag.sitting.on_ingest_response({"ok": True, "lockdown": lk}, keyed=True)
            g.tick()
            if not g.enabled:
                break
        self.assertFalse(g.enabled, "released: no page ping and no page heartbeat at the server")
        self.assertLessEqual(clock["t"], A.GUARD_PING_TIMEOUT_S + 1)
        self.assertEqual(next(e for e in ag.outbox if e["type"] == "focus_guard_off")["payload"]["reason"], "test_over_or_lost")

    def test_page_alive(self):
        self.assertTrue(sitting.page_alive({"state": "active"}))
        self.assertTrue(sitting.page_alive({"state": "hold", "hold_reason": "strikes"}))
        for lk in (None, {}, {"state": "ended"}, {"state": "terminated_pending_review"}, {"state": "suspended"},
                   {"state": "hold", "hold_reason": "heartbeat_timeout"}, "x"):
            self.assertFalse(sitting.page_alive(lk), lk)


class SystemPathAttribution(unittest.TestCase):
    """Finding 2: an inbound socket on Apple's /usr/libexec/parsecd (Spotlight) is not Parsec."""

    LSOF = ("COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n"
            "parsecd 77 u 5u IPv4 0x1 0t0 TCP *:8000 (LISTEN)\n"
            "parsecd 77 u 6u IPv4 0x2 0t0 TCP 192.168.1.5:8000->192.168.1.9:50123 (ESTABLISHED)\n"
            "AnyDesk 88 u 7u IPv4 0x3 0t0 TCP 192.168.1.5:7070->192.168.1.9:50124 (ESTABLISHED)\n")

    def test_apple_parsecd_socket_is_never_attributed(self):
        procs = [{"pid": 77, "cmd": "/usr/libexec/parsecd"}, {"pid": 88, "cmd": "/tmp/renamed-binary"}]
        classified = P.classify_processes(procs)
        self.assertEqual(classified["remote_access"], [])
        net = P.remote_connections(P.parse_lsof(self.LSOF), classified["remote_access"])
        self.assertEqual(net["established"], [], "neither the lsof name 'parsecd' nor 'AnyDesk' attributes a socket")
        self.assertEqual([c["app"] for c in net["listening"]], [], "port 8000 is not a well-known remote-access port")
        events = []
        ag = A.Agent("", session_id=None)
        ag.bind("enr-p")
        for _ in range(4):
            events += ag.tick(fake_scan(processes=classified, network=net, proc_table=procs))
        self.assertEqual([e for e in events if e["payload"].get("flagged")], [])

    def test_a_real_parsec_by_path_is_still_attributed(self):
        procs = [{"pid": 77, "cmd": "/Applications/Parsec.app/Contents/MacOS/parsecd"}]
        net = P.remote_connections(P.parse_lsof(self.LSOF), P.classify_processes(procs)["remote_access"])
        self.assertEqual([(c["app"], c["port"]) for c in net["established"]], [("Parsec", 8000)])


class Disclosure(unittest.TestCase):
    """Finding 10: the candidate-facing README must not claim the agent is read-only."""

    def test_readme_discloses_what_it_changes(self):
        text = (Path(A.__file__).parent / "README.md").read_text()
        self.assertNotIn("never kills or changes anything", text)
        for phrase in ("quit", "close", "removes itself", "X-SB-Client-Key"):
            self.assertIn(phrase, text)


class Transport(unittest.TestCase):
    """Finding 6."""

    def test_check_ingest_url(self):
        for ok in ("https://ingest.skillbrew.ai/ingest", "https://10.0.0.5:8443/ingest", "http://127.0.0.1:8787/ingest",
                   "http://127.9.9.9/ingest", "http://localhost/ingest", "http://LOCALHOST:1/x", "http://[::1]:8787/ingest"):
            self.assertIsNone(IC.check_ingest_url(ok), ok)
        for bad in ("http://ingest.skillbrew.ai/ingest", "http://10.0.0.5/ingest", "http://[::2]/ingest", "http://localhost.evil.example/x",
                    "http://127.0.0.1.nip.io/x", "ftp://127.0.0.1/x", "", "127.0.0.1:8787/ingest", "https:///nohost", "http://127.0.0.1:99999/x",
                    "javascript:alert(1)", "file:///etc/passwd"):
            self.assertIsNotNone(IC.check_ingest_url(bad), bad)

    def test_flush_never_sends_over_a_refused_transport(self):
        ag = A.Agent("http://ingest.example/ingest")
        ag.bind("enr-1", "SECRET-KEY")
        with mock.patch.object(A.urllib.request, "urlopen") as op, self.assertLogs("proctor-agent", "ERROR") as logs:
            ag.flush()
            ag.flush()
        op.assert_not_called()
        self.assertEqual(len(logs.records), 1, "logged once, not every flush")
        self.assertNotIn("SECRET-KEY", "".join(logs.output))
        self.assertGreater(len(ag.outbox), 0, "kept, not dropped")


class ToolResolution(unittest.TestCase):
    """Finding 8."""

    def test_known_tools_resolve_to_absolute_system_paths_and_never_via_path(self):
        exists = lambda p: p in {"/bin/ps", "/usr/sbin/lsof", "/usr/bin/codesign", "/usr/bin/osascript", "/usr/sbin/system_profiler"}  # noqa: E731
        with mock.patch.dict(os.environ, {"PATH": "/tmp/evil:/usr/bin"}), mock.patch.object(T.shutil, "which", side_effect=AssertionError("PATH used")):
            self.assertEqual(T.resolve_tool("ps", "Darwin", exists), "/bin/ps")
            self.assertEqual(T.resolve_tool("lsof", "Darwin", exists), "/usr/sbin/lsof")
            self.assertEqual(T.resolve_tool("codesign", "Darwin", exists), "/usr/bin/codesign")
            self.assertIsNone(T.resolve_tool("hidutil", "Darwin", exists), "a known tool that is missing is not looked up elsewhere")
            self.assertIsNone(T.resolve_tool("/tmp/evil/ps", "Darwin", exists))
            self.assertIsNone(T.resolve_tool("../ps", "Darwin", exists))

    def test_unknown_posix_tools_only_come_from_system_dirs(self):
        with mock.patch.object(T.shutil, "which", return_value="/usr/bin/true") as w:
            self.assertEqual(T.resolve_tool("true", "Linux", lambda p: False), "/usr/bin/true")
        self.assertEqual(w.call_args.kwargs["path"], T.POSIX_SAFE_PATH)

    def test_windows_tools_come_from_system32(self):
        with mock.patch.object(T, "windows_system_dir", return_value="C:\\Windows\\System32"):
            seen = []
            p = T.resolve_tool("powershell", "Windows", lambda x: seen.append(x) or True)
            self.assertTrue(p.startswith("C:\\Windows\\System32"))
            self.assertTrue(p.endswith("WindowsPowerShell\\v1.0\\powershell.exe"))
            self.assertTrue(T.resolve_tool("netstat.exe", "Windows", lambda x: True).endswith("\\netstat.exe"))
            self.assertIsNone(T.resolve_tool("evil", "Windows", lambda x: True), "no cwd / PATH search on Windows")

    def test_safe_env_is_minimal(self):
        environ = {"PATH": "/evil", "HOME": "/Users/x", "DYLD_INSERT_LIBRARIES": "/evil.dylib", "LD_PRELOAD": "/e.so", "PYTHONPATH": "/e",
                   "SystemRoot": "C:\\Windows", "PSModulePath": "C:\\evil", "SECRET": "s"}
        env = T.safe_env("Darwin", {"LC_ALL": "C"}, environ)
        self.assertEqual(env, {"HOME": "/Users/x", "PATH": T.POSIX_SAFE_PATH, "LC_ALL": "C"})
        with mock.patch.object(T, "windows_system_dir", return_value="C:\\Windows\\System32"):
            w = T.safe_env("Windows", None, environ)
        self.assertEqual(w["SystemRoot"], "C:\\Windows")
        self.assertNotIn("evil", w["PSModulePath"] + w["PATH"])
        self.assertNotIn("SECRET", w)

    def test_uninstaller_runs_tools_by_absolute_path(self):
        with mock.patch.object(U.probes, "SYSTEM", "Darwin"), mock.patch.object(U.toolrun, "resolve_tool", return_value="/bin/launchctl"), \
                mock.patch.object(U.subprocess, "run") as run, mock.patch.dict(os.environ, {"DYLD_INSERT_LIBRARIES": "/e"}):
            U._run(["launchctl", "bootout", "gui/501", "/x.plist"], False)
        self.assertEqual(run.call_args.args[0][0], "/bin/launchctl")
        self.assertNotIn("DYLD_INSERT_LIBRARIES", run.call_args.kwargs["env"])
        with mock.patch.object(U.toolrun, "resolve_tool", return_value=None), mock.patch.object(U.subprocess, "run") as run, \
                self.assertLogs("proctor-agent", "WARNING"):
            U._run(["reg", "delete", "x"], False)
        run.assert_not_called()


class DataMinimisation(unittest.TestCase):
    """Finding 12."""

    def test_redact_path(self):
        self.assertEqual(P.redact_path("/Users/jane/Apps/x.app/Contents/MacOS/x", home="/Users/jane"), "~/Apps/x.app/Contents/MacOS/x")
        self.assertEqual(P.redact_path("/Users/other/bin/x", home="/Users/jane"), "~/bin/x", "any account name, not only ours")
        self.assertEqual(P.redact_path("/home/bob/.local/bin/x", home="/home/zed"), "~/.local/bin/x")
        self.assertEqual(P.redact_path("C:\\Users\\Bob\\AppData\\x.exe", home="C:\\Users\\Bob"), "~\\AppData\\x.exe")
        self.assertEqual(P.redact_path("c:\\users\\bob\\x.exe", home="/nonexistent"), "~\\x.exe")
        self.assertEqual(P.redact_path("/Applications/Slack.app/Contents/MacOS/Slack", home="/Users/jane"), "/Applications/Slack.app/Contents/MacOS/Slack")
        self.assertIsNone(P.redact_path(None))

    def test_new_process_and_ai_tool_payloads_carry_no_username(self):
        home = os.path.expanduser("~")
        p = {"pid": 5, "ppid": 1, "started_at": None, "cmd": home + "/Downloads/cluely.app/Contents/MacOS/cluely"}
        self.assertTrue(P.new_process_payload(p, {})["path"].startswith("~/"))
        sigs = P.SignatureCache(codesign=lambda x: "")
        with mock.patch.object(P, "SYSTEM", "Darwin"), mock.patch.object(P, "bundle_id_of", return_value=None):
            hits = P.ai_tools_running([p], sigs)
        self.assertEqual(hits[0]["name"], "Cluely")
        self.assertNotIn(os.path.basename(home), hits[0]["path"])

    def test_peers_are_capped(self):
        peers = [f"10.0.0.{i}" for i in range(20)]
        scan = fake_scan(network={"established": [{"app": "AnyDesk", "port": 7070, "peers": peers}], "listening": [],
                                  "live": [{"app": "AnyDesk", "port": 7070, "peers": peers, "via": "traffic"}]})
        f = A.findings_from_scan(scan, None)
        self.assertEqual(len(f["remote_inbound_connection"][0]["AnyDesk:7070"]["peers"]), A.MAX_PEERS)
        self.assertEqual(len(f["remote_session_active"][0]["AnyDesk"]["peers"]), A.MAX_PEERS)


class InstallRecordKey(unittest.TestCase):
    def test_key_is_kept_per_sitting_in_a_private_record(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "install.json")
            rec = {"managed": True, "install_root": "/x"}
            S.touch_active(rec, "enr-1", path=path, key="K1")
            got = S.load(path)
            self.assertEqual((got["session_id"], S.saved_key(got)), ("enr-1", "K1"))
            if os.name == "posix":
                self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
            S.touch_active(got, "enr-2", path=path)
            self.assertIsNone(S.saved_key(S.load(path)), "a new sitting drops the old key")
            S.touch_active(None, "enr-3", path=path, key="K3")
            self.assertEqual(S.load(path)["session_id"], "enr-2", "a source checkout writes nothing")
        self.assertIsNone(S.saved_key({"agent_key": 5}))


class HeartbeatIndependence(unittest.TestCase):
    """Finding 12: a slow scan must not silence the heartbeat (the server marks the agent stale after 20 s)."""

    def test_heartbeat_goes_out_while_a_scan_is_slow(self):
        ag = A.Agent("", interval=5)
        self.assertFalse(ag.heartbeat_if_due(now=10 ** 6), "unbound: nothing")
        ag.bind("enr-h")
        ag.tick(fake_scan(inputs={"keyboards": 1, "pointers": 1, "external": [{"kind": "keyboard", "product": "K"}], "virtual": []}))
        ag.tick(fake_scan(inputs={"keyboards": 1, "pointers": 1, "external": [{"kind": "keyboard", "product": "K"}], "virtual": []}))
        t = ag.last_heartbeat_at
        self.assertFalse(ag.heartbeat_if_due(now=t + 8), "a scan heartbeat went out recently")
        self.assertTrue(ag.heartbeat_if_due(now=t + 11))
        hb = [e["payload"] for e in ag.outbox if e["type"] == "agent_heartbeat"][-1]
        self.assertEqual(hb, {"scan_pending": True, "active_findings": {"extra_input_device": 1}})
        self.assertFalse(ag.heartbeat_if_due(now=t + 12))

    def test_heartbeat_thread_runs_during_a_hung_scan(self):
        ag = A.Agent("", interval=0.05)
        ag.bind("enr-h")
        release = threading.Event()
        with mock.patch.object(A, "scan_once", side_effect=lambda: release.wait(5) and fake_scan()):
            th = threading.Thread(target=ag.run, daemon=True)
            th.start()
            deadline = A.time.time() + 3
            while A.time.time() < deadline and not any(e["type"] == "agent_heartbeat" for e in ag.outbox):
                A.time.sleep(0.02)
            beats = [e for e in ag.outbox if e["type"] == "agent_heartbeat"]
            release.set()
            ag.stop()
            th.join(3)
        self.assertTrue(beats and beats[0]["payload"]["scan_pending"])

    def test_scan_once_runs_under_one_deadline(self):
        seen = []

        def probe(*a, **k):
            seen.append(T.remaining())
            return {"established": [], "listening": []}
        patches = {"list_processes": ([], None), "classify_processes": {"remote_access": []}, "ai_tools_running": [],
                   "input_counters_snapshot": None, "frontmost_info": None, "remote_session_probe": {"remote": False},
                   "displays_probe": {}, "input_probe": {}, "browser_automation_probe": {}}
        with mock.patch.multiple(P, **{k: mock.MagicMock(return_value=v) for k, v in patches.items()}), \
                mock.patch.object(P, "network_probe", side_effect=probe), mock.patch.object(A, "capture_scan", return_value={}), \
                mock.patch.object(A, "cached_probe", return_value={}):
            A.scan_once(deadline_s=7)
        self.assertTrue(0 < seen[0] <= 7)
        self.assertIsNone(T.remaining(), "the deadline ends with the scan")


if __name__ == "__main__":
    unittest.main()
