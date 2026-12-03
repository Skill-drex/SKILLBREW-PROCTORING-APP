"""Two copies of a browser can have the same name (seen live: `open -a Chromium` started a copy from another project, and
with that copy in front the guard saw "Chromium" and did nothing). The test browser is one process of one copy."""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import browser_tabs  # noqa: E402
import focus_guard  # noqa: E402
import probes  # noqa: E402

TEST = "/Applications/Chromium.app"
OTHER = "/Users/x/project/node_modules/Chromium.app"


def ps(*copies):
    lines = [f"{pid} {path}/Contents/MacOS/Chromium" for pid, path in copies]
    lines += [f"{pid + 5000} {path}/Contents/Frameworks/Chromium Framework.framework/Helpers/Chromium Helper.app/Contents/MacOS/Chromium Helper" for pid, path in copies]
    return "\n".join(lines) + "\n"


class Mac:
    """What the agent asks macOS for; everything it would have done is kept in `ran`."""

    def __init__(self, *copies, front=None):
        self.copies, self.front, self.ran = list(copies), front, []

    def run(self, cmd, timeout=8.0, env=None):
        if cmd[0] == "ps":
            return ps(*self.copies), None
        if cmd[:2] == ["lsappinfo", "front"]:
            return (f"ASN:0x0-0x{self.front[0]:x}:\n" if self.front else ""), None  # one ASN per running app, as on macOS
        if cmd[0] == "lsappinfo":
            pid, path = self.front
            name = path.rsplit("/", 1)[1][:-4]
            return f'"pid"={pid}\n"LSBundlePath"="{path}"\n"LSDisplayName"="{name}"\n', None
        self.ran.append(cmd)
        return "nokeep" if cmd[0] == "osascript" else "", None


class CopyTest(unittest.TestCase):
    def mac(self, *copies, front=None):
        m = Mac(*copies, front=front)
        for p in (mock.patch.object(probes, "SYSTEM", "Darwin"), mock.patch.object(probes, "run", side_effect=m.run)):
            p.start()
            self.addCleanup(p.stop)
        return m

    def guard(self):
        return focus_guard.FocusGuard(mock.Mock(sitting_active_at=0.0), clock=lambda: 0.0, embedded=True,
                                      sweep=lambda b, o, dry=False: {"ok": True})

    def opened(self, m):
        return [c for c in m.ran if c[0] == "open"]

    def test_a_browser_that_is_not_running_is_never_started(self):
        m = self.mac()
        self.assertFalse(focus_guard.activate_app("Chromium"))
        self.assertEqual(self.opened(m), [])

    def test_the_test_browser_quit_and_another_copy_is_running(self):
        m = self.mac((10, TEST), front=(10, TEST))
        g = self.guard()
        g.enable()
        m.copies, m.front = [(20, OTHER)], (20, OTHER)
        g.tick()
        g.pull()
        self.assertEqual(self.opened(m), [])

    def test_another_copy_with_the_same_name_in_front_is_another_app(self):
        m = self.mac((10, TEST), (20, OTHER), front=(10, TEST))
        g = self.guard()
        g.enable()
        g.tick()
        self.assertEqual(self.opened(m), [], "the test browser itself is in front")
        m.front = (20, OTHER)
        g.tick()
        self.assertEqual(self.opened(m), [["open", "-a", TEST]])
        self.assertEqual(g.returns, 1)

    def test_enabled_again_with_the_other_copy_in_front_keeps_the_test_browser(self):
        m = self.mac((10, TEST), (20, OTHER), front=(10, TEST))
        g = self.guard()
        g.enable()
        g.disable()
        m.front = (20, OTHER)
        g.enable()
        g.pull()
        self.assertEqual(self.opened(m), [["open", "-a", TEST]])

    def test_not_known_which_copy_has_the_test_nothing_is_brought_forward_or_controlled(self):
        m = self.mac((10, TEST), (20, OTHER))
        self.assertFalse(focus_guard.activate_app("Chromium"))
        self.assertEqual(focus_guard.sweep_browser("Chromium", "https://app.skillbrew.ai"), {"ok": False, "error": "several_copies"})
        self.assertEqual(browser_tabs.list_tabs("Chromium", "sb-12345678"), {"ok": False, "error": "several_copies"})
        self.assertEqual(m.ran, [])

    def test_scripts_go_to_the_known_copy(self):
        m = self.mac((10, TEST), (20, OTHER))
        focus_guard.sweep_browser("Chromium", "https://app.skillbrew.ai", path=TEST)
        browser_tabs.list_tabs("Chromium", "sb-12345678", path=TEST)
        browser_tabs.act("Chromium", "https://app.skillbrew.ai", {"action": "activate", "keep": 5}, path=TEST)
        scripts = [c[2] for c in m.ran if c[0] == "osascript"]
        self.assertEqual(len(scripts), 3)
        for s in scripts:
            self.assertIn(f'tell application "{TEST}"', s)
            self.assertNotIn('application "Chromium"', s)

    def test_a_path_can_not_carry_script(self):
        m = self.mac((10, TEST))
        for bad in ('/a" to quit\ntell application "Finder.app', "/a\\b.app", "relative/Chromium.app", "/Applications/Chromium"):
            self.assertEqual(browser_tabs.list_tabs("Chromium", "sb-12345678", path=bad), {"ok": False, "error": "bad path"}, bad)
        self.assertEqual(m.ran, [])


if __name__ == "__main__":
    unittest.main()
