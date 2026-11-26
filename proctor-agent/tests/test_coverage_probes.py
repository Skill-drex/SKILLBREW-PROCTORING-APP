"""Branch coverage for probes.py: every OS branch with subprocess / ctypes / platform / filesystem mocked.
Never runs a real command, so it is safe next to the user's own agent."""
import ctypes
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import probes as P  # noqa: E402


def os_(name):
    return mock.patch.object(P, "SYSTEM", name)


def runs(mapping):
    """Replacement for probes.run: mapping {first-arg-prefix-tuple: (out, err)}; unknown commands report 'not found'."""
    def fake(cmd, timeout=8.0, env=None):
        for k, v in mapping.items():
            if tuple(cmd[:len(k)]) == k:
                return v
        return "", f"{cmd[0]} not found"
    return fake


class RunHelpers(unittest.TestCase):
    def cp(self, out="o", err="", rc=0):
        return subprocess.CompletedProcess([], rc, out, err)

    def test_run_command_missing(self):
        with mock.patch.object(P.toolrun, "resolve_tool", return_value=None):
            self.assertEqual(P.run(["nope"]), ("", "nope not found"))
            self.assertEqual(P.run_all(["nope"]), ("", None))

    def test_run_ok_fail_and_env(self):
        with mock.patch.object(P.toolrun, "resolve_tool", return_value="/bin/x"), mock.patch.dict(P.os.environ, {"PATH": "/evil", "SECRET": "s"}):
            with mock.patch.object(P.subprocess, "run", return_value=self.cp("hello")) as m:
                self.assertEqual(P.run(["x", "-a"]), ("hello", None))
                self.assertEqual(m.call_args.args[0], ["/bin/x", "-a"], "the resolved absolute path runs, not the bare name")
                env = m.call_args.kwargs["env"]
                self.assertNotIn("SECRET", env, "a fixed minimal environment, not the agent's")
                self.assertNotIn("/evil", env["PATH"])
                P.run(["x"], env={"LC_ALL": "C"})
                self.assertEqual(m.call_args.kwargs["env"]["LC_ALL"], "C")
            with mock.patch.object(P.subprocess, "run", return_value=self.cp("out", "  boom  ", 2)):
                self.assertEqual(P.run(["x"]), ("out", "boom"))
            with mock.patch.object(P.subprocess, "run", return_value=self.cp("out", "", 3)):
                self.assertEqual(P.run(["x"]), ("out", "exit 3"))

    def test_run_timeout_and_permission_denied(self):
        with mock.patch.object(P.toolrun, "resolve_tool", return_value="/bin/x"):
            for exc in (subprocess.TimeoutExpired("x", 1), PermissionError(13, "Permission denied")):
                with mock.patch.object(P.subprocess, "run", side_effect=exc):
                    out, err = P.run(["x"])
                    self.assertEqual(out, "")
                    self.assertTrue(err)
                    self.assertEqual(P.run_all(["x"]), ("", None))

    def test_run_all_merges_stderr(self):
        with mock.patch.object(P.toolrun, "resolve_tool", return_value="/bin/x"), \
                mock.patch.object(P.subprocess, "run", return_value=self.cp("a", "b", 1)) as m:
            self.assertEqual(P.run_all(["x"]), ("ab", 1))
            self.assertNotIn("SECRET_X", m.call_args.kwargs["env"])

    def test_scan_deadline_caps_and_then_skips_tool_runs(self):
        t = {"v": 100.0}
        with mock.patch.object(P.toolrun, "resolve_tool", return_value="/bin/x"), \
                mock.patch.object(P.subprocess, "run", return_value=self.cp("ok")) as m, \
                mock.patch.object(P.toolrun.time, "monotonic", lambda: t["v"]):
            with P.toolrun.scan_deadline(5):
                P.run(["x"], timeout=20)
                self.assertAlmostEqual(m.call_args.kwargs["timeout"], 5)
                t["v"] += 6
                self.assertEqual(P.run(["x"]), ("", "scan deadline exceeded"))
                self.assertEqual(P.run_all(["x"]), ("", None))
                self.assertEqual(m.call_count, 1)
            self.assertEqual(P.run(["x"], timeout=20), ("ok", None), "outside the scan no deadline applies")
            self.assertEqual(m.call_args.kwargs["timeout"], 20)


class BrowserAutomation(unittest.TestCase):
    def test_windows_unix_and_error(self):
        with os_("Windows"), mock.patch.object(P, "run", return_value=('101 C:\\x\\msedge.exe --remote-debugging-port=9222\n', None)) as m:
            r = P.browser_automation_probe()
            self.assertEqual(m.call_args.args[0][0], "powershell")
            self.assertEqual(r["debuggable"][0]["pid"], 101)
            self.assertNotIn("error", r)
        with os_("Darwin"), mock.patch.object(P, "run", return_value=("", "ps not found")) as m:
            r = P.browser_automation_probe()
            self.assertEqual(m.call_args.args[0][0], "ps")
            self.assertEqual(r, {"debuggable": [], "error": "ps not found"})

    def test_windows_rows_carry_the_executable_path(self):
        out = ("201\tC:\\Program Files\\nodejs\\node.exe\tnode.exe C:\\work\\chrome\\run.js --remote-debugging-port=9222\n"
               "202\tC:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\t\"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\" --remote-debugging-port=9333\n")
        with os_("Windows"), mock.patch.object(P, "run", return_value=(out, None)):
            r = P.browser_automation_probe()
        self.assertEqual([(f["pid"], f["browser"], f["port"]) for f in r["debuggable"]], [(202, "chrome", 9333)])

    def test_unix_joins_the_executable_name_from_comm(self):
        args = ("301 node /home/u/proj/node_modules/chrome-launcher/x.js --remote-debugging-port=9222\n"
                "302 /opt/google/chrome/chrome --remote-debugging-port=9223 --user-data-dir=/tmp/p\n")
        comm = "301 node\n302 chrome\n"
        with os_("Linux"), mock.patch.object(P, "run", side_effect=[(args, None), (comm, None)]) as m:
            r = P.browser_automation_probe()
        self.assertEqual(m.call_args_list[1].args[0], ["ps", "-axo", "pid=,comm="])
        self.assertEqual([f["pid"] for f in r["debuggable"]], [302])

    def test_garbage_output_is_not_a_finding(self):
        self.assertEqual(P.parse_debuggable_browsers(P.parse_ps("\x00\x01garbage\n\n   \nabc def\n")), [])
        self.assertEqual(P.parse_debuggable_browsers([{"pid": 1}]), [])


class ProcessParsers(unittest.TestCase):
    def test_ps_detailed_bad_date_keeps_the_row(self):
        out = "COMMAND garbage\n\n  77     1 Xyz Abc 99 99:99:99 2025 /usr/bin/thing\n"
        p = P.parse_ps_detailed(out)
        self.assertEqual((p[0]["pid"], p[0]["started_at"], p[0]["cmd"]), (77, None, "/usr/bin/thing"))

    def test_cim_date_shapes(self):
        self.assertEqual(P._cim_date({"value": "/Date(1700000000000)/"}), "2023-11-14T22:13:20Z")
        self.assertEqual(P._cim_date({"DateTime": "/Date(0)/"}), "1970-01-01T00:00:00Z")
        self.assertEqual(P._cim_date(1700000000000), "2023-11-14T22:13:20Z")
        self.assertEqual(P._cim_date(1700000000000.0), "2023-11-14T22:13:20Z")
        self.assertIsNone(P._cim_date(None))
        self.assertIsNone(P._cim_date(["x"]))
        self.assertEqual(P._cim_date("20251120120000.000000+330"), "2025-11-20T06:30:00Z")
        self.assertEqual(P._cim_date("2025-11-20T10:00:00Z"), "2025-11-20T10:00:00Z")
        self.assertEqual(P._cim_date("2025-11-20T10:00:00"), "2025-11-20T10:00:00Z")
        self.assertIsNone(P._cim_date("yesterday-ish"))

    def test_win32_json_shapes(self):
        one = P.parse_win32_process_json('{"ProcessId": 5, "ParentProcessId": null, "Name": "a.exe", "ExecutablePath": null, "CreationDate": null}')
        self.assertEqual(one, [{"pid": 5, "ppid": 0, "started_at": None, "cmd": "a.exe"}])
        self.assertEqual(P.parse_win32_process_json('[{"ProcessId": "x"}, 3, {"Name": "n"}]'), [])
        self.assertEqual(P.parse_win32_process_json('{"ProcessId": 6}')[0]["cmd"], "")

    def test_win32_csv_skips_bad_rows(self):
        out = '"ProcessId","ParentProcessId","Name","ExecutablePath","CreationDate"\n"x","1","a","b","c"\n"9","","n","","/Date(0)/"\n'
        self.assertEqual(P.parse_win32_process_csv(out), [{"pid": 9, "ppid": 0, "started_at": "1970-01-01T00:00:00Z", "cmd": "n"}])
        self.assertEqual(P.parse_win32_process_csv(""), [])

    def test_tasklist_garbage(self):
        self.assertEqual(P.parse_tasklist_csv('garbage\n"only one"\n"a","notdigits"\n'), [])

    def test_list_processes_windows_json_then_tasklist_fallback(self):
        j = '[{"ProcessId": 4, "Name": "System"}]'
        with os_("Windows"), mock.patch.object(P, "run", return_value=(j, None)) as m:
            procs, err = P.list_processes()
            self.assertEqual(procs[0]["pid"], 4)
            self.assertEqual(m.call_count, 1)
        fake = runs({("powershell",): ("", "denied"), ("tasklist",): ('"a.exe","12","Console","1","9 K"\n', None)})
        with os_("Windows"), mock.patch.object(P, "run", side_effect=fake):
            procs, err = P.list_processes()
            self.assertEqual(procs, [{"pid": 12, "cmd": "a.exe"}])
            self.assertIsNone(err)

    def test_list_processes_unix_and_failure(self):
        with os_("Linux"), mock.patch.object(P, "run", return_value=("  1     0 Thu Nov 20 06:00:00 2025 init\n", None)) as m:
            procs, err = P.list_processes()
            self.assertEqual(procs[0]["cmd"], "init")
            self.assertEqual(m.call_args.kwargs["env"], {"LC_ALL": "C"})
        with os_("Darwin"), mock.patch.object(P, "run", return_value=("", "ps not found")):
            self.assertEqual(P.list_processes(), ([], "ps not found"))

    def test_process_name_variants(self):
        self.assertEqual(P.process_name("C:\\a\\b\\Tool.EXE"), "Tool")
        self.assertEqual(P.process_name("plain"), "plain")
        self.assertEqual(P.process_name("/usr/bin/x y"), "x y")

    def test_apple_system_daemons_are_not_remote_access(self):
        procs = [{"pid": 1, "cmd": "/System/Library/PrivateFrameworks/CoreParsec.framework/Versions/A/parsecd"},
                 {"pid": 2, "cmd": "/usr/libexec/parsecd"}, {"pid": 3, "cmd": "/usr/sbin/screensharingd"},
                 {"pid": 4, "cmd": "/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/MacOS/ARDAgent"},
                 {"pid": 5, "cmd": "/Applications/Parsec.app/Contents/MacOS/parsecd"}, {"pid": 9, "cmd": "/Applications/AnyDesk.app/Contents/MacOS/AnyDesk"}]
        c = P.classify_processes(procs, self_pid=9)
        self.assertEqual(sorted((p["name"], tuple(p["pids"])) for p in c["remote_access"]),
                         [("Apple Remote Desktop", (4,)), ("Parsec", (5,)), ("macOS Screen Sharing", (3,))])


class Network(unittest.TestCase):
    def test_lsof_garbage_and_escaped_names(self):
        out = "COMMAND PID\nnot a connection\nCode\\x20Helper 12 u 1u IPv4 0 0t0 TCP 10.0.0.2:5000->1.1.1.1:443 (ESTABLISHED)\nx y TCP *:80 (LISTEN)\n"
        c = P.parse_lsof(out)
        self.assertEqual(len(c), 1)
        self.assertEqual(c[0]["proc"], "Code Helper")

    def test_netstat_variants(self):
        out = "garbage\n  TCP    [::]:135    [::]:0    LISTENING\n  TCP    10.0.0.4:5555   1.2.3.4:443  established  77\n"
        c = P.parse_netstat_windows(out)
        self.assertEqual((c[0]["state"], c[0]["pid"]), ("LISTEN", None))
        self.assertEqual((c[1]["state"], c[1]["pid"]), ("ESTABLISHED", 77))

    def test_remote_connections_cases(self):
        apps = [{"name": "Parsec", "pids": [5]}]
        base = {"proc": "", "remote": "9.9.9.9", "remote_port": 1}
        inbound = {**base, "pid": 5, "local_port": 7777, "state": "ESTABLISHED"}
        listen = {**base, "pid": 5, "local_port": 7777, "state": "LISTEN", "remote": None}
        r = P.remote_connections([listen, inbound, {**inbound, "remote": "8.8.8.8"}, {**inbound, "remote": "9.9.9.9"}], apps)
        self.assertEqual(r["established"][0]["peers"], ["9.9.9.9", "8.8.8.8"])
        self.assertEqual(r["listening"][0]["protocol"], "Parsec")
        # outbound (ephemeral local port) and loopback are nothing
        out = {**inbound, "local_port": 50000}
        loop = {**inbound, "remote": "127.0.0.1"}
        nopeer = {**inbound, "remote": None}
        self.assertEqual(P.remote_connections([listen, out, loop, nopeer], apps)["established"], [])
        # an unknown owner on a well-known port: listener context only
        r = P.remote_connections([{**base, "pid": 1, "proc": "svchost", "local_port": 3389, "state": "LISTEN", "remote": None},
                                  {**base, "pid": 1, "proc": "svchost", "local_port": 3389, "state": "ESTABLISHED"}], [])
        self.assertEqual((r["established"], r["listening"][0]["app"]), ([], "RDP"))
        # no lsof-name fallback: a socket whose pid is not a classified remote-access process is not attributed
        r = P.remote_connections([{**base, "pid": 99, "proc": "AnyDesk", "local_port": 7070, "state": "ESTABLISHED"}], [])
        self.assertEqual(r["established"], [])
        self.assertEqual(P.remote_connections([listen, inbound], apps)["established"][0]["pids"], [5])

    def test_network_probe_windows_unix_and_errors(self):
        net = "  TCP    0.0.0.0:3389   0.0.0.0:0   LISTENING   4\n"
        with os_("Windows"), mock.patch.object(P, "run", return_value=(net, None)) as m:
            r = P.network_probe()
            self.assertEqual(m.call_args.args[0][0], "netstat")
            self.assertEqual(r["listening"][0]["port"], 3389)
            self.assertNotIn("error", r)
        with os_("Linux"), mock.patch.object(P, "run", return_value=("", "lsof not found")):
            self.assertEqual(P.network_probe([]), {"established": [], "listening": [], "error": "lsof not found"})
        with os_("Darwin"), mock.patch.object(P, "run", return_value=("COMMAND\n", "exit 1")):  # lsof exits 1 with nothing to list
            self.assertIn("error", P.network_probe())


class RemoteSession(unittest.TestCase):
    def test_non_windows_is_never_remote(self):
        with os_("Darwin"):
            self.assertEqual(P.remote_session_probe(), {"remote": False, "reasons": []})

    def test_windows_sm_remotesession(self):
        for metric, expect in ((1, True), (0, False)):
            win = mock.MagicMock()
            win.user32.GetSystemMetrics.return_value = metric
            with os_("Windows"), mock.patch.object(ctypes, "windll", win, create=True):
                r = P.remote_session_probe()
                win.user32.GetSystemMetrics.assert_called_with(0x1000)
                self.assertEqual(r["remote"], expect)
        self.assertEqual(r["reasons"], [])

    def test_windows_api_failure_is_not_remote(self):
        win = mock.MagicMock()
        win.user32.GetSystemMetrics.side_effect = OSError("denied")
        with os_("Windows"), mock.patch.object(ctypes, "windll", win, create=True):
            self.assertEqual(P.remote_session_probe(), {"remote": False, "reasons": []})
        with os_("Windows"), mock.patch.object(ctypes, "windll", mock.MagicMock(), create=True):
            self.assertTrue(P.remote_session_probe()["remote"])  # a truthy MagicMock return is a non-zero metric


class Displays(unittest.TestCase):
    def setUp(self):
        P._TTL_CACHE.clear()
        self.addCleanup(P._TTL_CACHE.clear)

    MAC = ('{"SPDisplaysDataType":[{"spdisplays_ndrvs":[{"_name":"Color LCD","_spdisplays_resolution":"1512 x 982",'
           '"spdisplays_connection_type":"spdisplays_internal"},{"_name":"DELL U2720Q","_spdisplays_pixels":"3840 x 2160","spdisplays_mirror":"spdisplays_on"},'
           '{"_name":"Hidden Studio Display"},{"_name":"Sidecar Display (AirPlay)"}]}]}')

    def test_macos(self):
        with os_("Darwin"), mock.patch.object(P, "run", return_value=(self.MAC, None)):
            r = P.displays_probe()
        self.assertEqual(r["count"], 4)
        self.assertEqual(r["virtual"], ["Sidecar Display (AirPlay)"], "'Hidden' contains 'idd' but is an ordinary name")
        self.assertTrue(r["displays"][0]["builtin"])
        self.assertTrue(r["displays"][1]["mirror"])
        self.assertNotIn("error", r)

    def test_macos_garbage_and_failure(self):
        self.assertEqual(P.parse_macos_displays("not json"), [])
        with os_("Darwin"), mock.patch.object(P, "run", return_value=("", "permission denied")):
            r = P.displays_probe()
        self.assertEqual((r["count"], r["error"]), (0, "permission denied"))

    def test_macos_system_profiler_output_is_cached(self):
        t = {"v": 0.0}
        with os_("Darwin"), mock.patch.object(P, "run", return_value=(self.MAC, None)) as m, mock.patch.object(P.time, "monotonic", lambda: t["v"]):
            for _ in range(3):
                self.assertEqual(P.displays_probe()["count"], 4)
                t["v"] += 2
            self.assertEqual(m.call_count, 1, "one system_profiler run per DISPLAYS_TTL_S, not one per scan")
            t["v"] += P.DISPLAYS_TTL_S
            P.displays_probe()
            self.assertEqual(m.call_count, 2)
        with os_("Darwin"), mock.patch.object(P, "run", return_value=("", "boom")) as m:
            P._TTL_CACHE.clear()
            P.displays_probe()
            P.displays_probe()
            self.assertEqual(m.call_count, 2, "a failed run is not cached")

    def test_windows_and_linux(self):
        with os_("Windows"), mock.patch.object(P, "run", return_value=("DELL U2720Q\n\n  \nSpacedesk Monitor\n", None)):
            r = P.displays_probe()
        self.assertEqual((r["count"], r["virtual"]), (2, ["Spacedesk Monitor"]))
        xr = "Monitors: 2\n 0: +*eDP-1 1920/344x1080/194+0+0  eDP-1\n 1: +HDMI-1 1920/527x1080/296+1920+0  HDMI-1\n\n"
        with os_("Linux"), mock.patch.object(P, "run", return_value=(xr, None)):
            r = P.displays_probe()
        self.assertEqual(r["count"], 2)
        self.assertTrue(r["displays"][0]["builtin"])
        self.assertFalse(r["displays"][1]["builtin"])

    def test_catalogue_word_boundaries(self):
        for ok in ("Jump Desktop Virtual Display", "JumpDesktop", "Luna Display", "Duet Display", "IDD HDMI Dongle", "BetterDisplay Dummy"):
            self.assertTrue(P.VIRTUAL_DISPLAY.search(ok), ok)
        for ok in ("OBS Virtual Camera", "OBS-Camera", "NDI Video", "Camo", "Elgato Virtual Camera"):
            self.assertTrue(P.VIRTUAL_CAMERA.search(ok), ok)
        for honest in ("Hidden Studio Display", "Philips Lunar 24", "Jumpstart Monitor"):
            self.assertFalse(P.VIRTUAL_DISPLAY.search(honest), honest)
        for honest in ("Standing Desk Cam", "Jobs Cam", "Camera Hindi", "Logitech BRIO", "FaceTime HD Camera", "Integrated Webcam", "Chamois cam"):
            self.assertFalse(P.VIRTUAL_CAMERA.search(honest), honest)


HIDUTIL_ONE = ("0x46d 0xc52b 0x1 1 6 0x1 USB AppleUserHIDEventDriver USB Receiver (null) 0\n"
               "0x46d 0xc52b 0x1 1 6 0x1 USB AppleUserHIDEventDriver USB Receiver (null) 0\n"
               "0x0 0x0 0x2 1 1 0x2 USB IOHIDDevice (null) (null) 0\n"
               "0x0 0x0 0x3 12 1 0x3 USB IOHIDDevice Consumer Control (null) 0\n"
               "garbage line\n")


class Inputs(unittest.TestCase):
    def test_hidutil_dedupes_and_ignores_other_pages(self):
        d = P.parse_hidutil(HIDUTIL_ONE)
        self.assertEqual([(x["kind"], x["product"]) for x in d], [("keyboard", "USB Receiver"), ("pointer", "")])

    def test_linux_parse(self):
        txt = ('N: Name="AT Translated Set 2 keyboard"\nH: Handlers=sysrq kbd event3 leds\n\n'
               'N: Name="Logitech USB Mouse"\nH: Handlers=mouse0 event4\n\n'
               'N: Name="Power Button"\nH: Handlers=kbd event0\n\n'
               'N: Name="nohandlers"\n\nH: Handlers=kbd\n')
        d = P.parse_linux_input(txt)
        self.assertEqual([(x["kind"], x["builtin"]) for x in d], [("keyboard", True), ("pointer", False)])

    def test_pnp_without_ids_and_mouse(self):
        d = P.parse_pnp_hid("Mouse|HID-compliant mouse")
        self.assertEqual((d["kind"], d["vendor_id"], d["transport"]), ("pointer", None, None))
        self.assertEqual(P.parse_pnp_hid("Keyboard")["product"], "")

    def test_probe_macos_virtual_and_external(self):
        out = HIDUTIL_ONE + "0x0 0x0 0x9 1 2 0x9 Virtual IOHIDUserDevice Jump Desktop Virtual Mouse (null) 0\n"
        with os_("Darwin"), mock.patch.object(P, "run", return_value=(out, None)):
            r = P.input_probe()
        self.assertEqual((r["keyboards"], r["pointers"]), (1, 2))
        self.assertEqual([v["product"] for v in r["virtual"]], ["Jump Desktop Virtual Mouse"])
        self.assertEqual(r["external"][0]["product"], "USB Receiver")

    def test_ordinary_keyboards_are_not_virtual(self):
        for name in ("Karabiner DriverKit VirtualHIDKeyboard", "Logitech Universal Receiver", "Remote Control Keyboard", "Virtual KVM Keyboard"):
            out = f"0x1 0x2 0x3 1 6 0x1 USB X {name} (null) 0\n"
            with os_("Darwin"), mock.patch.object(P, "run", return_value=(out, None)):
                self.assertEqual(P.input_probe()["virtual"], [], name)

    def test_probe_windows(self):
        out = "Keyboard|HID Keyboard Device|HID\\VID_046D&PID_C52B&MI_00\\7&1\nMouse|\nbad line without pipe\nMouse|Parsec Virtual Mouse|ROOT\\X\\0\n"
        with os_("Windows"), mock.patch.object(P, "run", return_value=(out, None)):
            r = P.input_probe()
        self.assertEqual((r["keyboards"], r["pointers"]), (1, 1))
        self.assertEqual(r["virtual"][0]["product"], "Parsec Virtual Mouse")

    def test_probe_linux_file_and_oserror(self):
        txt = 'N: Name="Logitech USB Mouse"\nH: Handlers=mouse0 event4\n'
        with os_("Linux"), mock.patch("builtins.open", mock.mock_open(read_data=txt)):
            self.assertEqual(P.input_probe()["pointers"], 1)
        with os_("Linux"), mock.patch("builtins.open", side_effect=PermissionError("denied")):
            r = P.input_probe()
        self.assertEqual((r["keyboards"], r["pointers"], r["error"]), (0, 0, "denied"))

    def test_probe_macos_error_with_no_devices(self):
        with os_("Darwin"), mock.patch.object(P, "run", return_value=("", "hidutil not found")):
            self.assertEqual(P.input_probe()["error"], "hidutil not found")


class Media(unittest.TestCase):
    MAC = ('{"SPCameraDataType":[{"_name":"FaceTime HD Camera"},{"_name":"OBS Virtual Camera"}],'
           '"SPAudioDataType":[{"_items":[{"_name":"MacBook Pro Microphone","coreaudio_device_input":1,'
           '"coreaudio_default_audio_input_device":"spaudio_yes"},{"_name":"BlackHole 2ch","coreaudio_device_input":2},'
           '{"_name":"Loopback Audio","coreaudio_device_output":2}]}]}')

    def test_macos_installed_virtual_drivers_are_not_active(self):
        with os_("Darwin"), mock.patch.object(P, "run", return_value=(self.MAC, None)):
            r = P.media_devices_probe()
        self.assertEqual(r["virtual"], ["BlackHole 2ch", "Loopback Audio", "OBS Virtual Camera"])
        self.assertEqual(r["default_input"], "MacBook Pro Microphone")
        self.assertEqual({d["name"]: (d["kind"], d["active"]) for d in r["virtual_devices"]},
                         {"BlackHole 2ch": ("audio_input", False), "Loopback Audio": ("audio_output", False), "OBS Virtual Camera": ("camera", False)})
        self.assertEqual(len(r["devices"]), 5)

    def test_macos_virtual_default_input_is_active(self):
        out = self.MAC.replace('"coreaudio_default_audio_input_device":"spaudio_yes"},{"_name":"BlackHole 2ch","coreaudio_device_input":2}',
                               '"coreaudio_device_input":1},{"_name":"BlackHole 2ch","coreaudio_device_input":2,"coreaudio_default_audio_input_device":"spaudio_yes"}')
        with os_("Darwin"), mock.patch.object(P, "run", return_value=(out, None)):
            r = P.media_devices_probe()
        self.assertEqual(r["default_input"], "BlackHole 2ch")
        self.assertEqual([d["name"] for d in r["virtual_devices"] if d["active"]], ["BlackHole 2ch"])

    def test_macos_garbage_and_missing_keys(self):
        for out in ("not json", "", "[]"):
            with os_("Darwin"), mock.patch.object(P, "run", return_value=(out, "boom")):
                self.assertEqual(P.media_devices_probe(), {"devices": [], "virtual": [], "virtual_devices": [], "default_input": None})
        with os_("Darwin"), mock.patch.object(P, "run", return_value=('{"SPCameraDataType":[{}],"SPAudioDataType":[{}]}', None)):
            self.assertEqual(P.media_devices_probe()["devices"], [""])

    REG = r"""
HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture\{0.0.1.00000000}.{aaaa-1}
    DeviceState    REG_DWORD    0x1
    Role:0    REG_BINARY    E8070B00020013000A001E0000000000

HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture\{0.0.1.00000000}.{aaaa-1}\Properties
    {a45c254e-df1c-4efd-8020-67d146a850e0},2    REG_SZ    Microphone
    {b3f8fa53-0004-438e-9003-51a46e139bfc},6    REG_SZ    Realtek(R) Audio

HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture\{0.0.1.00000000}.{bbbb-2}
    DeviceState    REG_DWORD    0x1
    Role:0    REG_BINARY    E8070B00020013000B00000000000000

HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture\{0.0.1.00000000}.{bbbb-2}\Properties
    {a45c254e-df1c-4efd-8020-67d146a850e0},2    REG_SZ    CABLE Output
    {b3f8fa53-0004-438e-9003-51a46e139bfc},6    REG_SZ    VB-Audio Virtual Cable

HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture\{0.0.1.00000000}.{cccc-3}
    DeviceState    REG_DWORD    0x4
    Role:0    REG_BINARY    E9070B00020013000B00000000000000
"""

    def test_windows_default_capture_device_from_the_registry(self):
        self.assertEqual(P.parse_mmdevices_capture(self.REG), "CABLE Output (VB-Audio Virtual Cable)", "newest Role:0 among active devices")
        self.assertIsNone(P.parse_mmdevices_capture(""))
        self.assertEqual(P.parse_mmdevices_capture(self.REG.replace("0B00000000000000", "0900000000000000", 1)), "Microphone (Realtek(R) Audio)")

    def test_windows(self):
        def fake(cmd, timeout=8.0, env=None):
            if cmd[0] == "reg":
                return self.REG, None
            return "Camera|Integrated Camera\n\nAudioEndpoint|CABLE Output (VB-Audio Virtual Cable)\nAudioEndpoint|VoiceMeeter Input (VB-Audio VoiceMeeter VAIO)\n", None
        with os_("Windows"), mock.patch.object(P, "run", side_effect=fake):
            r = P.media_devices_probe()
        self.assertEqual(r["virtual"], ["CABLE Output (VB-Audio Virtual Cable)", "VoiceMeeter Input (VB-Audio VoiceMeeter VAIO)"])
        self.assertEqual({d["name"]: d["active"] for d in r["virtual_devices"]},
                         {"CABLE Output (VB-Audio Virtual Cable)": True, "VoiceMeeter Input (VB-Audio VoiceMeeter VAIO)": False})

    def test_linux(self):
        def fake_open(path, *a, **k):
            return mock.mock_open(read_data={"/sys/class/video4linux/video0/name": "Integrated_Webcam\n",
                                             "/sys/class/video4linux/video1/name": "OBS Virtual Camera\n"}[path])()
        with os_("Linux"), mock.patch.object(P.os, "listdir", return_value=["video0", "video1"]), mock.patch("builtins.open", fake_open):
            r = P.media_devices_probe()
        self.assertEqual(r["virtual"], ["OBS Virtual Camera"])
        self.assertFalse(r["virtual_devices"][0]["active"])
        with os_("Linux"), mock.patch.object(P.os, "listdir", side_effect=FileNotFoundError):
            self.assertEqual(P.media_devices_probe(), {"devices": [], "virtual": [], "virtual_devices": [], "default_input": None})


class Vm(unittest.TestCase):
    def test_macos(self):
        fake = runs({("sysctl", "-n", "kern.hv_vmm_present"): ("1\n", None), ("sysctl", "-n", "hw.model"): ("VMware7,1\n", None)})
        with os_("Darwin"), mock.patch.object(P, "run", side_effect=fake):
            r = P.vm_probe()
        self.assertEqual((r["vm"], len(r["reasons"])), (True, 2))
        fake = runs({("sysctl", "-n", "kern.hv_vmm_present"): ("0\n", None), ("sysctl", "-n", "hw.model"): ("MacBookPro18,3\n", None)})
        with os_("Darwin"), mock.patch.object(P, "run", side_effect=fake):
            self.assertEqual(P.vm_probe(), {"vm": False, "reasons": []})

    def test_macos_sysctl_missing(self):
        with os_("Darwin"), mock.patch.object(P, "run", return_value=("", "sysctl not found")):
            self.assertFalse(P.vm_probe()["vm"])

    def test_windows(self):
        with os_("Windows"), mock.patch.object(P, "run", return_value=("VMware, Inc. VMware7,1\n", None)):
            self.assertTrue(P.vm_probe()["vm"])
        with os_("Windows"), mock.patch.object(P, "run", return_value=("Dell Inc. XPS 13\n", None)):
            self.assertFalse(P.vm_probe()["vm"])

    def test_linux(self):
        def fake_open(path, *a, **k):
            if path.endswith("product_name"):
                return mock.mock_open(read_data="VirtualBox\n")()
            raise PermissionError("denied")
        with os_("Linux"), mock.patch("builtins.open", fake_open):
            r = P.vm_probe()
        self.assertEqual(r, {"vm": True, "reasons": ["VirtualBox"]})
        with os_("Linux"), mock.patch("builtins.open", mock.mock_open(read_data="Dell Inc.\n")):
            self.assertFalse(P.vm_probe()["vm"])

    def test_host_info(self):
        with mock.patch.object(P.platform, "release", return_value="1"), mock.patch.object(P.platform, "machine", return_value="arm64"), \
                mock.patch.object(P.platform, "python_version", return_value="3.9.0"), os_("Darwin"):
            self.assertEqual(P.host_info(), {"os": "Darwin", "release": "1", "machine": "arm64", "python": "3.9.0"})


class Allowlist(unittest.TestCase):
    def test_defaults_env_file_and_bad_file(self):
        base = P.load_capture_allowlist(None)
        self.assertNotIn("com.apple.", base["bundle_prefixes"], "Apple apps are exempt by a verified Apple signature, not a claimed bundle id")
        import json
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            good, bad, notdict = Path(d) / "a.json", Path(d) / "b.json", Path(d) / "c.json"
            good.write_text(json.dumps({"team_ids": ["ABC"], "bundle_ids": ["Com.Foo"], "bundle_prefixes": ["Com.Bar."]}))
            bad.write_text("{nope")
            notdict.write_text("[1]")
            al = P.load_capture_allowlist(str(good))
            self.assertIn("ABC", al["team_ids"])
            self.assertIn("com.foo", al["bundle_ids"])
            self.assertIn("com.bar.", al["bundle_prefixes"])
            self.assertEqual(P.load_capture_allowlist(str(bad)), base)
            self.assertEqual(P.load_capture_allowlist(str(notdict)), base)
            self.assertEqual(P.load_capture_allowlist(str(Path(d) / "missing.json")), base)
            with mock.patch.dict(os.environ, {"PROCTOR_ALLOWLIST_FILE": str(good)}):
                self.assertIn("ABC", P.load_capture_allowlist(dev=True)["team_ids"])
                self.assertEqual(P.load_capture_allowlist(dev=False), base, "outside dev mode the candidate's env cannot extend it")
                with mock.patch.object(P, "dev_mode", return_value=False):
                    self.assertEqual(P.load_capture_allowlist(), base)
        self.assertNotIn("ABC", CAPTURE_TEAMS())

    def test_dev_mode_needs_the_flag_a_source_checkout_and_no_managed_install(self):
        self.assertTrue(P.dev_mode({"PROCTOR_DEV": "1"}, frozen=False, managed=False))
        self.assertFalse(P.dev_mode({}, frozen=False, managed=False))
        self.assertFalse(P.dev_mode({"PROCTOR_DEV": "1"}, frozen=True, managed=False), "never in a frozen build")
        self.assertFalse(P.dev_mode({"PROCTOR_DEV": "1"}, frozen=False, managed=True), "never in a managed install")
        with mock.patch("install_state.load", return_value={"managed": True, "install_root": "/x"}):
            self.assertFalse(P.dev_mode({"PROCTOR_DEV": "1"}, frozen=False))

    def test_allowlisted_needs_a_verified_signature(self):
        al = P.load_capture_allowlist(None)
        ok = lambda **k: P.allowlisted({"verified": True, "apple_platform": False, "team_id": None, "identifier": None, **k}, al)  # noqa: E731
        self.assertTrue(ok(apple_platform=True))
        self.assertTrue(ok(team_id="2BUA8C4S2C"))
        self.assertTrue(ok(team_id="ZZZZZ99999", identifier="com.bitwarden.desktop"), "listed identifier under a real Developer ID")
        self.assertTrue(ok(team_id="ZZZZZ99999", identifier="ai.skillbrew.proctor"))
        self.assertFalse(ok(identifier="com.bitwarden.desktop"), "ad-hoc signature: verifies, but proves nothing")
        self.assertFalse(ok(team_id="ZZZZZ99999", identifier="com.apple.overlay"), "a Developer ID cannot claim com.apple.*")
        self.assertFalse(ok(team_id="ZZZZZ99999", identifier="com.evil"))
        self.assertFalse(P.allowlisted({"verified": False, "apple_platform": True, "team_id": "2BUA8C4S2C", "identifier": "com.bitwarden.desktop"}, al))


def CAPTURE_TEAMS():
    return P.CAPTURE_ALLOWLIST["team_ids"]  # the module constant must not be mutated by a loaded file


class Signing(unittest.TestCase):
    def test_system_path_and_roots(self):
        with os_("Darwin"):
            self.assertTrue(P.is_system_path("/System/Library/x"))
            self.assertFalse(P.is_system_path("/usr/local/bin/x"))
            self.assertFalse(P.is_system_path("/Applications/X.app/Contents/MacOS/X"))
        with os_("Windows"):
            self.assertFalse(P.is_system_path("/System/x"))
        self.assertEqual(P.signing_root("/A/B.app/Contents/MacOS/B"), "/A/B.app")
        self.assertEqual(P.signing_root("/bin/ls"), "/bin/ls")

    def test_parse_codesign_authority_shapes(self):
        self.assertEqual(P.parse_codesign("")["signed"], False)
        t = "Identifier=a.b\nAuthority=Developer ID Application: Acme Inc (ABCDE12345)\nTeamIdentifier=ABCDE12345\n"
        self.assertEqual(P.parse_codesign(t), {"signed": True, "team_id": "ABCDE12345", "signer": "Acme Inc", "identifier": "a.b"})
        self.assertEqual(P.parse_codesign("Authority=Software Signing\nTeamIdentifier=not set\n")["signer"], "Apple")
        self.assertEqual(P.parse_codesign("Authority=Some Other CA\n")["signer"], "Some Other CA")

    def test_authenticode_shapes(self):
        j = ('[{"Path":"C:\\\\A.exe","Status":0,"Subject":"CN=\\"Quoted, Co\\", O=\\"Acme, Inc.\\", C=US"},'
             '{"Path":"C:\\\\B.exe","Status":"Valid","Subject":"CN=Bob Co"},{"Path":"C:\\\\C.exe","Status":1,"Subject":"O=Evil"},'
             '{"Path":"C:\\\\D.exe","Status":"Valid","Subject":null},{"Path":""},"x"]')
        r = P.parse_authenticode_json(j)
        self.assertEqual(r["c:\\a.exe"], {"signed": True, "team_id": None, "signer": "Acme, Inc."})
        self.assertEqual(r["c:\\b.exe"]["signer"], "Bob Co")
        self.assertFalse(r["c:\\c.exe"]["signed"])
        self.assertEqual(r["c:\\d.exe"], {"signed": False, "team_id": None, "signer": None})
        self.assertEqual(P.parse_authenticode_json("garbage"), {})
        self.assertEqual(len(P.parse_authenticode_json('{"Path":"C:\\\\Z.exe","Status":0,"Subject":"O=Z"}')), 1)

    def test_bundle_id_of(self):
        import plistlib
        import tempfile
        self.assertIsNone(P.bundle_id_of("/bin/ls"))
        with tempfile.TemporaryDirectory() as d:
            app = Path(d) / "X.app"
            (app / "Contents").mkdir(parents=True)
            self.assertIsNone(P.bundle_id_of(str(app)))
            (app / "Contents" / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": "com.x.y"}))
            self.assertEqual(P.bundle_id_of(str(app)), "com.x.y")
            (app / "Contents" / "Info.plist").write_bytes(b"not a plist")
            self.assertIsNone(P.bundle_id_of(str(app)))

    def test_static_lookups_use_the_right_commands(self):
        with mock.patch.object(P, "run_all", return_value=("TEXT", 0)) as m:
            self.assertEqual(P.SignatureCache._codesign("/A.app"), "TEXT")
            self.assertEqual(m.call_args.args[0][:2], ["codesign", "-dv"])
        with mock.patch.object(P, "run_all", return_value=("", 0)) as m:
            self.assertTrue(P.SignatureCache._verify("/A.app", P.REQ_APPLE))
            self.assertEqual(m.call_args.args[0], ["codesign", "--verify", "--strict", "-R=anchor apple", "/A.app"])
        with mock.patch.object(P, "run_all", return_value=("invalid signature", 3)):
            self.assertFalse(P.SignatureCache._verify("/A.app", P.REQ_APPLE_ISSUED))
        paths = ["C:\\it's.exe", "C:\\b\u2019s [1].exe", "C:\\*.exe", "C:\\x\n; rm.exe"]
        with mock.patch.object(P, "run", return_value=("{}", None)) as m:
            self.assertEqual(P.SignatureCache._authenticode(paths), "{}")
        script = m.call_args.args[0][-1]
        for p in paths:
            self.assertNotIn(p, script, "no path is ever spliced into the PowerShell text")
        self.assertIn("-LiteralPath", script)
        self.assertNotIn("-FilePath", script)
        self.assertEqual(m.call_args.kwargs["env"]["SB_SIG_PATHS"].split("\n"), paths[:3], "a path with a newline is dropped")
        with mock.patch.object(P, "run") as m:
            self.assertEqual(P.SignatureCache._authenticode(["C:\\a\nb.exe"]), "")
            m.assert_not_called()

    def test_resolve_macos_budget_system_and_unresolvable(self):
        calls = []
        sc = P.SignatureCache(codesign=lambda p: calls.append(p) or "Authority=Developer ID Application: A (ABCDE12345)\nTeamIdentifier=ABCDE12345\nIdentifier=i.d\n")
        with os_("Darwin"), mock.patch.object(P, "bundle_id_of", return_value=None):
            n = sc.resolve(["/System/Library/x", "/Applications/A.app/Contents/MacOS/a", "/Applications/A.app/Contents/MacOS/b",
                            "/Applications/B.app/Contents/MacOS/b", "relative/path", "/Applications/C.app/Contents/MacOS/c"], budget=2)
            self.assertEqual(n, 2)
            self.assertEqual(calls, ["/Applications/A.app", "/Applications/B.app"], "one lookup per bundle, capped by the budget")
            self.assertEqual(sc.get("/Applications/A.app/Contents/MacOS/zzz")["bundle_id"], "i.d")
            self.assertEqual(sc.get("/System/Library/x")["signer"], "Apple")
            self.assertIsNone(sc.get("/Applications/C.app/Contents/MacOS/c"), "over budget: unresolved, not guessed")
            self.assertIsNone(sc.get("relative/path"))
            self.assertEqual(sc.resolve(["/Applications/A.app/Contents/MacOS/a"]), 0, "cached")

    def test_resolve_windows(self):
        seen = []
        sc = P.SignatureCache(authenticode=lambda paths: seen.append(paths) or '[{"Path":"C:\\\\A.exe","Status":0,"Subject":"O=Acme"}]')
        with os_("Windows"):
            n = sc.resolve(["C:\\A.exe", "C:\\a.exe", "C:\\B.exe", "System", "C:\\C.exe"], budget=2)
            self.assertEqual((n, seen), (2, [["C:\\A.exe", "C:\\B.exe"]]))
            self.assertTrue(sc.get("C:\\A.EXE")["signed"])
            self.assertFalse(sc.get("C:\\B.exe")["signed"])
            self.assertEqual(sc.resolve(["C:\\A.exe"]), 0)
            self.assertIsNone(sc.get("System"))


class NewProcesses(unittest.TestCase):
    def test_tracker_start_set_confirm_cap_and_dedupe(self):
        t = P.NewProcessTracker(cap=3, need=2)
        p = lambda pid, cmd, ppid=1: {"pid": pid, "ppid": ppid, "started_at": "t", "cmd": cmd}  # noqa: E731
        self.assertEqual(t.update([p(1, "/a")]), [])
        new = [p(2, "/new"), p(3, "/new"), p(4, "/self"), p(5, "/child", ppid=99)]
        self.assertEqual(t.update(new, {4, 99}), [], "first sighting is not enough")
        out = t.update(new, {4, 99})
        self.assertEqual([x["pid"] for x in out], [2], "workers of one executable report once")
        t.mark(out[0])
        self.assertEqual(t.update(new, {4, 99}), [], "reported once")
        t.update([p(1, "/a")])
        self.assertEqual(t.pending, {})
        # a blink (seen once, gone, seen again) never accumulates
        t2 = P.NewProcessTracker()
        t2.update([])
        self.assertEqual((t2.update([p(7, "/b")]), t2.update([]), t2.update([p(7, "/b")])), ([], [], []))
        # cap reached
        t3 = P.NewProcessTracker(cap=1, need=1)
        t3.update([])
        first = t3.update([p(1, "/x")])
        t3.mark(first[0])
        self.assertEqual(t3.update([p(1, "/x"), p(2, "/y")]), [])

    def test_known_path_marked_done_without_a_report(self):
        t = P.NewProcessTracker(need=1)
        t.update([])
        t.mark({"pid": 1, "started_at": "t", "cmd": "/same"})
        self.assertEqual(t.update([{"pid": 2, "ppid": 1, "started_at": "t2", "cmd": "/same"}]), [])
        self.assertEqual(len(t.done), 2)

    def test_payload(self):
        pl = P.new_process_payload({"pid": 1, "cmd": "/A/B.app/x"}, {"team_id": "T", "signer": "S", "signed": True})
        self.assertEqual((pl["name"], pl["team_id"], pl["signed"], pl["ppid"]), ("B", "T", True, None))
        self.assertFalse(P.new_process_payload({"pid": 1, "cmd": "x"}, {})["signed"])


class AiTools(unittest.TestCase):
    def test_identification_order(self):
        self.assertEqual(P.identify_ai_tool("/x/y", {"team_id": "Q6L2SF6YDW"})["match"], "team_id")
        self.assertEqual(P.identify_ai_tool("/x/y", {"bundle_id": "com.anthropic.claudefordesktop"})["match"], "bundle_id")
        self.assertEqual(P.identify_ai_tool("/x/Cluely", None)["match"], "name")
        self.assertIsNone(P.identify_ai_tool("/x/notepad", None))
        self.assertIsNone(P.identify_ai_tool("/x/Claude Code Helper", {}), "^claude$ must not match a longer name")

    def test_running_dedupes_prefers_team_id_and_skips_system(self):
        sc = P.SignatureCache(codesign=lambda p: "")
        sc.cache["/Applications/Claude.app"] = {"team_id": "Q6L2SF6YDW", "bundle_id": None, "signed": True, "signer": "Anthropic"}
        procs = [{"pid": 1, "cmd": "/Applications/Claude.app/Contents/MacOS/Claude"}, {"pid": 2, "cmd": "/System/Library/x/claude"},
                 {"pid": 3, "cmd": "/Applications/Claude.app/Contents/Frameworks/claude"}, {"pid": 4, "cmd": "/opt/claude"},
                 {"pid": 5, "cmd": "/opt/Cluely"}, {"pid": 6, "cmd": ""}, {"pid": 7, "cmd": "/opt/Cluely"}, {"pid": 8, "cmd": "/opt/chatgpt"}]
        with os_("Darwin"), mock.patch.object(P, "bundle_id_of", return_value=None):
            r = P.ai_tools_running(procs, sc, self_pid=8)
        self.assertEqual([(h["name"], h["match"]) for h in r], [("Claude", "team_id"), ("Cluely", "name")])


class Frontmost(unittest.TestCase):
    def test_parse_lsappinfo_partial(self):
        self.assertEqual(P.parse_lsappinfo('"pid"=5'), {"name": None, "bundle_id": None, "pid": 5})

    def test_macos(self):
        fake = runs({("lsappinfo", "front"): ("ASN:0x0-1\n", None),
                     ("lsappinfo", "info"): ('"LSDisplayName"="Code"\n"pid"=9', None)})
        with os_("Darwin"), mock.patch.object(P, "run", side_effect=fake):
            self.assertEqual(P.frontmost_info()["name"], "Code")
        with os_("Darwin"), mock.patch.object(P, "run", return_value=("  \n", "denied")):
            self.assertIsNone(P.frontmost_info())

    def test_windows(self):
        win = mock.MagicMock()
        win.user32.GetWindowThreadProcessId.side_effect = lambda hwnd, ref: setattr(ref._obj, "value", 42)
        with os_("Windows"), mock.patch.object(ctypes, "windll", win, create=True):
            self.assertEqual(P.frontmost_info({42: "chrome"}), {"name": "chrome", "bundle_id": None, "pid": 42})
            self.assertEqual(P.frontmost_info()["name"], None)
        win.user32.GetWindowThreadProcessId.side_effect = lambda hwnd, ref: None  # no foreground window
        with os_("Windows"), mock.patch.object(ctypes, "windll", win, create=True):
            self.assertIsNone(P.frontmost_info())
        win.user32.GetForegroundWindow.side_effect = OSError("denied")
        with os_("Windows"), mock.patch.object(ctypes, "windll", win, create=True):
            self.assertIsNone(P.frontmost_info())

    def test_linux_unknown(self):
        with os_("Linux"):
            self.assertIsNone(P.frontmost_info())

    def test_is_browser(self):
        self.assertFalse(P.is_browser(None))
        self.assertTrue(P.is_browser({"bundle_id": "com.Google.Chrome", "name": None}))
        self.assertTrue(P.is_browser({"bundle_id": None, "name": "Safari"}))
        self.assertFalse(P.is_browser({"bundle_id": None, "name": "Code"}))
        self.assertFalse(P.is_browser({"bundle_id": None, "name": None}))


if __name__ == "__main__":
    unittest.main()
