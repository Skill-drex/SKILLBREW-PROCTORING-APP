"""Which sitting the agent reports into, with which key, whether its test page is still alive, and what happens when
the sitting is over (a managed install removes itself).
"""
from __future__ import annotations

import hmac
import re
import time

import install_state
import uninstaller

LOCKDOWN_FINAL_STATES = {"ended", "terminated_pending_review"}
SESSION_RE = re.compile(r"^[\w-]{1,64}$")
KEY_RE = re.compile(r"^[A-Za-z0-9._~+/=-]{1,128}$")  # the server issues base64url keys; anything else is never put in a header
# The binding may be replaced without proof of its key once the server has not seen the sitting's page heartbeat for
# this long (a crashed tab left the agent bound; the next sitting must be able to take it over).
BINDING_STALE_S = 20.0


def page_alive(lockdown: dict | None) -> bool:
    """Whether a lockdown summary from the server says the TEST PAGE is still heartbeating. The server derives the
    state from the page's own heartbeat (lockdown.js evaluate): a page that went silent puts the sitting on hold with
    hold_reason "heartbeat_timeout" and then "suspended". The agent's own batches never refresh that heartbeat."""
    if not isinstance(lockdown, dict):
        return False
    st = lockdown.get("state")
    if not st or st in LOCKDOWN_FINAL_STATES or st == "suspended":
        return False
    return lockdown.get("hold_reason") != "heartbeat_timeout"


def keys_equal(a: str | None, b: str | None) -> bool:
    return bool(a) and bool(b) and hmac.compare_digest(a.encode(), b.encode())


class SittingLifecycle:
    def __init__(self, session_id: str | None = None, install_rec: dict | None = None, clock=time.monotonic):
        self.session_id = session_id
        self.source_key: str | None = None  # this sitting's agent key, handed over by the test page
        self.lockdown: dict | None = None  # last lockdown summary from an AUTHENTICATED ingest response
        self.sitting_active_at = 0.0  # monotonic: last time the server reported the test page heartbeating
        self.install_rec = install_rec
        self.ending = False  # self-uninstall runs once
        self.clock = clock

    @staticmethod
    def valid(session_id: str, key) -> bool:
        return bool(SESSION_RE.match(session_id or "")) and (key is None or (isinstance(key, str) and bool(KEY_RE.match(key))))

    def bind(self, session_id: str, key: str | None) -> bool:
        """Caller validated and holds the lock. Returns True when this is a new sitting (the caller resets scan state)."""
        new = session_id != self.session_id
        if new:
            self.source_key = None  # a key belongs to one sitting
            self.session_id = session_id
            self.lockdown = None
            self.sitting_active_at = self.clock()  # grace until the server first answers
        if key is not None:
            self.source_key = key
        return new

    def unbind(self) -> None:
        self.session_id = None
        self.source_key = None
        self.lockdown = None

    def binding_stale(self) -> bool:
        """The current binding may be replaced without its key: nothing bound, no key to prove, the sitting is over, or
        the server has not reported the page heartbeating for BINDING_STALE_S."""
        if not self.session_id or not self.source_key:
            return True
        st = self.lockdown.get("state") if isinstance(self.lockdown, dict) else None
        return st in LOCKDOWN_FINAL_STATES or self.clock() - self.sitting_active_at > BINDING_STALE_S

    def key_ok(self, presented: str | None) -> bool:
        return keys_equal(self.source_key, presented)

    def on_ingest_response(self, resp: dict | None, keyed: bool) -> None:
        """A completed POST /ingest. Its lockdown summary is believed only when the request carried the sitting's key
        and the server did not mark the batch unauthenticated: only then can it drive the focus guard or the
        self-uninstall. (The transport itself is HTTPS or loopback: ingest_client.check_ingest_url.)"""
        if not isinstance(resp, dict) or not keyed or resp.get("authenticated") is False:
            self.lockdown = None
            return
        self.lockdown = resp.get("lockdown") if isinstance(resp.get("lockdown"), dict) else None
        if page_alive(self.lockdown):
            self.sitting_active_at = self.clock()

    def check_over(self, stop) -> bool:
        """The sitting reached a final state (from an authenticated response): a managed install removes itself."""
        state = self.lockdown.get("state") if isinstance(self.lockdown, dict) else None
        if state in LOCKDOWN_FINAL_STATES and install_state.is_managed(self.install_rec) and not self.ending:
            self.ending = True
            stop()
            uninstaller.self_remove_and_exit(self.install_rec, f"sitting_{state}")
            return True
        return False
