"""Seen live on 1.0.6 (2026-12-03): the packaged agent could not verify any https certificate, and the tab list failed
while the candidate shared their screen (Chrome's sharing bar is a window with no tabs and no mode)."""
import ssl
import sys
import types
import unittest
from unittest import mock

import browser_tabs as bt
import ingest_client


class TlsRootsTest(unittest.TestCase):
    def test_uses_the_bundled_certifi_roots_when_present(self):
        fake = types.SimpleNamespace(where=lambda: "/bundle/cacert.pem")
        with mock.patch.dict(sys.modules, {"certifi": fake}), mock.patch.object(ssl, "create_default_context") as ctx:
            ingest_client._tls_context()
        ctx.assert_called_once_with(cafile="/bundle/cacert.pem")

    def test_falls_back_to_the_default_store_without_certifi(self):
        with mock.patch.dict(sys.modules, {"certifi": None}), mock.patch.object(ssl, "create_default_context") as ctx:
            ingest_client._tls_context()
        ctx.assert_called_once_with()


class TablessWindowTest(unittest.TestCase):
    def test_list_skips_windows_without_tabs_and_never_needs_a_mode(self):
        self.assertIn("if n > 0 then", bt.LIST_SCRIPT)
        self.assertIn("set winMode to (mode of window id wid) as text", bt.LIST_SCRIPT)
        self.assertNotIn("& (mode of window id wid) &", bt.LIST_SCRIPT)


if __name__ == "__main__":
    unittest.main()
