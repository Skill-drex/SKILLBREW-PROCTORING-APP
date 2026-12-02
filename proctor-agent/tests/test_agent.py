"""Run: python3 -m unittest discover -s proctor-agent/tests  (stdlib only)."""
import json
import sys
import threading
import unittest
from unittest import mock
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import agent as A  # noqa: E402
import probes as P  # noqa: E402

HIDUTIL = """Services:
VendorID ProductID LocationID UsagePage Usage RegistryID  Transport Class                                Product                            UserClass               Built-In
0x0      0x0       0xe6       1         6     0x100000b48 FIFO      AppleHIDKeyboardEventDriverV2        Apple Internal Keyboard / Trackpad (null)                  1
0x0      0x0       0xe6       1         2     0x100000b76 FIFO      AppleHIDTransportHIDDevice Apple Internal Keyboard / Trackpad (null)    1
0x46d    0xc52b    0x14100000 1         6     0x100000c01 USB       AppleUserHIDEventDriver              USB Receiver                       (null)                  0
0x0      0x0       0x0        1         2     0x100000c99 Virtual   IOHIDUserDevice                      Jump Desktop Virtual Mouse         (null)                  0
0x0      0x0       0x49523562 65288     2     0x100000858 (null)    AppleSMCKeysEndpoint                 PMU2 ibuck5                        (null)                  1
"""

LSOF = """COMMAND    PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
AnyDesk    812 u    20u  IPv4 0x1      0t0  TCP 192.168.1.5:7070->203.0.113.9:51234 (ESTABLISHED)
screensha  90  u    5u   IPv4 0x2      0t0  TCP *:5900 (LISTEN)
Chrome     300 u    30u  IPv4 0x3      0t0  TCP 192.168.1.5:50000->142.250.1.1:443 (ESTABLISHED)
node       400 u    31u  IPv4 0x4      0t0  TCP 127.0.0.1:3389->127.0.0.1:5555 (ESTABLISHED)
"""

NETSTAT = """
  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:3389           0.0.0.0:0              LISTENING       1100
  TCP    10.0.0.4:3389          198.51.100.7:60001     ESTABLISHED     1100
"""


class ParseTests(unittest.TestCase):
    def test_hidutil_keyboards_pointers_virtual_external(self):
        devs = P.parse_hidutil(HIDUTIL)
        self.assertEqual(sum(d["kind"] == "keyboard" for d in devs), 2)
        self.assertEqual(sum(d["kind"] == "pointer" for d in devs), 2)
        self.assertTrue(any(d["product"] == "Jump Desktop Virtual Mouse" and d["class"] == "IOHIDUserDevice" for d in devs))

    def test_lsof_remote_connections(self):
        procs = P.classify_processes([{"pid": 812, "cmd": "/Applications/AnyDesk.app/Contents/MacOS/AnyDesk"}])
        r = P.remote_connections(P.parse_lsof(LSOF), procs["remote_access"])
        self.assertEqual([(c["app"], c["direction"]) for c in r["established"]], [("AnyDesk", "inbound")])
        self.assertEqual([c["port"] for c in r["listening"]], [5900])

    def test_netstat_windows_rdp(self):
        conns = P.parse_netstat_windows(NETSTAT)
        self.assertEqual(conns[0]["state"], "LISTEN")
        self.assertEqual(conns[1]["pid"], 1100)
        r = P.remote_connections(conns, [])
        self.assertEqual(r["established"], [], "RDP is reported by SM_REMOTESESSION; svchost is not a catalogued app")
        self.assertEqual(r["listening"][0]["port"], 3389)

    def test_process_names_ignore_paths_and_args(self):
        self.assertEqual(P.process_name("/Applications/Jump Desktop.app/Contents/MacOS/Jump Desktop Connect"), "Jump Desktop")
        self.assertEqual(P.process_name("C:\\Program Files\\AnyDesk\\AnyDesk.exe"), "AnyDesk")
        procs = [{"pid": 1, "cmd": "/Applications/AnyDesk.app/Contents/MacOS/AnyDesk"},
                 {"pid": 2, "cmd": "/Users/x/.claude/shell-snapshots/run"},
                 {"pid": 3, "cmd": "/Applications/Cluely.app/Contents/MacOS/Cluely"},
                 {"pid": 4, "cmd": "/Applications/OBS.app/Contents/MacOS/OBS"},
                 {"pid": 5, "cmd": "/usr/sbin/screensharingd"}]
        c = P.classify_processes(procs)
        self.assertEqual({p["name"] for p in c["remote_access"]}, {"AnyDesk", "macOS Screen Sharing"})
        self.assertEqual([p["name"] for p in c["prohibited"]], ["Cluely"])
        self.assertEqual([p["name"] for p in c["screen_capture"]], ["OBS Studio"])

    def test_tasklist_csv(self):
        out = '"TeamViewer.exe","4321","Console","1","20,000 K"\n"explorer.exe","100","Console","1","9 K"\n'
        self.assertEqual([p["cmd"] for p in P.parse_tasklist_csv(out)], ["TeamViewer.exe", "explorer.exe"])


def fake_scan(**over):
    scan = {"processes": {"remote_access": [], "remote_client": [], "screen_capture": [], "prohibited": [], "vm_host": []},
            "remote_session": {"remote": False, "reasons": []}, "network": {"established": [], "listening": []},
            "displays": {"count": 1, "displays": [{"name": "Color LCD"}], "virtual": []},
            "inputs": {"keyboards": 1, "pointers": 1, "external": [], "virtual": []}, "media": {"virtual": []},
            "vm": {"vm": False, "reasons": []}, "process_count": 10, "scan_ms": 5}
    for k, v in over.items():
        scan[k] = v
    return scan


class AgentTests(unittest.TestCase):
    def test_changes_become_events_and_clears(self):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-1")
        self.assertEqual(ag.tick(fake_scan()), [])
        self.assertEqual(ag.tick(fake_scan()), [])  # the first two scans form the start baseline
        busy = fake_scan(processes={**fake_scan()["processes"], "remote_access": [{"name": "AnyDesk", "pids": [5]}]},
                         inputs={"keyboards": 2, "pointers": 1, "external": [{"kind": "keyboard", "product": "USB Receiver"}], "virtual": []})
        self.assertEqual(ag.tick(busy), [], "a change must hold for two scans before it is reported")
        ev = ag.tick(busy)
        types = {e["type"]: e["payload"] for e in ev}
        self.assertEqual(types["remote_access_process"]["severity"], "info")
        self.assertFalse(types["remote_access_process"]["flagged"])
        self.assertTrue(types["extra_input_device"]["added_during_session"])
        self.assertTrue(types["extra_input_device"]["flagged"])
        self.assertEqual(ag.tick(fake_scan()), [])
        ev2 = ag.tick(fake_scan())
        self.assertEqual({e["type"] for e in ev2}, {"remote_access_process_cleared", "extra_input_device_cleared", "hid_attached_cleared"})
        self.assertTrue(types["hid_attached"]["flagged"] and types["hid_attached"]["severity"] == "medium")
        self.assertTrue(any(e["type"] == "agent_hello" for e in ag.outbox))
        self.assertEqual(sum(e["type"] == "agent_heartbeat" for e in ag.outbox), 6)

    def test_device_present_at_start_is_low(self):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-2")
        start = fake_scan(inputs={"keyboards": 2, "pointers": 1, "external": [{"kind": "keyboard", "product": "Magic Keyboard"}], "virtual": []})
        ag.tick(start)
        ev = ag.tick(start)
        self.assertEqual(ev[0]["payload"]["severity"], "info")
        self.assertFalse(ev[0]["payload"]["flagged"])

    def test_http_bind_and_status_with_cors(self):
        ag = A.Agent("", interval=60)
        srv = ThreadingHTTPServer(("127.0.0.1", 0), A.make_handler(ag))
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{srv.server_address[1]}"
        try:
            req = urllib.request.Request(base + "/session", data=json.dumps({"session_id": "enr-9"}).encode(),
                                         headers={"Content-Type": "application/json", "Origin": "http://localhost:3001"}, method="POST")
            with urllib.request.urlopen(req) as r:
                self.assertEqual(r.headers["Access-Control-Allow-Origin"], "http://localhost:3001")
                self.assertEqual(json.loads(r.read())["session_id"], "enr-9")
            bad = urllib.request.Request(base + "/session", data=b'{"session_id":"x"}', headers={"Origin": "https://evil.example"}, method="POST")
            with self.assertRaises(urllib.error.HTTPError) as cm:
                urllib.request.urlopen(bad)
            self.assertEqual(cm.exception.code, 403)
        finally:
            srv.shutdown()


if __name__ == "__main__":
    unittest.main()


class FocusGuardTests(unittest.TestCase):
    def make(self, fronts):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-g")
        clock = {"t": 0.0}
        seq = iter(fronts)
        activated = []
        g = A.FocusGuard(ag, front=lambda: next(seq), activate=activated.append, clock=lambda: clock["t"])
        g.supported = lambda: True
        return ag, g, clock, activated

    def test_brings_the_browser_back_and_reports_it(self):
        ag, g, clock, activated = self.make(["Google Chrome", "Google Chrome", "Slack", "Google Chrome", "loginwindow"])
        g.enable()  # browser = whatever is in front now
        self.assertEqual(g.browser, "Google Chrome")
        for _ in range(4):
            g.tick()
        self.assertEqual(activated, ["Google Chrome"])
        self.assertEqual(g.returns, 1)
        types = [e["type"] for e in ag.outbox]
        self.assertIn("focus_guard_on", types)
        self.assertIn("focus_guard_returned", types)
        self.assertEqual(next(e for e in ag.outbox if e["type"] == "focus_guard_returned")["payload"]["app"], "Slack")

    def test_switches_off_only_when_page_and_server_both_go_silent(self):
        ag, g, clock, activated = self.make(["Google Chrome"] + ["Slack"] * 5)
        g.enable()  # seeds sitting_active_at at t=0
        clock["t"] = A.GUARD_PING_TIMEOUT_S + 1  # page silent, and no server confirmation since t=0
        g.tick()
        self.assertFalse(g.enabled)
        self.assertEqual(activated, [])
        self.assertIn("focus_guard_off", [e["type"] for e in ag.outbox])
        self.assertEqual(next(e for e in ag.outbox if e["type"] == "focus_guard_off")["payload"]["reason"], "test_over_or_lost")

    def test_stays_on_through_a_silent_page_while_the_server_confirms_the_sitting(self):
        # Switching to another app throttles the test page's pings, but the server still sees the page's lockdown
        # heartbeat (from the extension), so the guard stays on and keeps pulling the browser back (here from the Finder).
        ag, g, clock, activated = self.make(["Google Chrome"] + ["Finder"] * 5)
        g.enable()
        for t in (40, 80, 120):  # page silent the whole time (> GUARD_PING_TIMEOUT_S)
            ag.sitting_active_at = t - 5  # the server confirmed the sitting active 5 s ago each tick
            clock["t"] = t
            g.tick()
        self.assertTrue(g.enabled)
        self.assertEqual(activated, ["Google Chrome"] * 3, "pulled back from the desktop each tick")

    def test_ping_keeps_it_alive(self):
        ag, g, clock, activated = self.make(["Google Chrome", "Slack"])
        g.enable()
        clock["t"] = A.GUARD_PING_TIMEOUT_S - 1
        g.ping()
        clock["t"] = A.GUARD_PING_TIMEOUT_S + 5
        g.tick()
        self.assertTrue(g.enabled)
        self.assertEqual(activated, ["Google Chrome"])


class BrowserSweepTests(unittest.TestCase):
    def make(self, results):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-s")
        clock = {"t": 0.0}
        calls = []
        res = iter(results)

        def sweep(app, origin):
            calls.append((app, origin))
            return next(res)

        g = A.FocusGuard(ag, front=lambda: "Google Chrome", activate=lambda n: None, clock=lambda: clock["t"], sweep=sweep)
        g.supported = lambda: True
        return ag, g, clock, calls

    def test_closes_other_windows_at_start_and_flags_ones_opened_during_the_test(self):
        ag, g, clock, calls = self.make([{"ok": True, "windows": 2, "tabs": 3}, {"ok": True, "windows": 0, "tabs": 0},
                                         {"ok": True, "windows": 1, "tabs": 0}])
        g.enable(origin="http://localhost:3000")
        self.assertEqual(calls, [("Google Chrome", "http://localhost:3000")])
        g.tick()  # within SWEEP_INTERVAL_S: no second sweep
        self.assertEqual(len(calls), 1)
        clock["t"] = A.SWEEP_INTERVAL_S
        g.ping()
        g.tick()
        clock["t"] = 2 * A.SWEEP_INTERVAL_S
        g.ping()
        g.tick()
        self.assertEqual(len(calls), 3)
        closed = [e["payload"] for e in ag.outbox if e["type"] == "browser_others_closed"]
        self.assertEqual(closed[0], {"windows": 2, "tabs": 3, "other_browsers": [], "at": "start"})
        self.assertEqual(closed[1], {"windows": 1, "tabs": 0, "other_browsers": [], "at": "during", "flagged": True, "severity": "medium"})
        self.assertEqual(g.state()["sweep"], "ok")

    def test_declined_automation_is_reported_once_retried_and_recovery_reported(self):
        denied = {"ok": False, "error": "not_authorized"}
        ag, g, clock, calls = self.make([denied, denied, {"ok": True, "windows": 1, "tabs": 0}])
        g.enable(origin="http://localhost:3000")
        self.assertEqual(g.state()["sweep"], "not_authorized")
        for i in (1, 2):
            clock["t"] = i * A.SWEEP_INTERVAL_S
            g.ping()
            g.tick()
        self.assertEqual(len(calls), 3)
        failed = [e["payload"] for e in ag.outbox if e["type"] == "browser_sweep_failed"]
        self.assertEqual(len(failed), 1)
        self.assertEqual((failed[0]["error"], failed[0]["flagged"]), ("not_authorized", True))
        self.assertEqual([e["payload"]["after"] for e in ag.outbox if e["type"] == "browser_sweep_ok"], ["not_authorized"])
        self.assertEqual(g.state()["sweep"], "ok")

    def test_no_origin_never_sweeps(self):
        ag, g, clock, calls = self.make([])
        g.enable()
        g.tick()
        self.assertEqual(calls, [])

    def test_sweep_browser_refuses_unknown_apps_and_parses_output(self):
        self.assertEqual(A.sweep_browser("Safari", "http://localhost:3000")["error"], "unsupported")
        orig_run, orig_sys = A.probes.run, A.probes.SYSTEM
        try:
            A.probes.SYSTEM = "Darwin"
            for out, err, want in [("2,1\n", None, {"ok": True, "windows": 2, "tabs": 1, "hosts": []}),
                                   ("2,1\nhttps://chatgpt.com/c/1\nchrome://newtab/\nhttps://chatgpt.com/\n", None,
                                    {"ok": True, "windows": 2, "tabs": 1, "hosts": ["chatgpt.com", "newtab"]}),
                                   ("nokeep\n", None, {"ok": True, "windows": 0, "tabs": 0, "hosts": [], "note": "nokeep"}),
                                   ("garbage", None, {"ok": False, "error": "bad output"}),
                                   ("", "execution error: Not authorized (-1743)", {"ok": False, "error": "not_authorized"})]:
                A.probes.run = lambda cmd, timeout=8.0, env=None, o=out, e=err: (o, e)
                self.assertEqual(A.sweep_browser("Google Chrome", "http://localhost:3000"), want)
        finally:
            A.probes.run, A.probes.SYSTEM = orig_run, orig_sys

    def test_check_mode_passes_the_check_argument(self):
        seen = []
        with mock.patch.object(A.probes, "SYSTEM", "Darwin"), \
                mock.patch.object(A.probes, "run", side_effect=lambda cmd, timeout=8.0: (seen.append(cmd), ("0,0\n", None))[1]):
            A.sweep_browser("Google Chrome", "http://localhost:3001", dry=True)
            A.sweep_browser("Google Chrome", "http://localhost:3001")
        scripts = [c for c in seen if c[0] == "osascript"]
        self.assertEqual(scripts[0][-2:], ["http://localhost:3001", "check"])
        self.assertEqual(scripts[1][-1], "http://localhost:3001")


class BrowserPrecheckTests(unittest.TestCase):
    def run_precheck(self, results, close=False, front="Google Chrome"):
        calls = []

        def sweep(app, origin, dry=False):
            calls.append((app, origin, dry))
            return results.pop(0)

        with mock.patch.object(A.probes, "SYSTEM", "Darwin"):
            return A.browser_precheck("http://localhost:3001", close, front=lambda: front, sweep=sweep), calls

    def test_dirty_lists_what_is_open(self):
        r, calls = self.run_precheck([{"ok": True, "windows": 1, "tabs": 2, "hosts": ["chatgpt.com"]}])
        self.assertEqual((r["status"], r["windows"], r["tabs"], r["hosts"]), ("dirty", 1, 2, ["chatgpt.com"]))
        self.assertEqual(calls, [("Google Chrome", "http://localhost:3001", True)], "a check never closes anything")

    def test_close_sweeps_then_rechecks(self):
        r, calls = self.run_precheck([{"ok": True, "windows": 1, "tabs": 0, "hosts": []},
                                      {"ok": True, "windows": 0, "tabs": 0, "hosts": []}], close=True, front="Brave Browser")
        self.assertEqual(r["status"], "clean")
        self.assertEqual([c[2] for c in calls], [False, True])
        self.assertEqual(r["browser"], "Brave Browser")

    def test_other_front_app_falls_back_to_chrome_and_maps_errors(self):
        r, calls = self.run_precheck([{"ok": False, "error": "not_authorized"}], front="Finder")
        self.assertEqual((r["status"], calls[0][0]), ("not_authorized", "Google Chrome"))
        r, _ = self.run_precheck([{"ok": False, "error": "boom"}])
        self.assertEqual(r["status"], "error")
        r, _ = self.run_precheck([{"ok": True, "windows": 0, "tabs": 0, "hosts": [], "note": "nokeep"}])
        self.assertEqual(r["status"], "nokeep")

    def test_windows_and_linux_are_checked_too(self):
        for system in ("Windows", "Linux"):
            with mock.patch.object(A.probes, "SYSTEM", system):
                r = A.browser_precheck("http://localhost:3001", False, marker="sb-abc123", front=lambda: None,
                                       sweep=lambda b, o, dry=False: {"ok": True, "windows": 1, "tabs": 0, "hosts": [],
                                                                      "other_browsers": ["Firefox"], "browser": "Microsoft Edge"})
            self.assertEqual((r["status"], r["browser"], r["other_browsers"]), ("dirty", "Microsoft Edge", ["Firefox"]))
        with mock.patch.object(A.probes, "SYSTEM", "Linux"):
            r = A.browser_precheck("http://localhost:3001", False, front=lambda: None,
                                   sweep=lambda b, o, dry=False: {"ok": False, "error": "wayland"})
        self.assertEqual(r["status"], "wayland")

    def test_other_browsers_alone_make_it_dirty_and_unscriptable_mac_browsers_are_refused(self):
        r, _ = self.run_precheck([{"ok": True, "windows": 0, "tabs": 0, "hosts": [], "other_browsers": ["Safari"]}])
        self.assertEqual((r["status"], r["other_browsers"]), ("dirty", ["Safari"]))
        with mock.patch.object(A.probes, "SYSTEM", "Darwin"):
            r = A.browser_precheck("http://localhost:3001", False, front=lambda: "Opera", sweep=lambda *a, **k: self.fail("no sweep"))
        self.assertEqual(r["status"], "unsupported_browser")


class FocusGuardPullTests(unittest.TestCase):
    def test_pull_only_when_enabled(self):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-p")
        activated = []
        g = A.FocusGuard(ag, front=lambda: "Google Chrome", activate=activated.append, clock=lambda: 0.0)
        g.supported = lambda: True
        self.assertFalse(g.pull())
        g.enable()
        self.assertTrue(g.pull())
        self.assertEqual(activated, ["Google Chrome"])


class UnbindTests(unittest.TestCase):
    def test_guard_off_detaches_from_the_sitting(self):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-u")
        g = A.FocusGuard(ag, front=lambda: "Google Chrome", activate=lambda n: None, clock=lambda: 0.0)
        g.supported = lambda: True
        ag.guard = g
        g.enable()
        g.disable("test_page")
        self.assertIsNone(ag.session_id)
        self.assertEqual(ag.tick(fake_scan()), [])


class BrowserAutomationTest(unittest.TestCase):
    def test_flags_browsers_started_with_a_debugging_endpoint(self):
        procs = P.parse_ps(
            "101 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222 --user-data-dir=/tmp/x\n"
            "102 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper (Renderer).app/x --type=renderer --remote-debugging-port=9222\n"
            "103 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag-switches-begin\n"
            "104 C:\\\\Program Files\\\\Microsoft\\\\Edge\\\\Application\\\\msedge.exe --remote-debugging-pipe\n"
            "105 /usr/bin/node puppeteer.js --remote-debugging-port=9222\n"
        )
        found = P.parse_debuggable_browsers(procs)
        self.assertEqual([f["pid"] for f in found], [101, 104])
        self.assertEqual(found[0]["port"], 9222)
        self.assertEqual(found[1]["flag"], "remote-debugging-pipe")

    def test_only_a_headed_browser_executable_strikes(self):
        cases = {
            # honest developer tooling: not a browser executable, or a headless instance
            "/usr/local/bin/node /Users/u/app/node_modules/puppeteer/lib/launch.js --remote-debugging-port=9222": False,
            "node /home/u/chrome --remote-debugging-port=9222": False,
            "/usr/bin/python3 /home/u/chromium/drive.py --remote-debugging-port=9222": False,
            "/Users/u/Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium "
            "--headless --remote-debugging-pipe --no-startup-window": False,
            "/home/u/.cache/ms-playwright/chromium-1140/chrome-linux/chrome --headless=new --remote-debugging-port=0": False,
            "/home/u/.cache/ms-playwright/chromium_headless_shell-1140/chrome-linux/headless_shell --remote-debugging-pipe": False,
            "/Applications/Visual Studio Code.app/Contents/MacOS/Electron --remote-debugging-port=9229": False,
            "/opt/chromedriver --remote-debugging-port=9222": False,
            # a real browser with a debug endpoint
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222": True,
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --remote-debugging-port=9222": True,
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser --remote-debugging-pipe": True,
            "/opt/google/chrome/chrome --remote-debugging-port=9222 --user-data-dir=/tmp/x": True,
            "/snap/chromium/1/usr/lib/chromium-browser/chromium-browser --remote-debugging-port=9222": True,
            '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222': True,
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe --headless=false --remote-debugging-port=9222": True,
        }
        for cmd, strikes in cases.items():
            with self.subTest(cmd=cmd):
                self.assertEqual(bool(P.parse_debuggable_browsers([{"pid": 1, "cmd": cmd}])), strikes)

    def test_the_os_reported_executable_decides_over_the_command_line(self):
        procs = [{"pid": 1, "exe": "/usr/local/bin/node", "cmd": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=1"},
                 {"pid": 2, "exe": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                  "cmd": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=2"},
                 {"pid": 3, "exe": "chrome", "cmd": "chrome --remote-debugging-port=3"}]
        self.assertEqual([(f["pid"], f["browser"]) for f in P.parse_debuggable_browsers(procs)],
                         [(2, "google chrome"), (3, "chrome")])

    def test_a_debuggable_browser_is_a_high_finding(self):
        scan = {"processes": {}, "remote_session": {}, "network": {}, "displays": {}, "inputs": {}, "media": {}, "vm": {},
                "automation": {"debuggable": [{"pid": 101, "browser": "google chrome", "flag": "remote-debugging-port", "port": 9222}]}}
        f = A.findings_from_scan(scan, None)
        self.assertIn("browser_remote_debugging", f)
        self.assertEqual(f["browser_remote_debugging"][1], "high")


class TestSourceKey(unittest.TestCase):
    def test_batches_carry_the_key_handed_over_by_the_page_and_not_before(self):
        from http.server import BaseHTTPRequestHandler
        seen = []

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                seen.append(self.headers.get("X-SB-Client-Key"))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")

        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            ag = A.Agent(f"http://127.0.0.1:{srv.server_address[1]}/ingest")
            ag.bind("enr-1")
            ag.flush()
            self.assertEqual(seen, [None])
            ag.bind("enr-1", "k-agent")
            ag.event("agent_ping", {})
            ag.flush()
            self.assertEqual(seen[-1], "k-agent")
            ag.bind("enr-2")  # a different sitting drops the old key
            self.assertIsNone(ag.source_key)
        finally:
            srv.shutdown()

    def test_findings_active_before_the_key_are_sent_again_signed(self):
        """The app binds the agent before the lockdown issues its key. The verdict ignores unsigned rows and starts a
        finding only at its event, so a tool opened before the test must be announced again once the key is known."""
        from http.server import BaseHTTPRequestHandler
        rows = []

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                rows.extend((self.headers.get("X-SB-Client-Key"), e["type"]) for e in body["events"])
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok": true}')

        def scan():
            return {"scan_ms": 1, "process_count": 1, "processes": {}, "remote_session": {}, "network": {}, "displays": {"count": 1},
                    "inputs": {}, "media": {}, "vm": {},
                    "automation": {"debuggable": [{"pid": 101, "browser": "google chrome", "flag": "remote-debugging-port", "port": 9222}]}}

        def sent(key, etype):
            return rows.count((key, etype))

        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            ag = A.Agent(f"http://127.0.0.1:{srv.server_address[1]}/ingest")
            ag.bind("enr-1")
            for _ in range(A.CONFIRM_SCANS):
                ag.tick(scan())
            self.assertEqual(sent(None, "browser_remote_debugging"), 1)
            ag.bind("enr-1", "k-agent")
            for _ in range(A.CONFIRM_SCANS):
                ag.tick(scan())
            self.assertEqual(sent("k-agent", "agent_hello"), 1)
            self.assertEqual(sent("k-agent", "browser_remote_debugging"), 1)
            # The page binds again after every reload, and the server may replace the key: nothing is sent twice.
            for again in (("enr-1", "k-agent"), ("enr-1",), ("enr-1", "k-new")):
                ag.bind(*again)
                for _ in range(A.CONFIRM_SCANS + 1):
                    ag.tick(scan())
            self.assertEqual(sent("k-new", "agent_hello") + sent("k-new", "browser_remote_debugging"), 0)
            self.assertGreater(sent("k-new", "agent_heartbeat"), 0)
            self.assertEqual(sent("k-agent", "agent_hello"), 1)
            self.assertEqual(sent("k-agent", "browser_remote_debugging"), 1)
            self.assertEqual(sent("k-agent", "browser_remote_debugging_cleared"), 0)
        finally:
            srv.shutdown()
