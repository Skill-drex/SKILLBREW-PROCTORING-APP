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
import os
import logging
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import version

log = logging.getLogger("proctor-agent")

KEY_HEADER = "X-SB-Client-Key"
MAX_OUTBOX = 2000
BATCH_SIZE = 200
MAX_ARCHIVED = 10


def _is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an error: urllib would repeat the request, sitting key included, to whatever host it names."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _tls_context():
    """Certificate roots for https. A packaged Python has no usable system store on macOS (every request failed with
    CERTIFICATE_VERIFY_FAILED), so the bundled certifi list is used when present; the default context otherwise."""
    try:
        import certifi
    except ImportError:
        return ssl.create_default_context()
    return ssl.create_default_context(cafile=certifi.where())


# used by every urlopen() of the agent
urllib.request.install_opener(urllib.request.build_opener(_NoRedirect, urllib.request.HTTPSHandler(context=_tls_context())))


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


# Two server flavours, told apart by the ingest URL alone (so the agent's one --ingest / INGEST_URL setting is the API base):
#   lab ingest service   https://host/ingest                                   paths at the root, no trailing slash
#   SkillBrew backend    https://host/api/v1/cheating-detector/proctor/ingest/  Django routes, trailing slash, replies in
#                        the {status, status_code, message, data} envelope
def is_backend_url(ingest_url: str) -> bool:
    """True for a SkillBrew-backend ingest URL (Django style: it ends in "/ingest/")."""
    return (ingest_url or "").endswith("/ingest/")


def enrollment_id_of(sid: str) -> str | None:
    """"enr-123" -> "123" (the backend addresses a sitting by its enrollment id), else None."""
    if isinstance(sid, str) and sid.startswith("enr-") and sid[4:].isdigit():
        return sid[4:]
    return None


def status_url(ingest_url: str, sid: str) -> str:
    """The ingest URL is the POST endpoint (.../ingest or .../ingest/); the agent status route is a sibling."""
    if is_backend_url(ingest_url):
        base = ingest_url[: -len("ingest/")]
        return f"{base}agent-status/{urllib.parse.quote(enrollment_id_of(sid) or sid, safe='')}/"
    base = ingest_url[: -len("/ingest")] if ingest_url.endswith("/ingest") else ingest_url.rstrip("/")
    return f"{base}/agent/status/{urllib.parse.quote(sid, safe='')}"


def unwrap(body):
    """The reply in the lab's flat shape: a backend envelope {status, status_code, message, data} becomes its data
    (an error envelope becomes {ok: False, error: message}); a lab reply passes through."""
    if isinstance(body, dict) and isinstance(body.get("status"), bool) and "status_code" in body:
        data = body.get("data") if isinstance(body.get("data"), dict) else {}
        return dict(data) if body["status"] else {"ok": False, "error": body.get("message"), **data}
    return body


# Cloudflare refuses Python's default User-Agent ("Python-urllib/3.x": error 1010, seen live on skillbrew.io), so
# every request names the agent.
USER_AGENT = f"SkillBrewProctorAgent/{version.VERSION} (+https://skillbrew.ai)"


def site_headers(url: str, env=None) -> dict:
    """Extra headers for a URL on a site that has them (SB_SITE_HEADERS from a named dev build of the app:
    [{"domains": [...], "headers": {...}}]); {} for any other host or a bad value."""
    raw = (os.environ if env is None else env).get("SB_SITE_HEADERS")
    if not raw:
        return {}
    try:
        sites = json.loads(raw)
        host = (urllib.parse.urlsplit(url).hostname or "").lower()
    except ValueError:
        return {}
    for site in sites if isinstance(sites, list) else []:
        domains = site.get("domains") if isinstance(site, dict) else None
        headers = site.get("headers") if isinstance(site, dict) else None
        if not isinstance(domains, list) or not isinstance(headers, dict):
            continue
        if any(isinstance(d, str) and (host == d or host.endswith("." + d)) for d in domains):
            return {str(k): str(v) for k, v in headers.items()}
    return {}


def fetch_sitting_status(ingest_url: str, sid: str, key: str | None = None) -> dict | None:
    """{state, final, ...} for a sitting, or None when it cannot be reached (or the transport is not acceptable)."""
    if check_ingest_url(ingest_url):
        return None
    url = status_url(ingest_url, sid)
    req = urllib.request.Request(url, headers={**site_headers(url), "User-Agent": USER_AGENT, **({KEY_HEADER: key} if key else {})}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            body = unwrap(json.loads(r.read() or b"{}"))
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
        self.archived: list[dict] = []  # unsent events of earlier sittings, each with its own server, id and key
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

    def archive(self, sid: str | None, key: str | None) -> None:
        """Caller holds `lock`. The sitting is over or replaced: its unsent events are kept for flush_archived()."""
        if self.outbox and sid:
            self.archived = [*self.archived, {"url": self.url, "sid": sid, "key": key, "events": self.outbox}][-MAX_ARCHIVED:]
        self.outbox = []

    def flush_archived(self) -> bool:
        """Sends what earlier sittings left. A server that fails does not hold up another. -> True when nothing is left."""
        with self._flush_lock:
            down = set()
            for box in list(self.archived):
                while box["events"] and box["url"] not in down:
                    batch = box["events"][:BATCH_SIZE]
                    ok, rejected, _ = self._post(box["url"], box["sid"], box["key"], batch)
                    if not ok and not rejected:
                        down.add(box["url"])
                        break
                    with self.lock:
                        del box["events"][:len(batch)]
            with self.lock:
                self.archived = [b for b in self.archived if b["events"]]
                return not self.archived

    def _post(self, url: str, sid: str, key: str | None, batch: list[dict]) -> tuple[bool, bool, dict | None]:
        """-> (saved, rejected for good, reply). Saved only when the server says ok: true: a sign-in page or a proxy
        answers 200 as well, and the events would be gone."""
        body = json.dumps({"source": "agent", "session_id": sid, "instance_id": self.instance_id,
                           "sent_at": dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z"), "events": batch}).encode()
        headers = {**site_headers(url), "User-Agent": USER_AGENT, "Content-Type": "application/json"}
        if key:
            headers[KEY_HEADER] = key  # unkeyed batches are stored but never counted
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                resp = unwrap(json.loads(r.read() or b"{}"))
        except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException) as e:
            self.failed += len(batch)
            # A ValueError from a bad header repr()s the header value (the agent key): log its type only.
            log.warning("ingest unreachable: %s", type(e).__name__ if isinstance(e, ValueError) else e)
            return False, isinstance(e, urllib.error.HTTPError) and e.code in (400, 413, 422), None
        if not isinstance(resp, dict) or resp.get("ok") is not True:
            self.failed += len(batch)
            log.warning("ingest did not confirm the batch")
            return False, False, None
        return True, False, resp

    def flush(self, current) -> dict | None:
        """Sends the oldest batch. `current()` -> (session_id, key), read under `lock`. Returns
        {"response": parsed body or None, "keyed": bool} after a request completed with HTTP 200, else None."""
        with self._flush_lock:
            with self.lock:
                sid, key = current()
                if not self.outbox or not sid or not self.url:
                    return None
                batch = self.outbox[:BATCH_SIZE]
                url = self.url  # with its sitting and key: another sitting may belong to another server
            err = self.transport_error()
            if err:
                if not self._refused_logged:
                    self._refused_logged = True
                    log.error("not sending to the ingest URL: %s", err)
                return None
            ok, rejected, resp = self._post(url, sid, key, batch)
            with self.lock:
                # A batch the server will never accept goes too: it must not block every later one.
                if (ok or rejected) and current()[0] == sid and self.url == url:
                    del self.outbox[:len(batch)]
                if ok:
                    self.sent += len(batch)
            if not ok:
                return None
            return {"response": resp, "keyed": bool(key), "target": (sid, url)}
