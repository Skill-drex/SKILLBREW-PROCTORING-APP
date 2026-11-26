"""GET /health, POST /uninstall and the extension origin on the local API (real HTTP server, injected ingest check and
removal)."""
import http.client
import json
import os
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import agent as A  # noqa: E402
import control_server as C  # noqa: E402
from version import VERSION  # noqa: E402

EXT_ID = "abcdefghijklmnopabcdefghijklmnop"
EXT_ORIGIN = f"chrome-extension://{EXT_ID}"
APP = {"Origin": "http://localhost:3001"}
REC = {"managed": True, "install_root": "/Users/x/Library/Application Support/SkillBrewProctor/app",
       "startup": {"kind": "launchd", "name": "ai.skillbrew.proctor", "path": "/Users/x/Library/LaunchAgents/ai.skillbrew.proctor.plist"},
       "installed_at": 1000.0}


def isolate_record(case):
    """Agent.bind() refreshes the install record of a managed install: point it at a temp file, never the real one."""
    import tempfile
    d = tempfile.TemporaryDirectory()
    case.addCleanup(d.cleanup)
    p = mock.patch.object(A.install_state, "record_path", return_value=os.path.join(d.name, "install.json"))
    p.start()
    case.addCleanup(p.stop)


class Api(unittest.TestCase):
    def setUp(self):
        isolate_record(self)

    def serve(self, rec=None, env=None):
        with mock.patch.object(A.install_state, "load", return_value=rec):
            self.ag = A.Agent("https://ingest.example/ingest", interval=60)
        self.ag.tick = lambda *a, **k: []
        self.scheduled = []
        self.ag.schedule_uninstall = lambda r, why: self.scheduled.append((r, why)) or True
        with mock.patch.dict(os.environ, env or {}, clear=False):
            handler = A.make_handler(self.ag)
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (self.srv.shutdown(), self.srv.server_close()))
        p = mock.patch.object(A.install_state, "load", return_value=rec)  # never the real record on this machine
        p.start()
        self.addCleanup(p.stop)

    def call(self, method, path, headers=None, body=b""):
        c = http.client.HTTPConnection("127.0.0.1", self.srv.server_address[1], timeout=5)
        hdrs = {"Content-Length": str(len(body)), **(headers or {})} if method == "POST" else dict(headers or {})
        c.request(method, path, body=body or None, headers=hdrs)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, dict(r.getheaders()), json.loads(data) if data else None

    def status(self, final):
        return mock.patch.object(A, "fetch_sitting_status", return_value=None if final is None else {"final": final, "state": "x"})

    # ---- /health
    def test_health_is_public_and_read_only(self):
        self.serve(REC)
        st, h, b = self.call("GET", "/health")
        self.assertEqual(st, 200)
        self.assertEqual(b, {"ok": True, "agent": "skillbrew-proctor-agent", "version": VERSION, "managed": True,
                             "platform": A.PLATFORM_NAMES[A.probes.SYSTEM]})
        self.assertNotIn("Access-Control-Allow-Origin", h)
        self.assertEqual(self.call("GET", "/health", {"Host": "evil.example"})[0], 403, "DNS-rebinding guard applies")

    def test_health_of_a_source_checkout_is_unmanaged(self):
        self.serve(None)
        self.assertIs(self.call("GET", "/health")[2]["managed"], False)

    # ---- /uninstall
    def test_managed_and_bound_sitting_final_schedules_removal(self):
        self.serve(REC)
        self.ag.bind("enr-5", "key-abc")
        with self.status(True) as fetch:
            st, _, b = self.call("POST", "/uninstall", APP)
        self.assertEqual((st, b), (200, {"ok": True, "scheduled": True, "reason": "sitting_final"}))
        self.assertEqual(fetch.call_args.args, ("https://ingest.example/ingest", "enr-5", "key-abc"), "a fresh, keyed check")
        self.assertEqual(self.scheduled, [(REC, "sitting_final")])

    def test_sitting_not_final_is_409(self):
        self.serve(REC)
        self.ag.bind("enr-5", "key-abc")
        with self.status(False):
            st, _, b = self.call("POST", "/uninstall", APP)
        self.assertEqual((st, b), (409, {"ok": False, "reason": "sitting_active"}))
        self.assertEqual(self.scheduled, [])

    def test_ingest_unreachable_is_409(self):
        self.serve(REC)
        self.ag.bind("enr-5", "key-abc")
        with self.status(None):
            self.assertEqual(self.call("POST", "/uninstall", APP)[2]["reason"], "server_unreachable")

    def test_recorded_sitting_is_checked_when_nothing_is_bound(self):
        rec = {**REC, "session_id": "enr-9", "agent_key": "saved-key"}
        self.serve(rec)
        with self.status(True) as fetch:
            st, _, b = self.call("POST", "/uninstall", APP)
        self.assertEqual(st, 200)
        self.assertEqual(fetch.call_args.args[1:], ("enr-9", "saved-key"))

    def test_unmanaged_is_409_without_asking_the_server(self):
        self.serve(None)
        self.ag.bind("enr-5", "key-abc")
        with self.status(True) as fetch:
            st, _, b = self.call("POST", "/uninstall", APP)
        self.assertEqual((st, b), (409, {"ok": False, "reason": "not_managed"}))
        fetch.assert_not_called()

    def test_no_sitting_needs_an_idle_install(self):
        self.serve({**REC, "installed_at": 1000.0, "last_active_at": 1000.0})
        with mock.patch.object(A.time, "time", return_value=1000.0 + 60):
            self.assertEqual(self.call("POST", "/uninstall", APP)[2], {"ok": False, "reason": "recently_active"})
        with mock.patch.object(A.time, "time", return_value=1000.0 + A.LOCAL_UNINSTALL_IDLE_S + 1):
            st, _, b = self.call("POST", "/uninstall", APP)
        self.assertEqual((st, b["reason"]), (200, "idle_no_session"))

    def test_bad_or_missing_origin_is_403(self):
        self.serve(REC)
        self.ag.bind("enr-5", "key-abc")
        with self.status(True) as fetch:
            self.assertEqual(self.call("POST", "/uninstall", {"Origin": "https://evil.example"})[0], 403)
            self.assertEqual(self.call("POST", "/uninstall")[0], 403)
            self.assertEqual(self.call("POST", "/uninstall", {"Origin": "chrome-extension://" + "b" * 32})[0], 403,
                             "an extension not on the list")
        fetch.assert_not_called()
        self.assertEqual(self.scheduled, [])

    # ---- extension origin + CORS
    def test_extension_origin_preflight_and_post(self):
        self.serve(REC, env={"AGENT_EXTENSION_IDS": f" {EXT_ID} ,not-an-id"})
        st, h, _ = self.call("OPTIONS", "/uninstall", {"Origin": EXT_ORIGIN, "Access-Control-Request-Method": "POST",
                                                       "Access-Control-Request-Headers": "content-type",
                                                       "Access-Control-Request-Private-Network": "true"})
        self.assertEqual(st, 204)
        self.assertEqual(h["Access-Control-Allow-Origin"], EXT_ORIGIN)
        self.assertIn("POST", h["Access-Control-Allow-Methods"])
        self.assertIn("Content-Type", h["Access-Control-Allow-Headers"])
        self.assertEqual(h["Access-Control-Allow-Private-Network"], "true")
        _, h, _ = self.call("GET", "/health", {"Origin": EXT_ORIGIN})
        self.assertEqual(h["Access-Control-Allow-Origin"], EXT_ORIGIN)
        self.ag.bind("enr-5", "key-abc")
        with self.status(True):
            st, h, b = self.call("POST", "/uninstall", {"Origin": EXT_ORIGIN, "Content-Type": "application/json"}, b"{}")
        self.assertEqual((st, b["scheduled"], h["Access-Control-Allow-Origin"]), (200, True, EXT_ORIGIN))

    def test_unlisted_extension_gets_no_cors_grant(self):
        self.serve(REC)
        _, h, _ = self.call("OPTIONS", "/uninstall", {"Origin": EXT_ORIGIN})
        self.assertNotIn("Access-Control-Allow-Origin", h)


class Origins(unittest.TestCase):
    def test_extension_ids_are_added_to_any_web_allowlist(self):
        o = C.allowed_origins({"AGENT_ALLOWED_ORIGINS": "https://a.example", "AGENT_EXTENSION_IDS": f"{EXT_ID},{EXT_ID.upper()},x"})
        self.assertEqual(o, frozenset({"https://a.example", EXT_ORIGIN}))
        with mock.patch.object(C, "EXTENSION_IDS", ["p" * 32, "bad"]):
            self.assertIn("chrome-extension://" + "p" * 32, C.allowed_origins({}))
            self.assertEqual(C.extension_ids({}), ["p" * 32])
        self.assertNotIn("chrome-extension://", " ".join(C.allowed_origins({})), "none by default")


class Schedule(unittest.TestCase):
    def setUp(self):
        isolate_record(self)

    def test_removal_runs_once_then_exits(self):
        with mock.patch.object(A.install_state, "load", return_value=REC):
            ag = A.Agent("", interval=60)
        ag.flush = lambda: None
        ag.uninstall_delay_s = 0
        done = threading.Event()
        exits = []
        ag.exit_process = lambda code: (exits.append(code), done.set())
        with mock.patch.object(A.uninstaller, "perform", return_value={"ok": True}) as perform:
            self.assertTrue(ag.schedule_uninstall(REC, "sitting_final"))
            self.assertFalse(ag.schedule_uninstall(REC, "sitting_final"), "a second request does nothing")
            self.assertTrue(done.wait(5))
        perform.assert_called_once_with(REC)
        self.assertEqual(exits, [0])
        self.assertTrue(ag._stop.is_set())


if __name__ == "__main__":
    unittest.main()
