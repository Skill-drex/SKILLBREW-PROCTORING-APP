"""The SkillBrew-backend flavour of the ingest API: an ingest URL ending in "/ingest/" addresses the Django routes
(/api/v1/cheating-detector/proctor/...), whose replies come in the {status, status_code, message, data} envelope."""
import json
import os
import sys
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import ingest_client as IC  # noqa: E402

BE = "https://api.skillbrew.ai/api/v1/cheating-detector/proctor/ingest/"


class FakeResp:
    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return json.dumps(self.body).encode()


class BackendPaths(unittest.TestCase):
    def test_flavour_is_read_from_the_trailing_slash(self):
        self.assertTrue(IC.is_backend_url(BE))
        self.assertFalse(IC.is_backend_url("https://api.skillbrew.ai/ingest"))
        self.assertFalse(IC.is_backend_url("http://127.0.0.1:8787/ingest"))

    def test_status_url_maps_to_the_backend_route_by_enrollment_id(self):
        self.assertEqual(IC.status_url(BE, "enr-42"), "https://api.skillbrew.ai/api/v1/cheating-detector/proctor/agent-status/42/")
        # the lab route is unchanged
        self.assertEqual(IC.status_url("http://127.0.0.1:8787/ingest", "enr-42"), "http://127.0.0.1:8787/agent/status/enr-42")

    def test_unwrap(self):
        ok = {"status": True, "status_code": 200, "message": "Agent status.", "data": {"ok": True, "final": True, "state": "ended"}}
        self.assertEqual(IC.unwrap(ok), {"ok": True, "final": True, "state": "ended"})
        err = {"status": False, "status_code": 404, "message": "Not found."}
        self.assertEqual(IC.unwrap(err), {"ok": False, "error": "Not found."})
        lab = {"ok": True, "accepted": 3}
        self.assertIs(IC.unwrap(lab), lab)

    def test_fetch_sitting_status_unwraps_the_envelope(self):
        seen = {}

        def fake_urlopen(req, timeout=5):
            seen["url"], seen["key"] = req.full_url, req.get_header("X-sb-client-key")
            return FakeResp({"status": True, "status_code": 200, "message": "Agent status.", "data": {"ok": True, "state": "ended", "final": True}})

        with mock.patch.object(IC.urllib.request, "urlopen", fake_urlopen):
            st = IC.fetch_sitting_status(BE, "enr-7", "K")
        self.assertEqual(seen, {"url": "https://api.skillbrew.ai/api/v1/cheating-detector/proctor/agent-status/7/", "key": "K"})
        self.assertEqual(st, {"ok": True, "state": "ended", "final": True})

    def test_flush_posts_to_the_backend_url_and_unwraps_the_reply(self):
        seen = {}

        def fake_urlopen(req, timeout=5):
            seen["url"], seen["body"] = req.full_url, json.loads(req.data)
            return FakeResp({"status": True, "status_code": 200, "message": "Batch stored.",
                             "data": {"ok": True, "accepted": 1, "duplicates": 0, "lockdown": {"decision": "none"}}})

        lock = threading.Lock()
        c = IC.IngestClient(BE, "inst-1", lock)
        with lock:
            c.queue("agent_hello", {})
        with mock.patch.object(IC.urllib.request, "urlopen", fake_urlopen):
            res = c.flush(lambda: ("enr-7", "AGENT-KEY"))
        self.assertEqual(seen["url"], BE)
        self.assertEqual(seen["body"]["session_id"], "enr-7")
        self.assertEqual(res, {"response": {"ok": True, "accepted": 1, "duplicates": 0, "lockdown": {"decision": "none"}}, "keyed": True,
                               "target": ("enr-7", BE)})


if __name__ == "__main__":
    unittest.main()
