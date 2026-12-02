"""The agent embedded in the desktop app: secret, browser clean-up, focus guard, mirroring, lifetime. No real browser is touched."""
import http.client
import io
import json
import os
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import agent as agent_mod
import browser_hygiene as bh
import control_server
import focus_guard
import probes
from test_coverage_agent import IngestServer

SECRET = "s" * 43


class FakeGuard:
    def __init__(self):
        self.calls, self.pages = [], []

    def ping(self):
        self.calls.append("ping")

    def state(self):
        return {}

    def enable(self, origin=None, marker=None):
        self.calls.append("on")
        self.pages.append((origin, marker))
        return {"enabled": True}

    def disable(self):
        self.calls.append("off")
        return {"enabled": False}


class ServerTest(unittest.TestCase):
    def setUp(self):
        with mock.patch.object(agent_mod.install_state, "load", side_effect=AssertionError("embedded must not read an install")):
            self.agent = agent_mod.Agent("http://127.0.0.1:9/ingest", embedded=True)
        self.agent.guard = FakeGuard()
        self.agent.tick = lambda: None
        self.agent.flush = lambda: None
        self.closed, self.pages = [], []

        def precheck(origin, close, marker):
            self.closed.append(close)
            self.pages.append((origin, marker))
            return {"ok": True, "status": "clean"}

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), control_server.make_handler(self.agent, precheck, app_secret=SECRET))
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)

    def call(self, method, path, body=None, secret=SECRET, **headers):
        c = http.client.HTTPConnection("127.0.0.1", self.srv.server_address[1], timeout=5)
        h = {"Content-Type": "application/json", **headers}
        if secret:
            h["X-SB-App-Secret"] = secret
        c.request(method, path, json.dumps(body) if body is not None else None, h)
        r = c.getresponse()
        out = r.status, json.loads(r.read() or b"{}"), dict(r.getheaders())
        c.close()
        return out

    def test_every_route_needs_the_secret_even_from_an_allowed_origin(self):
        for secret in (None, "x" * 43):
            for method, path in (("GET", "/status"), ("GET", "/health"), ("POST", "/session"), ("POST", "/guard"), ("POST", "/browser"), ("POST", "/uninstall")):
                status, _, headers = self.call(method, path, {}, secret=secret, Origin="https://app.skillbrew.ai")
                self.assertEqual(status, 401, (method, path))
                self.assertNotIn("Access-Control-Allow-Origin", headers)
        self.assertEqual(self.closed, [])

    def test_browsers_can_be_closed_before_the_server_issued_any_key(self):
        self.assertEqual(self.call("POST", "/browser", {"action": "close", "origin": "https://app.skillbrew.ai"})[0], 200)
        self.assertEqual(self.closed, [True])

    def test_the_app_names_the_test_page_and_nothing_else_does(self):
        body = {"action": "close", "origin": "https://app.skillbrew.io", "marker": "sb-12345678"}
        self.call("POST", "/browser", body, Origin="https://evil.example")
        self.call("POST", "/guard", {"enabled": True, **{k: body[k] for k in ("origin", "marker")}}, Origin="https://evil.example")
        self.assertEqual(self.pages, [("https://app.skillbrew.io", "sb-12345678")])
        self.assertEqual(self.agent.guard.pages, [("https://app.skillbrew.io", "sb-12345678")])

    def test_nothing_is_checked_or_closed_without_the_tests_site(self):
        for origin in (None, 5, "", "nonsense", "javascript:alert(1)", "https://a.example/path", 'https://a"b.example'):
            status, body, _ = self.call("POST", "/browser", {"action": "close", "origin": origin})
            self.assertEqual((status, body["ok"]), (400, False), origin)
            self.assertEqual(self.call("POST", "/guard", {"enabled": True, "origin": origin})[0], 400, origin)
        self.assertEqual((self.closed, self.agent.guard.calls), ([], []))

    def test_guard_works_without_a_sitting_key(self):
        self.assertEqual(self.call("POST", "/guard", {"enabled": True, "origin": "https://app.skillbrew.ai"})[0], 200)
        self.assertEqual(self.call("POST", "/guard", {"enabled": False})[0], 200)
        self.assertEqual(self.agent.guard.calls, ["on", "off"])

    def test_each_sitting_is_bound_to_its_own_server(self):
        ai, io_ = "https://skillbrew.ai/x/ingest/", "https://skillbrew.io/x/ingest/"
        for bad in (None, 5, "http://skillbrew.io/ingest", "nonsense"):
            self.assertEqual(self.call("POST", "/session", {"session_id": "enr-1", "ingest_url": bad})[0], 400, bad)
        self.assertIsNone(self.agent.session_id)
        self.call("POST", "/session", {"session_id": "enr-1", "key": "key-ai", "ingest_url": ai})
        self.agent.event("from_ai", {})
        self.assertEqual((self.agent.ingest_url, self.agent.source_key), (ai, "key-ai"))
        # The same id on the other site: another sitting. No key and no event of the first one may reach it.
        self.call("POST", "/session", {"session_id": "enr-1", "ingest_url": io_})
        self.assertEqual((self.agent.ingest_url, self.agent.source_key), (io_, None))
        self.assertEqual([e["type"] for e in self.agent.outbox], ["agent_hello"])
        # A late answer from the first server changes nothing here.
        self.agent.client.flush = lambda current: {"response": {"lockdown": {"state": "ended"}}, "keyed": True, "target": ("enr-1", ai)}
        agent_mod.Agent.flush(self.agent)
        self.assertIsNone(self.agent.lockdown)

    def test_never_removes_an_install(self):
        status, body, _ = self.call("POST", "/uninstall", {})
        self.assertEqual((status, body["reason"]), (409, "not_managed"))

    def test_dns_rebinding_host_is_refused(self):
        self.assertEqual(self.call("GET", "/status", Host="evil.example")[0], 403)


class LeftoverTest(unittest.TestCase):
    """What a sitting could not send is kept with its own server, id and key."""

    def server(self):
        srv = IngestServer([])
        self.addCleanup(srv.close)
        return srv

    def test_unsent_events_survive_the_next_sitting_and_a_server_that_is_down(self):
        one, two = self.server(), self.server()
        a = agent_mod.Agent(one.url, embedded=True)
        one.script = [(503, b"")] * 3
        a.bind("enr-1", "key-1", one.url)
        a.flush()
        a.bind("enr-1", "key-2", two.url)  # the same id on the other site
        a.client.flush_archived()  # still down
        a.flush()
        self.assertEqual([(r["key"], [e["seq"] for e in r["body"]["events"]]) for r in two.seen], [("key-2", [2])])
        one.script, one.seen[:] = [], []
        self.assertTrue(a.client.flush_archived())
        self.assertEqual([(r["key"], r["body"]["session_id"], [e["seq"] for e in r["body"]["events"]]) for r in one.seen], [("key-1", "enr-1", [1])])

    def test_the_end_sends_everything_again_until_it_worked_or_time_is_up(self):
        srv = self.server()
        a = agent_mod.Agent(srv.url, embedded=True)
        a.bind("enr-1", "k", srv.url)
        srv.script = [(503, b""), (200, b"<html>Sign in</html>")]
        a.finish(wait_s=5)
        self.assertEqual((len(srv.seen), a.client.archived), (3, []))
        down = agent_mod.Agent("http://127.0.0.1:1/ingest", embedded=True)
        down.bind("enr-1", "k")
        t = time.monotonic()
        down.finish(wait_s=0.2)
        self.assertLess(time.monotonic() - t, 3)


class RedirectTest(unittest.TestCase):
    def test_a_redirect_never_carries_the_key_to_another_host_or_counts_as_sent(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_address[1]}/login")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_GET(self):
                seen.append(self.headers.get("X-SB-Client-Key"))
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        c = agent_mod.ingest_client.IngestClient(f"http://127.0.0.1:{srv.server_address[1]}/ingest", "i")
        c.queue("x", {})
        self.assertIsNone(c.flush(lambda: ("enr-1", "secret-key")))
        self.assertEqual((seen, len(c.outbox)), ([], 1))


class KeepTheTestBrowserTest(unittest.TestCase):
    """The test runs in the candidate's browser: when its window is not found, nothing at all may be closed."""
    PROCS = [{"pid": 3, "cmd": "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"},
             {"pid": 4, "cmd": "/Applications/Safari.app/Contents/MacOS/Safari"}]

    def sweep(self, mac_result, dry=False):
        quit_ = []
        with mock.patch.object(probes, "SYSTEM", "Darwin"), mock.patch.object(bh, "quit_browser", lambda n, pids, cmd: quit_.append(n)):
            r = bh.sweep("Google Chrome", "https://app.skillbrew.io", None, dry, mac_sweep=lambda b, o, dry=False: mac_result, procs_fn=lambda: list(self.PROCS))
        return r, quit_

    def test_no_browser_is_quit_when_the_test_window_is_not_found(self):
        for note in ("none", "nokeep"):
            r, quit_ = self.sweep({"ok": True, "windows": 0, "tabs": 0, "hosts": [], "note": note})
            self.assertEqual((quit_, r["note"]), ([], note))

    def test_other_browsers_are_quit_once_the_test_window_is_known(self):
        r, quit_ = self.sweep({"ok": True, "windows": 0, "tabs": 0, "hosts": []})
        self.assertEqual((sorted(quit_), r["other_browsers"]), (["Microsoft Edge", "Safari"], ["Microsoft Edge", "Safari"]))
        self.assertEqual(self.sweep({"ok": True, "windows": 0, "tabs": 0, "hosts": []}, dry=True)[1], [])

    def test_windows_and_linux_close_nothing_without_the_test_window(self):
        wins = [{"id": 1, "exe": "chrome.exe", "title": "Mail"}, {"id": 2, "exe": "msedge.exe", "title": "Test [sb-12345678]"}]
        for marker, kept in (("sb-87654321", None), ("", None), ("sb-12345678", 2)):
            closed = []
            with mock.patch.dict(os.environ, {"WAYLAND_DISPLAY": ""}):
                bh.sweep_windows_os(marker, False, lambda: (list(wins), None), lambda w: closed.append(w["id"]))
            self.assertEqual(closed, [1] if kept else [], marker)

    def test_both_sites_count_as_skillbrew_pages(self):
        for host in ("skillbrew.ai", "skillbrew.io"):
            self.assertIn(f'h is "{host}" or h ends with ".{host}"', focus_guard.SWEEP_SCRIPT)


class GuardTest(unittest.TestCase):
    def guard(self, front):
        a = mock.Mock(sitting_active_at=0.0)
        self.swept = []
        return focus_guard.FocusGuard(a, front=lambda: front, activate=lambda n: True, clock=lambda: 0.0, embedded=True,
                                      sweep=lambda b, o, dry=False: self.swept.append((b, o)) or {"ok": True, "windows": 0, "tabs": 0, "other_browsers": []})

    def test_guards_the_browser_and_never_the_app_itself(self):
        for front, browser in (("Microsoft Edge", "Microsoft Edge"), ("SkillBrew Proctor", "Google Chrome"), (None, "Google Chrome")):
            g = self.guard(front)
            g.enable(origin="https://app.skillbrew.ai", marker="sb-12345678")
            self.assertEqual((g.browser, g.marker, self.swept), (browser, "sb-12345678", [(browser, "https://app.skillbrew.ai")]))
            self.assertEqual(g.focus, probes.SYSTEM == "Darwin")

    def test_sweeps_nothing_without_the_tests_site(self):
        self.guard("Google Chrome").enable()
        self.assertEqual(self.swept, [])


class MirroringTest(unittest.TestCase):
    def test_xrandr(self):
        one = "Monitors: 1\n 0: +*eDP-1 1920/344x1080/193+0+0  eDP-1\n"
        self.assertFalse(probes.parse_xrandr_mirroring(one))
        self.assertTrue(probes.parse_xrandr_mirroring(one + " 1: +HDMI-1 1920/500x1080/300+0+0  HDMI-1\n"))
        self.assertFalse(probes.parse_xrandr_mirroring(one + " 1: +HDMI-1 1920/500x1080/300+1920+0  HDMI-1\n"))

    def test_macos_and_unknown(self):
        with mock.patch.object(probes, "SYSTEM", "Darwin"):
            self.assertTrue(probes.mirroring_probe({"displays": [{"mirror": True}]}))
            self.assertFalse(probes.mirroring_probe({"displays": [{"mirror": False}]}))
            self.assertIsNone(probes.mirroring_probe({"displays": [], "error": "x"}))
        with mock.patch.object(probes, "SYSTEM", "Linux"), mock.patch.dict(os.environ, {"WAYLAND_DISPLAY": "w"}):
            self.assertIsNone(probes.mirroring_probe({}))


class LifetimeTest(unittest.TestCase):
    def test_bad_secret_never_starts(self):
        self.assertEqual(agent_mod.run_embedded("http://127.0.0.1:9/ingest", 5, stdin=io.StringIO("short\n"), stdout=io.StringIO(), agent=object()), 2)

    def test_ready_line_then_ends_and_flushes_when_the_app_is_gone(self):
        r, w = os.pipe()
        stdin, out = os.fdopen(r), io.StringIO()
        stop = threading.Event()
        a = mock.Mock()
        a.stop.side_effect = stop.set
        a.run.side_effect = lambda: stop.wait(5)
        result = []
        t = threading.Thread(target=lambda: result.append(agent_mod.run_embedded("http://127.0.0.1:9/ingest", 5, stdin=stdin, stdout=out, agent=a)))
        t.start()
        os.write(w, f"{SECRET}\n".encode())
        for _ in range(100):
            if out.getvalue():
                break
            time.sleep(0.02)
        ready = json.loads(out.getvalue())
        self.assertTrue(ready["ready"] and ready["port"] > 0)
        self.assertTrue(t.is_alive())
        os.close(w)
        t.join(5)
        stdin.close()
        self.assertEqual(result, [0])
        a.finish.assert_called_once()


if __name__ == "__main__":
    unittest.main()
