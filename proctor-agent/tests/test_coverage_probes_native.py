"""probes.py: the CoreGraphics (ctypes) layer, the window list, capture-excluded detection and input counters, all against fakes.
No CoreGraphics / CoreFoundation call is made."""
import ctypes
import ctypes.util
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import probes as P  # noqa: E402


def os_(name):
    return mock.patch.object(P, "SYSTEM", name)


class QuartzBindings(unittest.TestCase):
    def build(self):
        with mock.patch.object(ctypes, "CDLL", return_value=mock.MagicMock()), mock.patch.object(ctypes.util, "find_library", return_value="x"):
            return P._Quartz()

    def test_constructor_declares_signatures_and_keys(self):
        q = self.build()
        self.assertIn("kCGWindowBounds", q.keys)
        self.assertEqual(len(q.keys), 10)

    def test_num_and_string_readers(self):
        q = self.build()
        q.cf = mock.MagicMock()
        q.cf.CFDictionaryGetValue.return_value = None
        self.assertIsNone(q.num({}, "X"))
        self.assertIsNone(q.string({}, "kCGWindowOwnerName"))
        q.cf.CFDictionaryGetValue.return_value = 1234
        q.cf.CFNumberGetValue.side_effect = lambda v, kind, ref: setattr(ref._obj, "value", 7.5 if kind == 6 else 3)
        self.assertEqual(q.num({}, "X", real=True), 7.5)
        self.assertEqual(q.num({}, "X"), 3)
        q.cf.CFStringGetCString.side_effect = lambda v, buf, n, enc: setattr(buf, "value", "Héllo".encode()) or True
        self.assertEqual(q.string({}, "kCGWindowOwnerName"), "Héllo")
        q.cf.CFStringGetCString.side_effect = None
        q.cf.CFStringGetCString.return_value = False
        self.assertIsNone(q.string({}, "kCGWindowOwnerName"))

    def test_q_is_created_once(self):
        old = P._quartz
        try:
            P._quartz = None
            with mock.patch.object(P, "_Quartz", return_value="Q") as ctor:
                self.assertEqual((P._q(), P._q()), ("Q", "Q"))
                ctor.assert_called_once()
        finally:
            P._quartz = old


class FakeQ:
    """Stands in for _Quartz: windows are dicts {name,pid,layer,alpha,share,bounds|None}."""

    def __init__(self, windows, displays=((0, 0, 1000, 800),), arr=True, list_rc=0):
        self.windows, self.display_specs, self.arr, self.list_rc = windows, displays, arr, list_rc
        self.c = ctypes
        self.keys = {k: k for k in ("kCGWindowBounds", "X", "Y", "Width", "Height")}
        self.released = 0
        outer = self

        class CF:
            def CFArrayGetCount(self, a):
                return len(outer.windows)

            def CFArrayGetValueAtIndex(self, a, i):
                return outer.windows[i]

            def CFDictionaryGetValue(self, d, k):
                return d.get("bounds") if k == "kCGWindowBounds" else None

            def CFRelease(self, a):
                outer.released += 1

        class CG:
            def CGWindowListCopyWindowInfo(self, opts, rel):
                assert opts == 1 | 16
                return "ARR" if outer.arr else None

            def CGGetActiveDisplayList(self, n, ids, cnt):
                if outer.list_rc == 0:
                    for i, d in enumerate(outer.display_specs):
                        ids[i] = i + 1
                    cnt._obj.value = len(outer.display_specs)
                return outer.list_rc

            def CGDisplayBounds(self, did):
                x, y, w, h = outer.display_specs[did - 1]
                return mock.Mock(x=x, y=y, w=w, h=h)

        self.cf, self.cg = CF(), CG()

    def string(self, d, k):
        return d.get("name")


class WindowList(unittest.TestCase):
    def win(self, name="App", pid=5, layer=0, alpha=1.0, share=1, b=(0, 0, 500, 400)):
        bounds = {"X": b[0], "Y": b[1], "Width": b[2], "Height": b[3]}
        return {"name": name, "pid": pid, "layer": layer, "alpha": alpha, "share": share, "bounds": bounds}

    def run_with(self, q, system="Darwin"):
        # q.num(b, k) is called with the *bounds* mapping for X/Y/Width/Height and with the window for the rest
        def num(d, k, real=False):
            if k in ("X", "Y", "Width", "Height"):
                return d[k]
            return {"kCGWindowOwnerPID": d["pid"], "kCGWindowLayer": d["layer"], "kCGWindowAlpha": d["alpha"], "kCGWindowSharingState": d["share"]}[k]
        q.num = num
        with os_(system), mock.patch.object(P, "_q", return_value=q):
            return P.window_list()

    def test_not_macos(self):
        with os_("Windows"):
            self.assertEqual(P.window_list(), {"error": "unsupported platform"})

    def test_reads_windows_displays_and_releases_the_array(self):
        q = FakeQ([self.win(), {"name": "nobounds", "pid": 1, "layer": 0, "alpha": 1, "share": 1}, self.win("Overlay", 9, 25, 0.5, 0, (10, 20, 30, 40))],
                  displays=((0, 0, 1000, 800), (1000, 0, 500, 500)))
        r = self.run_with(q)
        self.assertEqual([w["owner_name"] for w in r["windows"]], ["App", "Overlay"])
        self.assertEqual(r["windows"][1]["bounds"], {"x": 10, "y": 20, "w": 30, "h": 40})
        self.assertEqual(r["displays"], [{"x": 0, "y": 0, "w": 1000, "h": 800}, {"x": 1000, "y": 0, "w": 500, "h": 500}])
        self.assertEqual(q.released, 1)

    def test_nothing_returned_and_display_list_failure_and_exception(self):
        self.assertEqual(self.run_with(FakeQ([], arr=False))["error"], "CGWindowListCopyWindowInfo returned nothing")
        r = self.run_with(FakeQ([self.win()], list_rc=1))
        self.assertEqual((len(r["windows"]), r["displays"]), (1, []))
        with os_("Darwin"), mock.patch.object(P, "_q", side_effect=OSError("CoreGraphics missing")):
            self.assertEqual(P.window_list(), {"error": "CoreGraphics missing"})

    def test_release_even_when_a_read_fails(self):
        q = FakeQ([self.win()])
        q.cf.CFArrayGetValueAtIndex = mock.Mock(side_effect=RuntimeError("bad"))
        r = self.run_with(q)
        self.assertEqual(r, {"error": "bad"})
        self.assertEqual(q.released, 1)


class Counters(unittest.TestCase):
    def test_snapshot(self):
        q = mock.MagicMock()
        q.cg.CGEventSourceCounterForEventType.side_effect = lambda state, ev: state * 100 + ev
        with os_("Darwin"), mock.patch.object(P, "_q", return_value=q), mock.patch.object(P.time, "monotonic", return_value=5.0):
            s = P.input_counters_snapshot()
        self.assertEqual((s["t"], s["hw_key"], s["all_key"]), (5.0, 110, 10))
        self.assertEqual(s["hw_mouse"], sum(100 + e for e in P.MOUSE_EVENTS))

    def test_unavailable_is_none_never_zero(self):
        with os_("Linux"):
            self.assertIsNone(P.input_counters_snapshot())
        with os_("Darwin"), mock.patch.object(P, "_q", side_effect=OSError("x")):
            self.assertIsNone(P.input_counters_snapshot())

    def test_window_and_wraparound(self):
        a = {"t": 1.0, "hw_key": 4294967290, "all_key": 4294967290, "hw_mouse": 0, "all_mouse": 0}
        b = {"t": 6.5, "hw_key": 4, "all_key": 20, "hw_mouse": 3, "all_mouse": 3}
        w = P.counter_window(a, b)
        self.assertEqual((w["window_ms"], w["hw_key_events"], w["all_key_events"], w["hw_mouse_events"]), (5500, 10, 26, 3))
        self.assertIsNone(P.counter_window(None, b))
        self.assertIsNone(P.counter_window(a, None))

    def test_synthetic(self):
        self.assertEqual(P.synthetic_from_counters(None), {})
        self.assertEqual(P.synthetic_from_counters({"all_key_events": 9, "hw_key_events": 4, "all_mouse_events": 1, "hw_mouse_events": 5}),
                         {"synthetic_key_events": 5, "synthetic_mouse_events": 0})
        self.assertEqual(P.synthetic_from_counters({"all_key_events": 0, "hw_key_events": 0, "all_mouse_events": 0, "hw_mouse_events": 0})["synthetic_key_events"], 0)


class CaptureExcluded(unittest.TestCase):
    D = [{"x": 0, "y": 0, "w": 1000, "h": 800}]

    def w(self, name="Cluely", pid=7, layer=25, alpha=1.0, share=0, b=None):
        return {"owner_name": name, "owner_pid": pid, "layer": layer, "alpha": alpha, "sharing_state": share, "bounds": b or {"x": 0, "y": 0, "w": 500, "h": 400}}

    NORMAL = {"owner_name": "Chrome", "owner_pid": 1, "layer": 0, "alpha": 1.0, "sharing_state": 1, "bounds": {"x": 0, "y": 0, "w": 900, "h": 700}}

    def sigs(self, cache=None):
        s = P.SignatureCache(codesign=lambda p: "")
        s.cache.update(cache or {})
        return s

    def test_screen_fraction(self):
        b = {"x": 0, "y": 0, "w": 500, "h": 400}
        self.assertEqual(P.screen_fraction(b, self.D), 0.25)
        self.assertEqual(P.screen_fraction({"x": 2000, "y": 0, "w": 5, "h": 5}, self.D), 0.0)
        self.assertEqual(P.screen_fraction(b, [{"x": 0, "y": 0, "w": 0, "h": 0}]), 0.0)
        self.assertEqual(P.screen_fraction(b, self.D + [{"x": 0, "y": 0, "w": 500, "h": 400}]), 1.0)

    def test_errors_and_no_displays(self):
        self.assertEqual(P.capture_excluded_windows({"error": "x"}, self.sigs(), [])["error"], "x")
        r = P.capture_excluded_windows({"windows": [self.NORMAL], "displays": []}, self.sigs(), [])
        self.assertEqual((r["reliable"], r["error"], r["windows"]), (False, "no displays", 1))
        self.assertEqual(P.capture_excluded_windows({"error": "x"}, self.sigs(), [])["windows"], 0)

    def test_unreliable_when_no_normal_window_reports_shared(self):
        wl = {"windows": [{**self.NORMAL, "sharing_state": 0}, self.w()], "displays": self.D}
        self.assertEqual(P.capture_excluded_windows(wl, self.sigs(), []), {"reliable": False, "windows": 2, "excluded": []})

    def test_reports_only_the_non_allowlisted_big_visible_excluded_window(self):
        wins = [self.NORMAL,
                self.w("Cluely", 7, b={"x": 0, "y": 0, "w": 300, "h": 300}), self.w("Cluely", 7, b={"x": 0, "y": 0, "w": 500, "h": 400}),  # one entry: its largest
                self.w("Cluely", 7, b={"x": 0, "y": 0, "w": 450, "h": 350}),
                self.w("Tiny", 8, b={"x": 0, "y": 0, "w": 10, "h": 10}),
                self.w("Ghost", 9, alpha=0.0), self.w("NoAlpha", 10, alpha=None),
                self.w("Shared", 11, share=2),
                self.w("1Password", 12), self.w("Bitwarden", 13), self.w("Sys", 14), self.w("Prefixed", 15), self.w("Unsigned", 16),
                self.w("Unlisted", 17)]
        procs = [{"pid": 7, "cmd": "/Applications/Cluely.app/Contents/MacOS/Cluely"}, {"pid": 12, "cmd": "/Applications/1Password.app/x"},
                 {"pid": 13, "cmd": "/Applications/Bitwarden.app/x"}, {"pid": 14, "cmd": "/System/Library/CoreServices/Dock.app/x"},
                 {"pid": 15, "cmd": "/Applications/Foo.app/x"}, {"pid": 16, "cmd": "/Applications/Unsigned.app/x"}]
        verified = {"verified": True, "apple_platform": False}
        sigs = self.sigs({"/Applications/Cluely.app": {"team_id": "ABCDE12345", "bundle_id": "com.cluely", "signed": True, **verified},
                          "/Applications/1Password.app": {"team_id": "2BUA8C4S2C", "bundle_id": "x", "signed": True, **verified},
                          "/Applications/Bitwarden.app": {"team_id": "ZZZZZ99999", "identifier": "com.bitwarden.desktop", "bundle_id": "com.bitwarden.desktop",
                                                          "signed": True, **verified},
                          # claims an Apple bundle id in its Info.plist, but the signature is not Apple's: no longer exempt
                          "/Applications/Foo.app": {"team_id": None, "bundle_id": "com.apple.Foo", "signed": True, "signer": "Apple"},
                          "/Applications/Unsigned.app": {"team_id": None, "bundle_id": None, "signed": False}})
        sigs.verify = lambda root, req: False  # Foo's "Apple" signature does not verify against the Apple anchor
        with os_("Darwin"):
            r = P.capture_excluded_windows({"windows": wins, "displays": self.D}, sigs, procs, allowlist=P.load_capture_allowlist(None))
        self.assertTrue(r["reliable"])
        self.assertEqual([(e["owner_name"], e["screen_fraction"]) for e in r["excluded"]],
                         [("Cluely", 0.25), ("Prefixed", 0.25), ("Unsigned", 0.25), ("Unlisted", 0.25)])
        self.assertEqual(r["excluded"][0]["team_id"], "ABCDE12345")
        self.assertIsNone(r["excluded"][3]["team_id"], "an owner with no process entry is still reported, unidentified")

    def test_trust_verifies_once_per_bundle_and_rechecks_after_a_change(self):
        calls, mt = [], {"v": 1}
        s = P.SignatureCache(codesign=lambda p: "Identifier=com.apple.x\nAuthority=Software Signing\nTeamIdentifier=not set\n",
                             verify=lambda root, req: calls.append((root, req)) or req == P.REQ_APPLE, mtime=lambda p: mt["v"])
        with os_("Darwin"), mock.patch.object(P, "bundle_id_of", return_value=None):
            s.resolve(["/Applications/X.app/Contents/MacOS/x"])
            t = s.trust("/Applications/X.app/Contents/MacOS/x")
            self.assertEqual((t["verified"], t["apple_platform"], t["identifier"]), (True, True, "com.apple.x"))
            s.trust("/Applications/X.app/Contents/MacOS/x")
            self.assertEqual(calls, [("/Applications/X.app", P.REQ_APPLE)], "cached")
            mt["v"] = 2  # the bundle was replaced
            self.assertIsNone(s.get("/Applications/X.app/Contents/MacOS/x"), "a changed file is looked up again")
            self.assertFalse(s.trust("/Applications/X.app/Contents/MacOS/x")["verified"], "unresolved = untrusted")

    def test_a_self_signed_software_signing_certificate_is_not_apple(self):
        s = P.SignatureCache(codesign=lambda p: "Identifier=com.apple.fake\nAuthority=Software Signing\nTeamIdentifier=not set\n",
                             verify=lambda root, req: False, mtime=lambda p: 1)
        with os_("Darwin"), mock.patch.object(P, "bundle_id_of", return_value="com.apple.fake"):
            s.resolve(["/Applications/F.app/Contents/MacOS/f"])
            t = s.trust("/Applications/F.app/Contents/MacOS/f")
        self.assertEqual((t["verified"], t["apple_platform"], t["identifier"]), (False, False, None))
        self.assertFalse(P.allowlisted(t, P.load_capture_allowlist(None)))

    def test_default_allowlist_is_loaded_when_none_given(self):
        wl = {"windows": [self.NORMAL, self.w()], "displays": self.D}
        with os_("Darwin"), mock.patch.object(P, "load_capture_allowlist", return_value=P.load_capture_allowlist(None)) as m:
            r = P.capture_excluded_windows(wl, self.sigs(), [])
        m.assert_called_once()
        self.assertEqual(len(r["excluded"]), 1)


if __name__ == "__main__":
    unittest.main()
