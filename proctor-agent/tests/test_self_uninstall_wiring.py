import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import agent as A  # noqa: E402


class _TempRecord:
    """Keeps every test's install-record writes inside a temp file, never the real per-user path."""
    def setUp(self):
        import tempfile
        self._tmp = tempfile.TemporaryDirectory()
        self._patch = mock.patch.object(A.install_state, "record_path", return_value=os.path.join(self._tmp.name, "install.json"))
        self._patch.start()

    def tearDown(self):
        self._patch.stop()
        self._tmp.cleanup()


class CheckSittingOver(_TempRecord, unittest.TestCase):
    def make(self, managed):
        ag = A.Agent("http://x/ingest")
        ag.install_rec = {"managed": True, "install_root": "/Applications/X.app", "session_id": "enr-1"} if managed else None
        ag.bind("enr-1")
        return ag

    def test_a_managed_install_removes_itself_when_the_sitting_ends(self):
        ag = self.make(managed=True)
        ag.lockdown = {"state": "ended"}
        with mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm, mock.patch.object(ag, "stop") as stop:
            ag._check_sitting_over()
            ag._check_sitting_over()  # idempotent: only once
        rm.assert_called_once()
        self.assertEqual(rm.call_args.args[1], "sitting_ended")
        stop.assert_called_once()

    def test_terminated_also_triggers_removal(self):
        ag = self.make(managed=True)
        ag.lockdown = {"state": "terminated_pending_review"}
        with mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm, mock.patch.object(ag, "stop"):
            ag._check_sitting_over()
        rm.assert_called_once()

    def test_active_sitting_does_not_remove(self):
        ag = self.make(managed=True)
        ag.lockdown = {"state": "hold"}
        with mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm:
            ag._check_sitting_over()
        rm.assert_not_called()

    def test_a_source_checkout_is_never_removed(self):
        ag = self.make(managed=False)
        ag.lockdown = {"state": "ended"}
        with mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm:
            ag._check_sitting_over()
        rm.assert_not_called()


class EndedOnlyFromAnAuthenticatedResponse(_TempRecord, unittest.TestCase):
    """A forged {"lockdown":{"state":"ended"}} must not make a managed install delete itself."""

    def agent(self, url, key):
        ag = A.Agent(url)
        ag.install_rec = {"managed": True, "install_root": "/Applications/X.app", "session_id": "enr-1"}
        ag.bind("enr-1", key)
        return ag

    def respond(self, body):
        class FakeResp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): return body
        return mock.patch.object(A.urllib.request, "urlopen", lambda req, timeout=5: FakeResp())

    ENDED = b'{"ok":true,"lockdown":{"state":"ended"}}'

    def test_plain_http_to_a_remote_host_is_never_sent_so_never_believed(self):
        ag = self.agent("http://ingest.example/ingest", "K")
        with self.respond(self.ENDED), mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm, \
                self.assertLogs("proctor-agent", "ERROR"):
            ag.flush()
        rm.assert_not_called()
        self.assertEqual(ag.sent, 0)

    def test_an_unkeyed_request_is_not_believed(self):
        ag = self.agent("https://ingest.example/ingest", None)
        with self.respond(self.ENDED), mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm:
            ag.flush()
        rm.assert_not_called()
        self.assertIsNone(ag.lockdown)

    def test_a_response_marking_the_batch_unauthenticated_is_not_believed(self):
        ag = self.agent("https://ingest.example/ingest", "K")
        with self.respond(b'{"ok":true,"authenticated":false,"lockdown":{"state":"ended"}}'), \
                mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm:
            ag.flush()
        rm.assert_not_called()

    def test_keyed_https_ended_removes_the_install(self):
        ag = self.agent("https://ingest.example/ingest", "K")
        with self.respond(self.ENDED), mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm, mock.patch.object(ag, "stop"):
            ag.flush()
        rm.assert_called_once()


class LoginTimeSelfCheck(_TempRecord, unittest.TestCase):
    REC = {"managed": True, "install_root": "/Applications/X.app", "session_id": "enr-2", "installed_at": 1.0, "last_active_at": 1.0}

    def test_removes_and_signals_stop_when_the_recorded_sitting_is_over(self):
        with mock.patch.object(A, "fetch_sitting_status", return_value={"final": True}), \
                mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm:
            self.assertTrue(A.login_time_self_check("http://x/ingest", self.REC))
        rm.assert_called_once()

    def test_keeps_running_when_the_sitting_is_active(self):
        with mock.patch.object(A, "fetch_sitting_status", return_value={"final": False}), \
                mock.patch.object(A.uninstaller, "self_remove_and_exit") as rm:
            self.assertFalse(A.login_time_self_check("http://x/ingest", self.REC))
        rm.assert_not_called()

    def test_a_source_checkout_skips_the_check_entirely(self):
        with mock.patch.object(A, "fetch_sitting_status") as q:
            self.assertFalse(A.login_time_self_check("http://x/ingest", None))
        q.assert_not_called()

    def test_fetch_sitting_status_builds_the_right_url_and_parses(self):
        captured = {}

        class FakeResp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): return b'{"ok":true,"final":true,"state":"ended"}'

        def fake_urlopen(req, timeout=5):
            captured["url"], captured["key"] = req.full_url, req.get_header("X-sb-client-key")
            return FakeResp()

        with mock.patch.object(A.urllib.request, "urlopen", fake_urlopen):
            r = A.fetch_sitting_status("http://127.0.0.1:8787/ingest", "enr-9")
            self.assertEqual(captured["url"], "http://127.0.0.1:8787/agent/status/enr-9")
            self.assertIsNone(captured["key"])
            self.assertEqual(r["final"], True)
            A.fetch_sitting_status("https://ingest.example/ingest", "enr-9", "KEY-9")
            self.assertEqual((captured["url"], captured["key"]), ("https://ingest.example/agent/status/enr-9", "KEY-9"),
                             "the status read route gets the agent key like every other request")

    def test_fetch_sitting_status_refuses_plain_http_to_a_remote_host(self):
        with mock.patch.object(A.urllib.request, "urlopen") as op:
            self.assertIsNone(A.fetch_sitting_status("http://ingest.example/ingest", "enr-9", "KEY"))
        op.assert_not_called()

    def test_login_time_check_sends_the_recorded_key(self):
        rec = {**self.REC, "agent_key": "REC-KEY"}
        with mock.patch.object(A, "fetch_sitting_status", return_value={"final": False}) as q:
            A.login_time_self_check("https://x/ingest", rec)
        q.assert_called_once_with("https://x/ingest", "enr-2", "REC-KEY")

    def test_fetch_sitting_status_returns_none_when_unreachable(self):
        with mock.patch.object(A.urllib.request, "urlopen", side_effect=OSError("down")):
            self.assertIsNone(A.fetch_sitting_status("http://127.0.0.1:8787/ingest", "enr-9"))


if __name__ == "__main__":
    unittest.main()
