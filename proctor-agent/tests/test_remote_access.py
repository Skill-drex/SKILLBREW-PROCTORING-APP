"""Remote-access detection on captured `ps` / `lsof` text (fixtures/). Run: python3 -m unittest discover tests"""
import sys
import unittest
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import agent as A  # noqa: E402
import probes as P  # noqa: E402
import remote_live  # noqa: E402
from test_agent import fake_scan  # noqa: E402

FIX = Path(__file__).resolve().parent / "fixtures"


def scan_from(ps_name: str, lsof_name: str, nettop: str | None = None) -> dict:
    """What scan_once() would build from the captured command output."""
    procs = P.parse_ps((FIX / f"{ps_name}.txt").read_text())
    classified = P.classify_processes(procs)
    net = P.remote_connections(P.parse_lsof((FIX / f"{lsof_name}.txt").read_text()), classified["remote_access"])
    conn_bytes = remote_live.parse_nettop((FIX / f"{nettop}.txt").read_text()) if nettop else None
    return fake_scan(processes=classified, network=net, proc_table=procs, conn_bytes=conn_bytes)


def grow(scan: dict, extra: int) -> dict:
    """The same scan with `extra` more bytes moved over every connection (a stream keeps sending)."""
    return {**scan, "conn_bytes": {k: v + extra for k, v in (scan["conn_bytes"] or {}).items()}}


def flagged(events):
    return [e for e in events if e["payload"].get("flagged")]


def run_scans(scans):
    ag = A.Agent("", session_id=None)
    ag.bind("enr-r")
    events = []
    for s in scans:
        events += ag.tick(s)
    return events


class IdleAppsAreContext(unittest.TestCase):
    def check_idle(self, ps, lsof, expect_type, expect_app):
        scan = scan_from(ps, lsof)
        events = run_scans([scan] * 4)
        self.assertEqual(flagged(events), [], events)
        self.assertTrue(any(e["type"] == expect_type and e["payload"].get("app") == expect_app and e["payload"]["severity"] == "info" for e in events), events)
        self.assertNotIn("remote_session_active", {t for t in A.findings_from_scan(scan, None)})

    def test_parsec_idle(self):
        self.check_idle("ps_parsec_idle", "lsof_parsec_idle", "remote_access_process", "Parsec")

    def test_apple_coreparsec_is_not_parsec(self):
        c = P.classify_processes(P.parse_ps((FIX / "ps_parsec_idle.txt").read_text()))
        self.assertEqual(c["remote_access"], [{"name": "Parsec", "pids": [412, 413], "example": "Parsec"}])

    def test_chrome_remote_desktop_host_idle(self):
        self.check_idle("ps_crd_idle", "lsof_crd_idle", "remote_access_process", "Chrome Remote Desktop host")

    def test_claude_and_discord_running(self):
        scan = scan_from("ps_claude_discord", "lsof_claude_discord")
        events = run_scans([scan] * 3)
        self.assertEqual(flagged(events), [])
        apps = {e["payload"]["app"] for e in events if e["type"] == "prohibited_process"}
        self.assertEqual(apps, {"Claude", "Discord"})

    def test_outbound_connection_to_5938_is_nothing(self):
        scan = scan_from("ps_teamviewer_idle", "lsof_outbound_5938")
        self.assertEqual(scan["network"]["established"], [])
        self.assertEqual(flagged(run_scans([scan] * 4)), [])

    def test_screen_sharing_daemon_and_listener_alone_are_context(self):
        scan = scan_from("ps_screensharing_idle", "lsof_screensharing_idle")
        events = run_scans([scan] * 3)
        self.assertEqual(flagged(events), [])
        self.assertTrue(any(e["type"] == "remote_server_listening" for e in events))


class InboundIsNotEnough(unittest.TestCase):
    """Finding: a bare inbound connection (a LAN peer touching an idle AnyDesk, an ARD console polling 3283) must not
    strike an honest candidate. It is context (remote_inbound_connection, info) until a live-session signal appears."""

    def test_bare_inbound_parsec_connection_is_context_only(self):
        scan = scan_from("ps_parsec_session", "lsof_parsec_session")
        events = run_scans([scan] * 6)
        self.assertEqual(flagged(events), [])
        ib = [e for e in events if e["type"] == "remote_inbound_connection"]
        self.assertEqual(len(ib), 1)
        self.assertEqual((ib[0]["payload"]["severity"], ib[0]["payload"]["peers"]), ("info", ["198.51.100.20"]))
        self.assertNotIn("remote_session_active", [e["type"] for e in events])

    def test_bare_inbound_screen_sharing_without_the_session_agent_is_context(self):
        events = run_scans([scan_from("ps_screensharing_session", "lsof_screensharing_session")] * 4)
        self.assertEqual(flagged(events), [])

    def test_lan_peer_poking_anydesk_or_an_ard_console_polling(self):
        for app, port in (("AnyDesk", 7070), ("Apple Remote Desktop", 3283)):
            c = {"app": app, "port": port, "protocol": app, "direction": "inbound", "peers": ["192.168.1.40"], "pids": [5]}
            scans = [fake_scan(network={"established": [c], "listening": []}, conn_bytes={(port, "192.168.1.40"): 2000 + 300 * i})
                     for i in range(8)]
            self.assertEqual(flagged(run_scans(scans)), [], app)

    def test_traffic_must_be_sustained(self):
        base = scan_from("ps_parsec_session", "lsof_parsec_session", "nettop_parsec_session")
        burst = [base, grow(base, 10 * 1024 * 1024)]  # a big burst, but only two scans
        idle = scan_from("ps_parsec_idle", "lsof_parsec_idle")
        self.assertEqual(flagged(run_scans(burst + [idle, idle])), [])


class SessionActive(unittest.TestCase):
    def test_sustained_inbound_parsec_stream_is_one_session_event(self):
        base = scan_from("ps_parsec_session", "lsof_parsec_session", "nettop_parsec_session")
        stream = [grow(base, i * 400 * 1024) for i in range(8)]
        events = run_scans(stream)
        hard = flagged(events)
        self.assertEqual([e["type"] for e in hard], ["remote_session_active"])
        p = hard[0]["payload"]
        self.assertEqual((p["severity"], p["app"], p["peers"], p["via"]), ("high", "Parsec", ["198.51.100.20"], "traffic"))
        self.assertGreaterEqual(p["bytes"], remote_live.LIVE_MIN_BYTES)
        self.assertEqual([e["type"] for e in events].count("remote_session_active"), 1, "stays one event while the session lasts")

    def test_screen_sharing_with_its_session_agent_is_live_on_two_scans(self):
        scan = scan_from("ps_screensharing_live", "lsof_screensharing_session")
        hard = flagged(run_scans([scan, scan]))
        self.assertEqual([e["type"] for e in hard], ["remote_session_active"])
        p = hard[0]["payload"]
        self.assertEqual((p["app"], p["port"], p["via"], p["signal"]), ("macOS Screen Sharing", 5900, "session_process", "ScreensharingAgent"))

    def test_single_scan_reports_nothing(self):
        scan = scan_from("ps_screensharing_live", "lsof_screensharing_session")
        idle = scan_from("ps_claude_discord", "lsof_claude_discord")
        self.assertEqual(flagged(run_scans([scan])), [])
        self.assertEqual(flagged(run_scans([idle, scan, idle, idle])), [], "one blip must not flap")

    def test_session_clears_after_two_quiet_scans(self):
        scan = scan_from("ps_screensharing_live", "lsof_screensharing_session")
        quiet = scan_from("ps_screensharing_idle", "lsof_screensharing_idle")
        types = [e["type"] for e in run_scans([scan, scan, quiet, scan, quiet, quiet])]
        self.assertEqual(types.count("remote_session_active"), 1)
        self.assertEqual(types.count("remote_session_active_cleared"), 1)

    def test_windows_os_remote_session(self):
        scan = fake_scan(remote_session={"remote": True, "reasons": ["SM_REMOTESESSION"]})
        hard = flagged(run_scans([scan, scan]))
        self.assertEqual([e["type"] for e in hard], ["remote_session_active"])

    def test_windows_netstat_established_joined_to_tasklist(self):
        procs = P.parse_tasklist_csv('"AnyDesk.exe","4321","Console","1","20,000 K"\n"svchost.exe","1100","Services","0","9 K"\n')
        classified = P.classify_processes(procs)
        netstat = ("  Proto  Local Address          Foreign Address        State           PID\n"
                   "  TCP    0.0.0.0:7070           0.0.0.0:0              LISTENING       4321\n"
                   "  TCP    10.0.0.4:7070          198.51.100.7:60001     ESTABLISHED     4321\n"
                   "  TCP    10.0.0.4:3389          198.51.100.7:60002     ESTABLISHED     1100\n")
        net = P.remote_connections(P.parse_netstat_windows(netstat), classified["remote_access"])
        self.assertEqual([(c["app"], c["port"]) for c in net["established"]], [("AnyDesk", 7070)])


class LiveSignals(unittest.TestCase):
    def test_parse_nettop(self):
        b = remote_live.parse_nettop((FIX / "nettop_parsec_session.txt").read_text())
        self.assertEqual(b[(8000, "198.51.100.20")], 1835008 + 52428800)
        self.assertEqual(b[(8000, "fe80::2")], 30, "IPv6 rows put a '.' before the port")
        self.assertNotIn((8000, "*"), b)
        self.assertEqual(remote_live.parse_nettop("garbage\ntcp4 x<->y,1,2,\n"), {})

    def test_connection_bytes_runs_nettop_only_for_inbound_owners_on_macos(self):
        calls = []
        fake = lambda cmd, timeout=8.0, env=None: (calls.append(cmd) or ((FIX / "nettop_parsec_session.txt").read_text(), None))  # noqa: E731
        with mock.patch.object(P, "SYSTEM", "Darwin"):
            self.assertIsNone(remote_live.connection_bytes([], run=fake))
            self.assertEqual(calls, [], "no inbound connection: nothing runs")
            r = remote_live.connection_bytes([{"app": "Parsec", "port": 8000, "peers": ["198.51.100.20"], "pids": [412]}], run=fake)
        self.assertEqual(calls[0][0], "nettop")
        self.assertEqual(calls[0][-2:], ["-p", "412"])
        self.assertIn((8000, "198.51.100.20"), r)
        with mock.patch.object(P, "SYSTEM", "Windows"):
            self.assertIsNone(remote_live.connection_bytes([{"app": "AnyDesk", "port": 7070, "peers": ["x"], "pids": [1]}], run=fake))

    def test_teamviewer_session_process(self):
        t = remote_live.LiveSessionTracker()
        c = [{"app": "TeamViewer", "port": 5938, "peers": ["203.0.113.4"], "pids": [9]}]
        self.assertEqual(t.update(c, {"TeamViewer"}, None), [])
        live = t.update(c, {"TeamViewer", "TeamViewer_Desktop"}, None)
        self.assertEqual((live[0]["via"], live[0]["signal"]), ("session_process", "TeamViewer_Desktop"))

    def test_tracker_forgets_a_peer_that_left(self):
        t = remote_live.LiveSessionTracker(min_scans=2, min_bytes=100)
        c = [{"app": "AnyDesk", "port": 7070, "peers": ["p"], "pids": [1]}]
        t.update(c, set(), {(7070, "p"): 0})
        t.update([], set(), {})
        self.assertEqual(t.update(c, set(), {(7070, "p"): 500}), [], "the streak restarted")
        self.assertEqual(len(t.update(c, set(), {(7070, "p"): 700})), 1)


class InputsAndHysteresis(unittest.TestCase):
    def test_virtual_input_driver_is_never_flagged_alone(self):
        virt = {"kind": "pointer", "product": "Jump Desktop Virtual Mouse", "class": "IOHIDUserDevice"}
        scan = fake_scan(inputs={"keyboards": 1, "pointers": 2, "external": [], "virtual": [virt]})
        events = run_scans([fake_scan(), scan, scan, scan])
        self.assertEqual(flagged(events), [])
        self.assertEqual([e["type"] for e in events], ["virtual_input_driver"])

    def test_virtual_hid_allowlist_is_exact(self):
        out = ("Services:\nVendorID ProductID LocationID UsagePage Usage RegistryID Transport Class Product UserClass Built-In\n"
               "0x0 0x0 0x0 1 2 0x1 Virtual IOHIDUserDevice Karabiner DriverKit VirtualHIDPointing (null) 0\n")
        self.assertEqual(P.parse_hidutil(out)[0]["product"], "Karabiner DriverKit VirtualHIDPointing")
        self.assertNotIn("karabiner driverkit virtualhidpointing", P.VIRTUAL_HID_NAMES)

    def test_no_ssh_or_display_env_reasons(self):
        import os
        old = dict(os.environ)
        os.environ.update({"SSH_CONNECTION": "1 2 3 4", "SSH_TTY": "/dev/ttys001", "DISPLAY": ":10"})
        try:
            self.assertEqual(P.remote_session_probe(), {"remote": False, "reasons": []})
        finally:
            os.environ.clear()
            os.environ.update(old)

    def test_stabilize_needs_two_agreeing_scans(self):
        streaks = {}
        a = {"t": ({"k": {"x": 1}}, "info")}
        r = A.stabilize({}, a, streaks)
        self.assertEqual(r, {})
        r = A.stabilize(r, a, streaks)
        self.assertEqual(r, a)
        r = A.stabilize(r, {}, streaks)
        self.assertEqual(r, a)
        r = A.stabilize(r, a, streaks)  # blip over: streak reset
        r = A.stabilize(r, {}, streaks)
        self.assertEqual(r, a)
        self.assertEqual(A.stabilize(r, {}, streaks), {})


if __name__ == "__main__":
    unittest.main()
