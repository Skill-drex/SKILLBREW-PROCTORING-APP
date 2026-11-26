"""Transport to the ingest service: transport policy, the event outbox, batch POSTs and the sitting-status query.

Everything the agent sends (the per-sitting key, process paths, peer addresses) and everything that can make a managed
install remove itself (a lockdown state of "ended") travels over this client, so it only talks HTTPS, or plain HTTP to
this machine's loopback interface (a developer's local ingest). Every request carries the sitting's agent key in
X-SB-Client-Key when the agent has one.
"""
from __future__ import annotations

import datetime as dt
import http.client
import ipaddress
import json
import logging
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

log = logging.getLogger("proctor-agent")

KEY_HEADER = "X-SB-Client-Key"
MAX_OUTBOX = 2000
BATCH_SIZE = 200


def _is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def check_ingest_url(url: str) -> str | None:
    """None when the agent may talk to `url`, else why not. https:// anywhere; http:// only to a loopback host
    (127.0.0.0/8, ::1, localhost)."""
    try:
        parts = urllib.parse.urlsplit(url or "")
        host = parts.hostname or ""
        parts.port  # noqa: B018 - raises ValueError on a bad port
    except ValueError:
        return "invalid URL"
    if parts.scheme == "https" and host:
        return None
    if parts.scheme == "http" and host and _is_loopback(host):
        return None
    if parts.scheme == "http":
        return "plain http is only allowed to a loopback host (127.0.0.0/8, ::1, localhost); use https://"
    return "the ingest URL must be https:// (or http:// to a loopback host)"


def status_url(ingest_url: str, sid: str) -> str:
    """The ingest URL is the POST endpoint (.../ingest); the agent status route is a sibling."""
    base = ingest_url[: -len("/ingest")] if ingest_url.endswith("/ingest") else ingest_url.rstrip("/")
    return f"{base}/agent/status/{urllib.parse.quote(sid, safe='')}"


def fetch_sitting_status(ingest_url: str, sid: str, key: str | None = None) -> dict | None:
    """{state, final, ...} for a sitting, or None when it cannot be reached (or the transport is not acceptable)."""
    if check_ingest_url(ingest_url):
        return None
    req = urllib.request.Request(status_url(ingest_url, sid), headers={KEY_HEADER: key} if key else {}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            body = json.loads(r.read() or b"{}")
        return body if isinstance(body, dict) else None
    except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException):
        return None


class IngestClient:
    """The outbox and the POST /ingest transport. `lock` is shared with the owner (the agent) so queueing and session
    changes are atomic with each other; one batch is in flight at a time."""

    def __init__(self, url: str, instance_id: str, lock: threading.Lock | None = None):
        self.url = url
        self.instance_id = instance_id
        self.lock = lock or threading.Lock()
        self.outbox: list[dict] = []
        self.seq = 0
        self.sent = 0
        self.failed = 0
        self._flush_lock = threading.Lock()  # concurrent flushes would resend, then delete, unsent events
        self._refused_logged = False

    def transport_error(self) -> str | None:
        return check_ingest_url(self.url) if self.url else "no ingest URL"

    def queue(self, etype: str, payload: dict) -> None:
        """Caller holds `lock`."""
        self.seq += 1
        self.outbox.append({"seq": self.seq, "type": etype, "t_wall": time.time() * 1000, "t_mono": time.monotonic() * 1000, "payload": payload})
        del self.outbox[:-MAX_OUTBOX]  # bounded if ingest is down for a long time

    def clear(self) -> None:
        """Caller holds `lock`."""
        self.outbox = []

    def flush(self, current) -> dict | None:
        """Sends the oldest batch. `current()` -> (session_id, key), read under `lock`. Returns
        {"response": parsed body or None, "keyed": bool} after a request completed with HTTP 200, else None."""
        with self._flush_lock:
            with self.lock:
                sid, key = current()
                if not self.outbox or not sid or not self.url:
                    return None
                batch = self.outbox[:BATCH_SIZE]
            err = self.transport_error()
            if err:
                if not self._refused_logged:
                    self._refused_logged = True
                    log.error("not sending to the ingest URL: %s", err)
                return None
            body = json.dumps({"source": "agent", "session_id": sid, "instance_id": self.instance_id,
                               "sent_at": dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z"), "events": batch}).encode()
            headers = {"Content-Type": "application/json"}
            if key:
                headers[KEY_HEADER] = key  # unkeyed batches are stored but never counted
            req = urllib.request.Request(self.url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=5) as r:
                    resp = json.loads(r.read() or b"{}")
            except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException) as e:
                self.failed += len(batch)
                # A ValueError from a bad header repr()s the header value (the agent key): log its type only.
                log.warning("ingest unreachable: %s", type(e).__name__ if isinstance(e, ValueError) else e)
                if isinstance(e, urllib.error.HTTPError) and e.code in (400, 413, 422):
                    with self.lock:  # the server will never accept this batch: do not let it block every later one
                        if current()[0] == sid:
                            del self.outbox[:len(batch)]
                return None
            with self.lock:
                if current()[0] == sid:
                    del self.outbox[:len(batch)]
                self.sent += len(batch)
            return {"response": resp if isinstance(resp, dict) else None, "keyed": bool(key)}
