"""Tabs of the test browser (macOS). osascript is always faked: no real browser is read or changed."""
import unittest
from unittest import mock

import browser_tabs as bt
import focus_guard
import probes
from test_embedded import ServerTest as EmbeddedServer

ORIGIN = "https://app.skillbrew.ai"
MARKER = "sb-12345678"
SEP = "\x1f"


def rows(*lines):
    return "\n".join(SEP.join(line) for line in lines)


class ListTest(unittest.TestCase):
    def listed(self, out, err=None, app="Google Chrome", system="Darwin"):
        with mock.patch.object(probes, "SYSTEM", system), mock.patch.object(probes, "run", return_value=(out, err)) as run:
            return bt.list_tabs(app, MARKER), run

    def test_windows_tabs_and_the_test_tab(self):
        r, run = self.listed(rows(("W", "10", "normal", "101"), ("T", "101", "1", f"{ORIGIN}/assessment/1"), ("T", "102", "0", "https://chatgpt.com/"),
                                  ("W", "20", "incognito", "201"), ("T", "201", "0", "chrome://newtab/")))
        self.assertEqual(r, {"ok": True, "windows": [
            {"id": 10, "incognito": False, "active": 101, "tabs": [{"id": 101, "test": True, "url": f"{ORIGIN}/assessment/1"}, {"id": 102, "test": False, "url": "https://chatgpt.com/"}]},
            {"id": 20, "incognito": True, "active": 201, "tabs": [{"id": 201, "test": False, "url": "chrome://newtab/"}]}]})
        self.assertEqual(run.call_args[0][0][3:], [MARKER])  # data goes in as arguments, never into the script

    def test_errors_are_told_apart_and_never_look_like_closed_tabs(self):
        self.assertEqual(self.listed("", "execution error: Not authorised (-1743)")[0], {"ok": False, "error": "not_authorized"})
        self.assertEqual(self.listed("none")[0], {"ok": False, "error": "not_running"})
        for broken in ("", "garbage", rows(("W", "x", "normal", "1")), rows(("T", "1", "0", "u")), rows(("W", "1", "normal", "2"), ("T", "x", "0", "u"))):
            self.assertEqual(self.listed(broken)[0], {"ok": False, "error": "bad output"}, broken)

    def test_a_list_read_while_the_tabs_changed_is_not_used(self):
        self.assertEqual(self.listed("changed")[0], {"ok": False, "error": "changed"})
        self.assertEqual(self.listed("", "execution error: Chromium got an error: Can\u2019t get item 2 of every window. Invalid index. (-1719)")[0],
                         {"ok": False, "error": "changed"})

    def test_windows_are_read_by_id_never_by_their_changing_position(self):
        for script in (bt.LIST_SCRIPT, bt.ACT_SCRIPT):
            self.assertNotIn("in windows", script)
            self.assertNotIn("in tabs of", script)
            self.assertIn("id of every window", script)

    def test_other_systems_and_browsers_run_nothing(self):
        for kw in ({"system": "Windows"}, {"system": "Linux"}, {"app": "Safari"}, {"app": 'X" to quit'}):
            r, run = self.listed("", **kw)
            self.assertEqual(r, {"ok": False, "error": "unsupported"})
            run.assert_not_called()


class ActTest(unittest.TestCase):
    def act(self, body, out="done", app="Google Chrome"):
        with mock.patch.object(probes, "SYSTEM", "Darwin"), mock.patch.object(probes, "run", return_value=(out, None)) as run:
            return bt.act(app, ORIGIN, body), run

    def test_every_action_names_the_test_tab(self):
        for action, target in (("close_tab", 102), ("close_window", 20), ("activate", 0)):
            r, run = self.act({"action": action, "keep": 101, "target": target})
            self.assertEqual(r, {"ok": True})
            self.assertEqual(run.call_args[0][0][3:], [action, "101", str(target), ""])

    def test_bad_requests_run_nothing(self):
        for body in ({}, {"action": "quit", "keep": 1}, {"action": "close_tab", "target": 5}, {"action": "close_tab", "keep": 101, "target": 101},
                     {"action": "close_tab", "keep": "101", "target": 5}, {"action": "close_tab", "keep": True, "target": 5},
                     {"action": "close_window", "keep": 101}, {"action": "close_window", "keep": 101, "target": -1}):
            r, run = self.act(body)
            self.assertEqual(r["ok"], False, body)
            run.assert_not_called()

    def test_the_test_tab_is_sent_back_only_to_its_own_site(self):
        self.assertTrue(self.act({"action": "goto", "keep": 101, "url": f"{ORIGIN}/assessment/1"})[0]["ok"])
        for url in (None, 5, "https://evil.example/", f"{ORIGIN}.evil.example/", f"{ORIGIN}@evil.example/", "javascript:alert(1)", f"{ORIGIN}/a\nb"):
            r, run = self.act({"action": "goto", "keep": 101, "url": url})
            self.assertEqual(r["ok"], False, url)
            run.assert_not_called()

    def test_refused_when_the_test_tab_is_not_there(self):
        for answer in ("nokeep", "keep", "none", ""):
            self.assertEqual(self.act({"action": "close_tab", "keep": 101, "target": 5}, out=answer)[0]["ok"], False)

    def test_the_script_looks_for_the_test_tab_before_it_closes_anything(self):
        s = bt.ACT_SCRIPT
        self.assertLess(s.index('return "nokeep"'), s.index("close "))
        self.assertIn('if targetId is (keepWindow as text) then return "keep"', s)


class RouteTest(EmbeddedServer):
    """The route of the app's private server."""

    def setUp(self):
        super().setUp()
        self.agent.test_browser = None
        self.agent.guard.browser = None

    def test_list_and_actions_use_the_browser_that_was_checked(self):
        with mock.patch.object(bt, "list_tabs", return_value={"ok": True, "windows": []}) as listed, mock.patch.object(bt, "act", return_value={"ok": True}) as act:
            self.agent.test_browser = "Chromium"
            self.agent.guard.path_of = lambda name: f"/Applications/{name}.app"  # no look at this computer's browsers
            body = {"origin": ORIGIN, "marker": MARKER}
            self.assertEqual(self.call("POST", "/tabs", {**body, "action": "list"})[0], 200)
            listed.assert_called_once_with("Chromium", MARKER, "/Applications/Chromium.app")
            self.call("POST", "/tabs", {**body, "action": "close_tab", "keep": 1, "target": 2})
            self.assertEqual(act.call_args[0][:2], ("Chromium", ORIGIN))

    def test_tabs_are_reached_by_position_and_checked_first(self):
        # "tab id x of window id y" compiles, but in Chromium it closed no tab and loaded no address (seen live).
        for script in (bt.LIST_SCRIPT, bt.ACT_SCRIPT):
            self.assertNotRegex(script, r"\btab id\b")
        for command, wanted in (("close tab i of window id wid", "targetId"), ("set URL of tab keepIndex of window id keepWindow", "keepTab")):
            place = command[command.index("tab "):]
            before = bt.ACT_SCRIPT[:bt.ACT_SCRIPT.index(command)].rstrip().splitlines()[-1].strip()
            self.assertEqual(before, f'if ((id of {place}) as text) is not {wanted} then return "changed"')

    def test_an_action_is_tried_again_when_the_tabs_moved(self):
        for replies, ok, calls in (([("changed", None), ("done", None)], True, 2), ([("", "error -1719"), ("done", None)], True, 2),
                                   ([("changed", None)] * 9, False, 3), ([("nokeep", None)] * 9, False, 1)):
            run = mock.Mock(side_effect=replies)
            with mock.patch.object(bt.probes, "SYSTEM", "Darwin"), mock.patch.object(bt.probes, "run", run):
                r = bt.act("Chromium", ORIGIN, {"action": "close_tab", "keep": 1, "target": 2}, path="/Applications/Chromium.app")
            self.assertEqual((r["ok"], run.call_count), (ok, calls))

    def test_needs_the_secret_the_site_and_a_marker(self):
        with mock.patch.object(bt, "list_tabs") as listed, mock.patch.object(bt, "act") as act:
            good = {"action": "list", "origin": ORIGIN, "marker": MARKER}
            self.assertEqual(self.call("POST", "/tabs", good, secret=None)[0], 401)
            for bad in ({"origin": None}, {"origin": "nonsense"}, {"marker": None}, {"marker": "a b"}):
                self.assertEqual(self.call("POST", "/tabs", {**good, **bad})[0], 400, bad)
            listed.assert_not_called()
            act.assert_not_called()


class SweepLeavesTheFirstWordToTheApp(unittest.TestCase):
    def guard(self, found):
        calls, events = [], []
        a = mock.Mock(sitting_active_at=0.0)
        a.event = lambda t, p: events.append(t)

        def sweep(browser, origin, dry=False):
            calls.append(dry)
            return {"ok": True, "windows": found[0], "tabs": 0, "other_browsers": []}

        g = focus_guard.FocusGuard(a, front=lambda: "Google Chrome", activate=lambda n: True, clock=lambda: 0.0, embedded=True, sweep=sweep)
        return g, calls, events

    def test_a_new_window_is_closed_only_when_it_is_still_there_at_the_next_sweep(self):
        found = [0]
        g, calls, events = self.guard(found)
        g.enable(origin=ORIGIN, marker=MARKER)
        self.assertEqual(calls, [False])  # at the start at once
        calls.clear()
        found[0] = 1
        g.sweep()
        self.assertEqual(calls, [True])
        g.sweep()
        self.assertEqual(calls, [True, True, False])
        self.assertIn("browser_others_closed", events)

    def test_what_the_app_closed_meanwhile_is_not_reported(self):
        found = [0]
        g, calls, events = self.guard(found)
        g.enable(origin=ORIGIN, marker=MARKER)
        found[0] = 1
        g.sweep()
        found[0] = 0
        g.sweep()
        found[0] = 1
        calls.clear()
        g.sweep()
        self.assertEqual(calls, [True], "a new window starts over")
        self.assertNotIn("browser_others_closed", events)


if __name__ == "__main__":
    unittest.main()
