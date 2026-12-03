"""The focus guard runs for the whole test: it must not keep the candidate's Mac busy. One `lsappinfo front` per look
at the front app, a look every second while all is well and every 0.25 s for a few seconds after anything happens."""
import unittest
from unittest import mock

import focus_guard
import probes

TEST = "/Applications/Google Chrome.app"


class FakeMac:
    """lsappinfo / ps answers for one app in front; every command the agent starts is kept in `ran`."""

    def __init__(self, front=("Google Chrome", 10, TEST)):
        self.front, self.ran = front, []

    def run(self, cmd, timeout=8.0, env=None):
        self.ran.append(cmd)
        if cmd[:2] == ["lsappinfo", "front"]:
            return (f"ASN:0x0-0x{self.front[1]:x}:\n" if self.front else ""), None
        if cmd[:2] == ["lsappinfo", "info"]:
            name, pid, path = self.front
            return f'"LSBundlePath"="{path}"\n"LSDisplayName"="{name}"\n"pid"={pid}\n', None
        if cmd[0] == "ps":
            return f"   10 {TEST}/Contents/MacOS/Google Chrome\n", None
        return "", None


class Base(unittest.TestCase):
    def setUp(self):
        focus_guard._FRONT_CACHE.clear()
        self.mac = FakeMac()
        for p in (mock.patch.object(probes, "SYSTEM", "Darwin"), mock.patch.object(probes, "run", side_effect=self.mac.run)):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(focus_guard._FRONT_CACHE.clear)
        self.clock = {"t": 0.0}

    def guard(self, **kw):
        ag = mock.Mock(sitting_active_at=0.0)
        g = focus_guard.FocusGuard(ag, clock=lambda: self.clock["t"], sweep=lambda b, o, dry=False: {"ok": True}, **kw)
        return ag, g


class FrontInfo(Base):
    def test_one_process_per_look_once_the_app_is_known(self):
        self.assertEqual(focus_guard.front_info(), {"name": "Google Chrome", "pid": 10, "path": TEST})
        self.assertEqual(len(self.mac.ran), 2)
        self.mac.ran.clear()
        self.assertEqual(focus_guard.frontmost_app(), "Google Chrome")
        self.assertEqual(focus_guard.frontmost_copy(), {"name": "Google Chrome", "pid": 10, "path": TEST})
        self.assertEqual(self.mac.ran, [["lsappinfo", "front"]] * 2)

    def test_another_app_in_front_is_asked_for(self):
        focus_guard.front_info()
        self.mac.front = ("Slack", 22, "/Applications/Slack.app")
        self.assertEqual(focus_guard.frontmost_app(), "Slack")
        self.mac.front = ("Google Chrome", 10, TEST)
        self.mac.ran.clear()
        self.assertEqual(focus_guard.frontmost_app(), "Google Chrome")
        self.assertEqual(len(self.mac.ran), 1, "known from before")

    def test_an_incomplete_answer_is_not_kept(self):
        answers = iter(['"LSDisplayName"="Launching"\n', '"LSDisplayName"="Launching"\n"pid"=5\n"LSBundlePath"="/A.app"\n'])
        with mock.patch.object(probes, "run", side_effect=lambda cmd, timeout=8.0, env=None: ("ASN:0x0-0x5:", None) if cmd[1] == "front" else (next(answers), None)):
            self.assertEqual(focus_guard.front_info(), {"name": "Launching", "pid": None, "path": None})
            self.assertEqual(focus_guard.frontmost_copy(), {"name": "Launching", "pid": 5, "path": "/A.app"}, "asked again")
        self.assertEqual(focus_guard._FRONT_CACHE["ASN:0x0-0x5:"]["pid"], 5)

    def test_nothing_in_front_and_not_a_mac(self):
        self.mac.front = None
        self.assertIsNone(focus_guard.front_info())
        with mock.patch.object(probes, "SYSTEM", "Linux"):
            self.assertIsNone(focus_guard.front_info())


class GuardTick(Base):
    def test_a_quiet_tick_starts_one_process(self):
        """Before: lsappinfo front + info for the name, then front + info again for the copy (4 every 0.25 s)."""
        _, g = self.guard(activate=lambda *a: True)
        g.enable(origin="https://app.skillbrew.ai")
        self.assertIsNotNone(g.copy)
        g.tick()
        self.mac.ran.clear()
        for _ in range(3):
            self.clock["t"] += 1
            g.ping()
            g.tick()
        self.assertEqual(self.mac.ran, [["lsappinfo", "front"]] * 3)

    def test_another_copy_of_the_browser_in_front_is_still_pulled_back(self):
        activated = []
        _, g = self.guard(activate=lambda *a: activated.append(a))
        g.enable(origin="https://app.skillbrew.ai")
        self.mac.front = ("Google Chrome", 20, "/Users/x/Other/Google Chrome.app")
        g.tick()
        self.assertEqual(len(activated), 1)


class LoopTiming(Base):
    def waits(self, g, on_wait=lambda n: None):
        """How many slices of g.interval run() waits after one tick before the next."""
        n = {"ticks": 0, "slices": 0}

        class Stop:
            def is_set(self):
                return n["ticks"] >= 2 or (n["ticks"] == 1 and n.get("done"))

            def wait(self, t):
                n["slices"] += 1
                on_wait(n["slices"])
                return False

        def tick():
            n["ticks"] += 1
        g.tick = tick
        n["done"] = True  # one tick, then the wait after it
        g.run(Stop())
        return n["slices"]

    def test_one_second_while_all_is_well_a_quarter_after_anything_happens(self):
        _, g = self.guard(front=lambda: "Google Chrome", activate=lambda *a: True)
        g.supported = lambda: True
        self.assertEqual(self.waits(g), 4, "off: once a second")
        g.enable(origin="https://app.skillbrew.ai")
        self.assertEqual(self.waits(g), 1, "a test just started")
        self.clock["t"] += focus_guard.GUARD_FAST_FOR_S
        self.assertEqual(self.waits(g), 4)
        self.assertTrue(g.pull())
        self.assertEqual(self.waits(g), 1, "the page lost focus")
        self.clock["t"] += focus_guard.GUARD_FAST_FOR_S
        self.assertEqual(g.interval * self.waits(g), 1.0)

    def test_a_new_app_in_front_or_a_pull_back_speeds_the_guard_up(self):
        front = {"app": "Google Chrome"}
        _, g = self.guard(front=lambda: front["app"], activate=lambda *a: True)
        g.supported = lambda: True
        g.enable(origin="https://app.skillbrew.ai")
        g.tick()
        self.clock["t"] += focus_guard.GUARD_FAST_FOR_S
        g.ping()
        g.tick()
        self.assertFalse(g.fast())
        front["app"] = "Slack"
        g.tick()
        self.assertTrue(g.fast())
        self.assertEqual(g.returns, 1)

    def test_a_pull_wakes_a_waiting_guard(self):
        _, g = self.guard(front=lambda: "Google Chrome", activate=lambda *a: True)
        g.supported = lambda: True
        g.enable(origin="https://app.skillbrew.ai")
        self.clock["t"] += focus_guard.GUARD_FAST_FOR_S
        # The page loses focus while the guard waits: the next look comes one slice later, not a second after the last.
        self.assertEqual(self.waits(g, on_wait=lambda i: i == 2 and g.pull()), 2)


class SweepInterval(Base):
    def test_embedded_sweeps_every_five_seconds(self):
        calls = []
        g = focus_guard.FocusGuard(mock.Mock(sitting_active_at=0.0), front=lambda: "Google Chrome", activate=lambda *a: True,
                                   clock=lambda: self.clock["t"], embedded=True, sweep=lambda b, o, dry=False: calls.append(dry) or {"ok": True})
        g.enable(origin="https://app.skillbrew.ai")
        self.assertEqual(calls, [False])
        for t in (2.0, 4.0, 4.99):
            self.clock["t"] = t
            g.ping()
            g.tick()
        self.assertEqual(len(calls), 1)
        self.clock["t"] = focus_guard.EMBEDDED_SWEEP_INTERVAL_S
        g.tick()
        self.assertEqual(len(calls), 2)

    def test_standalone_keeps_two_seconds(self):
        _, g = self.guard()
        self.assertEqual(g.sweep_interval, focus_guard.SWEEP_INTERVAL_S)


if __name__ == "__main__":
    unittest.main()
