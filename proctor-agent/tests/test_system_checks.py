"""Step 3b system checks: new_process, ai_tool_running, capture_excluded_window, input counters, synthetic_input_os,
hid_attached, frontmost_app. Parsers run on captured output (tests/fixtures); the logic is pure."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import agent as A  # noqa: E402
import probes as P  # noqa: E402
from test_agent import fake_scan  # noqa: E402

FIX = Path(__file__).resolve().parent / "fixtures"
read = lambda n: (FIX / n).read_text()  # noqa: E731
BROWSER = {"name": "Google Chrome", "bundle_id": "com.google.Chrome", "pid": 10}


class Parsers(unittest.TestCase):
    def test_ps_detailed(self):
        procs = P.parse_ps_detailed(read("ps_detailed.txt"))
        self.assertEqual(procs[0], {"pid": 1, "ppid": 0, "started_at": procs[0]["started_at"], "cmd": "/sbin/launchd"})
        self.assertRegex(procs[0]["started_at"], r"^2026-11-1[56]T\d\d:\d\d:\d\dZ$")
        brave = next(p for p in procs if "Brave" in p["cmd"])
        self.assertEqual((brave["pid"], brave["ppid"], brave["cmd"]), (1236, 1, "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"))
        self.assertEqual(procs[-1]["pid"], 900, "a single-digit day is padded with two spaces by ps")
        self.assertIsNotNone(procs[-1]["started_at"])

    def test_codesign(self):
        b = P.parse_codesign(read("codesign_brave.txt"))
        self.assertEqual((b["signed"], b["team_id"], b["signer"], b["identifier"]), (True, "KL8N8XSYF4", "Brave Software, Inc.", "com.brave.Browser"))
        a = P.parse_codesign(read("codesign_apple.txt"))
        self.assertEqual((a["signed"], a["team_id"], a["signer"]), (True, None, "Apple"))
        u = P.parse_codesign(read("codesign_unsigned.txt"))
        self.assertEqual((u["signed"], u["team_id"], u["signer"]), (False, None, None))

    def test_windows_process_json_and_csv(self):
        j = P.parse_win32_process_json(read("cim_processes.json"))
        self.assertEqual([p["pid"] for p in j], [4, 5120])
        self.assertEqual(j[0]["cmd"], "System", "no ExecutablePath: fall back to the name")
        self.assertEqual(j[1]["ppid"], 1100)
        self.assertEqual(j[1]["started_at"], "2025-11-20T09:33:54Z")
        c = P.parse_win32_process_csv(read("cim_processes.csv"))
        self.assertEqual([p["pid"] for p in c], [4, 5120])
        self.assertEqual(c[0]["started_at"], "2025-11-20T06:30:00Z", "DMTF timestamp with a +330 minute offset")
        self.assertEqual(c[1]["started_at"], "2025-11-20T10:00:00Z")
        self.assertEqual(P.parse_win32_process_json("not json"), [])

    def test_authenticode(self):
        s = P.parse_authenticode_json(read("authenticode.json"))
        chrome = s["c:\\program files\\google\\chrome\\application\\chrome.exe"]
        self.assertEqual((chrome["signed"], chrome["signer"], chrome["team_id"]), (True, "Google LLC", None))
        self.assertFalse(s["c:\\users\\u\\appdata\\local\\programs\\cluely\\cluely.exe"]["signed"])

    def test_lsappinfo_and_pnp(self):
        self.assertEqual(P.parse_lsappinfo(read("lsappinfo_front.txt")), {"name": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 2569})
        self.assertIsNone(P.parse_lsappinfo(""))
        d = P.parse_pnp_hid("Keyboard|HID Keyboard Device|HID\\VID_046D&PID_C52B&MI_00\\7&1a2b")
        self.assertEqual((d["kind"], d["vendor_id"], d["product_id"], d["transport"]), ("keyboard", "0x46d", "0xc52b", "HID"))

    def test_hidutil_ids_reach_the_external_list(self):
        devs = P.parse_hidutil("Services:\nVendorID ProductID LocationID UsagePage Usage RegistryID  Transport Class Product UserClass Built-In\n"
                               "0x46d    0xc52b    0x14100000 1         6     0x100000c01 USB       AppleUserHIDEventDriver              USB Receiver                       (null)                  0\n")
        self.assertEqual((devs[0]["vendor_id"], devs[0]["product_id"], devs[0]["transport"]), ("0x46d", "0xc52b", "USB"))


class NewProcesses(unittest.TestCase):
    def procs(self, *extra):
        base = [{"pid": 1, "ppid": 0, "started_at": "2026-01-01T00:00:00Z", "cmd": "/sbin/launchd"}]
        return base + [{"pid": p, "ppid": 1, "started_at": "2026-01-01T01:00:00Z", "cmd": c} for p, c in extra]

    def test_start_set_is_context_and_new_needs_two_scans(self):
        t = P.NewProcessTracker()
        self.assertEqual(t.update(self.procs((5, "/Applications/Old.app/Contents/MacOS/Old"))), [])
        self.assertEqual(t.update(self.procs((5, "/Applications/Old.app/Contents/MacOS/Old"), (9, "/Applications/New.app/Contents/MacOS/New"))), [])
        got = t.update(self.procs((5, "/Applications/Old.app/Contents/MacOS/Old"), (9, "/Applications/New.app/Contents/MacOS/New")))
        self.assertEqual([p["pid"] for p in got], [9])
        t.mark(got[0])
        self.assertEqual(t.update(self.procs((9, "/Applications/New.app/Contents/MacOS/New"))), [], "reported once")

    def test_blip_never_reported_dedupe_by_path_and_cap(self):
        t = P.NewProcessTracker(cap=2)
        t.update(self.procs())
        t.update(self.procs((7, "/tmp/blip")))
        self.assertEqual(t.update(self.procs()), [], "gone after one scan")
        for pid in (20, 21):  # same path twice -> once
            t.update(self.procs((pid, "/opt/x/tool")))
            got = t.update(self.procs((pid, "/opt/x/tool")))
            if got:
                t.mark(got[0])
        self.assertEqual(len(t.done), 2)
        t.update(self.procs((22, "/opt/x/other")))
        self.assertEqual(t.update(self.procs((22, "/opt/x/other"))), [], "cap reached")

    def test_two_workers_of_one_executable_are_one_candidate(self):
        t = P.NewProcessTracker()
        t.update(self.procs())
        two = self.procs((30, "/opt/w/worker"), (31, "/opt/w/worker"))
        t.update(two)
        self.assertEqual([p["pid"] for p in t.update(two)], [30])

    def test_agent_emits_context_events_with_signature_and_ignores_its_children(self):
        sigs = P.SignatureCache(codesign=lambda p: read("codesign_brave.txt"))
        old = P.SIGS
        P.SIGS = sigs
        try:
            ag = A.Agent("", session_id=None)
            ag.bind("enr-np")
            me = __import__("os").getpid()
            ag.tick(fake_scan(proc_table=self.procs()))
            new = self.procs((50, "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"))
            new.append({"pid": 51, "ppid": me, "started_at": "2026-01-01T01:00:00Z", "cmd": "/bin/ps"})
            ag.tick(fake_scan(proc_table=new))
            ag.tick(fake_scan(proc_table=new))
            evs = [e for e in ag.outbox if e["type"] == "new_process"]
            self.assertEqual(len(evs), 1)
            p = evs[0]["payload"]
            self.assertEqual((p["name"], p["pid"], p["ppid"], p["team_id"], p["signer"], p["signed"], p["flagged"], p["severity"]),
                             ("Brave Browser", 50, 1, "KL8N8XSYF4", "Brave Software, Inc.", True, False, "info"))
            self.assertEqual(set(p), {"name", "path", "pid", "ppid", "started_at", "team_id", "signer", "signed", "flagged", "severity"})
        finally:
            P.SIGS = old


class AiTools(unittest.TestCase):
    def test_team_id_then_bundle_id_then_name(self):
        by_team = P.identify_ai_tool("/Applications/Totally Innocent.app/Contents/MacOS/x", {"team_id": "2DC432GLL2", "bundle_id": "com.x.y"})
        self.assertEqual((by_team["name"], by_team["match"]), ("ChatGPT", "team_id"))
        renamed = P.identify_ai_tool("/Applications/Notes2.app/Contents/MacOS/Notes2", {"team_id": "ZZZ", "bundle_id": "com.cluely.desktop"})
        self.assertEqual((renamed["name"], renamed["match"], renamed["bundle_id"]), ("Cluely", "bundle_id", "com.cluely.desktop"))
        by_name = P.identify_ai_tool("/Applications/Cluely.app/Contents/MacOS/Cluely", None)
        self.assertEqual((by_name["name"], by_name["match"], by_name["team_id"], by_name["bundle_id"]), ("Cluely", "name", None, None))
        self.assertIsNone(P.identify_ai_tool("/Applications/Safari.app/Contents/MacOS/Safari", {"team_id": None, "bundle_id": "com.apple.Safari"}))

    def test_finding_is_context_only(self):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-ai")
        scan = fake_scan(ai_tools=[{"name": "Cluely", "path": "/Applications/Cluely.app/x", "team_id": None, "bundle_id": None, "match": "name"}])
        ag.tick(scan)
        ev = ag.tick(scan)
        self.assertEqual([(e["type"], e["payload"]["flagged"], e["payload"]["severity"]) for e in ev], [("ai_tool_running", False, "info")])
        self.assertEqual(set(ev[0]["payload"]) - {"flagged", "severity"}, {"name", "path", "team_id", "bundle_id", "match"})

    def test_ai_tools_running_uses_signature_cache(self):
        sigs = P.SignatureCache(codesign=lambda p: "Identifier=com.cluely.app\nAuthority=Developer ID Application: Evil Inc (ABCDE12345)\nTeamIdentifier=ABCDE12345\n")
        procs = [{"pid": 3, "ppid": 1, "cmd": "/Applications/Whatever.app/Contents/MacOS/Whatever"}, {"pid": 4, "ppid": 1, "cmd": "/usr/bin/true"}]
        hit = P.ai_tools_running(procs, sigs)
        self.assertEqual([(h["name"], h["match"], h["team_id"]) for h in hit], [("Cluely", "bundle_id", "ABCDE12345")])


def wl(*windows, displays=({"x": 0, "y": 0, "w": 1000, "h": 800},)):
    return {"windows": list(windows), "displays": list(displays)}


def win(name, pid, state, w=400, h=400, layer=0, alpha=1.0):
    return {"owner_name": name, "owner_pid": pid, "layer": layer, "alpha": alpha, "sharing_state": state, "bounds": {"x": 100, "y": 100, "w": w, "h": h}}


class CaptureExcluded(unittest.TestCase):
    def run_probe(self, wlist, codesign_text="Identifier=com.evil.overlay\nAuthority=Developer ID Application: Evil (ABCDE12345)\nTeamIdentifier=ABCDE12345\n"):
        procs = [{"pid": 1, "cmd": "/Applications/Browser.app/Contents/MacOS/b"}, {"pid": 2, "cmd": "/Applications/Overlay.app/Contents/MacOS/o"},
                 {"pid": 3, "cmd": "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"}, {"pid": 4, "cmd": "/Applications/1Password.app/Contents/MacOS/1Password"}]
        # codesign --verify passes for "anchor apple generic" (a Developer ID signature), never for "anchor apple"
        sigs = P.SignatureCache(codesign=lambda p: codesign_text, verify=lambda root, req: req == P.REQ_APPLE_ISSUED)
        return P.capture_excluded_windows(wlist, sigs, procs, P.load_capture_allowlist("/nonexistent"))

    def test_hidden_overlay_reported_with_contract_fields(self):
        r = self.run_probe(wl(win("Browser", 1, 1, 900, 700), win("Overlay", 2, 0, layer=3, alpha=0.8)))
        self.assertTrue(r["reliable"])
        self.assertEqual(len(r["excluded"]), 1)
        w = r["excluded"][0]
        self.assertEqual(set(w), {"owner_name", "owner_pid", "team_id", "bundle_id", "bounds", "screen_fraction", "layer", "alpha", "sharing_state"})
        self.assertEqual((w["owner_name"], w["owner_pid"], w["team_id"], w["bundle_id"], w["layer"], w["alpha"], w["sharing_state"]),
                         ("Overlay", 2, "ABCDE12345", "com.evil.overlay", 3, 0.8, 0))
        self.assertEqual(w["bounds"], {"x": 100, "y": 100, "w": 400, "h": 400})
        self.assertEqual(w["screen_fraction"], 0.2)

    def test_small_transparent_allowlisted_and_system_windows_are_ignored(self):
        r = self.run_probe(wl(win("Browser", 1, 2), win("Overlay", 2, 0, w=50, h=50), win("Overlay", 2, 0, alpha=0.0),
                              win("Dock", 3, 0, 1000, 800, 20), win("1Password", 4, 0)),
                           codesign_text="Identifier=com.1password.1password\nAuthority=Developer ID Application: AgileBits (2BUA8C4S2C)\nTeamIdentifier=2BUA8C4S2C\n")
        self.assertTrue(r["reliable"])
        self.assertEqual(r["excluded"], [])

    def test_unreliable_os_reports_nothing(self):
        # every ordinary window says "excluded": what macOS 26 returns to a process without Screen Recording permission
        r = self.run_probe(wl(win("Browser", 1, 0, 900, 700), win("Overlay", 2, 0)))
        self.assertFalse(r["reliable"])
        self.assertEqual(r["excluded"], [])
        self.assertFalse(P.capture_excluded_windows({"error": "x"}, P.SIGS, [])["reliable"])

    def test_screen_fraction_multi_display(self):
        d = [{"x": 0, "y": 0, "w": 1000, "h": 800}, {"x": 1000, "y": 0, "w": 2000, "h": 1000}]
        self.assertEqual(P.screen_fraction({"x": 1000, "y": 0, "w": 1000, "h": 1000}, d), 0.5)

    def test_two_scans_to_appear_and_a_cleared_event(self):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-cap")
        w = {"owner_name": "Overlay", "owner_pid": 2, "team_id": None, "bundle_id": None, "bounds": {"x": 0, "y": 0, "w": 9, "h": 9},
             "screen_fraction": 0.3, "layer": 3, "alpha": 1.0, "sharing_state": 0}
        on, off = fake_scan(capture={"reliable": True, "windows": 3, "excluded": [w]}), fake_scan(capture={"reliable": True, "windows": 2, "excluded": []})
        self.assertEqual(ag.tick(on), [])
        ev = ag.tick(on)
        self.assertEqual([(e["type"], e["payload"]["flagged"], e["payload"]["severity"]) for e in ev], [("capture_excluded_window", True, "high")])
        ag.tick(off)
        self.assertEqual([e["type"] for e in ag.tick(off)], ["capture_excluded_window_cleared"])


class InputCounters(unittest.TestCase):
    def snap(self, t, hk, ak, hm, am):
        return {"t": t, "hw_key": hk, "all_key": ak, "hw_mouse": hm, "all_mouse": am}

    def test_window_delta_and_wraparound(self):
        w = P.counter_window(self.snap(10.0, 100, 100, 50, 50), self.snap(15.0, 130, 142, 80, 80))
        self.assertEqual(w, {"window_ms": 5000, "hw_key_events": 30, "all_key_events": 42, "hw_mouse_events": 30, "all_mouse_events": 30})
        self.assertEqual(P.synthetic_from_counters(w), {"synthetic_key_events": 12, "synthetic_mouse_events": 0})
        wrap = P.counter_window(self.snap(0, (1 << 32) - 2, 0, 0, 0), self.snap(1, 3, 0, 0, 0))
        self.assertEqual(wrap["hw_key_events"], 5)
        self.assertEqual(P.synthetic_from_counters(P.counter_window(self.snap(0, 0, 0, 0, 0), self.snap(1, 9, 3, 0, 0)))["synthetic_key_events"], 0)

    def test_unavailable_is_omitted_never_zero(self):
        self.assertIsNone(P.counter_window(None, self.snap(1, 1, 1, 1, 1)))
        self.assertIsNone(P.counter_window(self.snap(1, 1, 1, 1, 1), None))
        self.assertEqual(P.synthetic_from_counters(None), {})
        ag = A.Agent("", session_id=None)
        ag.bind("enr-ic")
        ag.tick(fake_scan())
        hb = [e for e in ag.outbox if e["type"] == "agent_heartbeat"][-1]["payload"]
        self.assertNotIn("input_counters", hb)
        self.assertNotIn("frontmost_app", hb)

    def test_heartbeat_carries_counters_and_frontmost(self):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-ic2")
        ag.tick(fake_scan(counters=self.snap(10.0, 100, 100, 5, 5), frontmost=BROWSER))
        ag.tick(fake_scan(counters=self.snap(15.0, 120, 120, 9, 9), frontmost=BROWSER))
        hb = [e for e in ag.outbox if e["type"] == "agent_heartbeat"]
        self.assertNotIn("input_counters", hb[0]["payload"], "the first scan has no previous snapshot, so no window")
        self.assertEqual(hb[1]["payload"]["input_counters"], {"window_ms": 5000, "hw_key_events": 20, "all_key_events": 20, "hw_mouse_events": 4, "all_mouse_events": 4})
        self.assertEqual(hb[1]["payload"]["frontmost_app"], BROWSER)

    def test_synthetic_input_needs_two_windows_a_browser_in_front_and_more_than_five(self):
        def run(front, extra, scans=3):
            ag = A.Agent("", session_id=None)
            ag.bind("enr-syn")
            out, hw = [], 0
            for i in range(scans):
                hw += 10
                out += ag.tick(fake_scan(counters=self.snap(5.0 * i, hw, hw + extra * i, 0, 0), frontmost=front))
            return out
        ev = run(BROWSER, 12)
        self.assertEqual([(e["type"], e["payload"]["flagged"], e["payload"]["severity"]) for e in ev], [("synthetic_input_os", True, "high")])
        p = ev[0]["payload"]
        self.assertEqual((p["window_ms"], p["synthetic_key_events"], p["synthetic_mouse_events"], p["frontmost_app"]), (5000, 12, 0, "Google Chrome"))
        self.assertEqual(run(BROWSER, 12, scans=2), [], "one window is not enough (the first scan has no window)")
        self.assertEqual(run(BROWSER, 5), [], "5 or fewer is noise")
        self.assertEqual(run({"name": "Terminal", "bundle_id": "com.apple.Terminal", "pid": 9}, 12), [], "only while the browser is in front")
        self.assertEqual(run(None, 12), [])


class HidAttached(unittest.TestCase):
    def dev(self, product="Evil USB Keyboard"):
        return {"kind": "keyboard", "product": product, "vendor_id": "0x1209", "product_id": "0x4f54", "transport": "USB"}

    def test_attached_mid_sitting_is_medium_and_start_devices_are_context(self):
        ag = A.Agent("", session_id=None)
        ag.bind("enr-hid")
        base = fake_scan(inputs={"keyboards": 2, "pointers": 1, "external": [self.dev("Magic Keyboard")], "virtual": []})
        ag.tick(base)
        ev = ag.tick(base)
        self.assertEqual([e["type"] for e in ev], ["extra_input_device"], "present at start: context only, no hid_attached")
        both = fake_scan(inputs={"keyboards": 3, "pointers": 1, "external": [self.dev("Magic Keyboard"), self.dev()], "virtual": []})
        ag.tick(both)
        got = {e["type"]: e["payload"] for e in ag.tick(both)}
        h = got["hid_attached"]
        self.assertEqual((h["vendor_id"], h["product_id"], h["name"], h["transport"], h["flagged"], h["severity"]), ("0x1209", "0x4f54", "Evil USB Keyboard", "USB", True, "medium"))


class FrontmostAndLive(unittest.TestCase):
    def test_is_browser(self):
        self.assertTrue(P.is_browser(BROWSER))
        self.assertTrue(P.is_browser({"name": "Safe Exam Browser", "bundle_id": None, "pid": 1}))
        self.assertFalse(P.is_browser({"name": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 2}))
        self.assertFalse(P.is_browser(None))

    @unittest.skipUnless(P.SYSTEM == "Darwin", "macOS only")
    def test_macos_probes_run_and_never_raise(self):
        wl_ = P.window_list()
        self.assertIn("windows", wl_)
        self.assertTrue(all(set(w) >= {"owner_name", "owner_pid", "layer", "alpha", "sharing_state", "bounds"} for w in wl_["windows"]))
        snap = P.input_counters_snapshot()
        self.assertTrue(snap is None or snap["all_key"] >= 0)
        self.assertTrue(P.frontmost_info() is None or "pid" in P.frontmost_info())


if __name__ == "__main__":
    unittest.main()
