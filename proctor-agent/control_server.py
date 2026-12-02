"""The agent's local control API on 127.0.0.1 (the test page talks to it).

GET  /status        anyone on this machine whose Host is loopback (read-only; also keeps the focus guard alive)
GET  /health        anyone on this machine whose Host is loopback: {ok, version, managed, platform} (read-only)
POST /uninstall     allowed Origin; no key: the agent decides (managed install AND its sitting is final per a fresh
                    ingest check, or no sitting and idle). 200 {ok, scheduled} then it removes itself; else 409 {ok:false, reason}
POST /session       bind to a sitting: {"session_id", "key"}
POST /guard         {"enabled": bool, "marker"?}      requires the sitting key
POST /guard/pull    bring the test browser forward      requires the sitting key
POST /tabs          embedded only (browser_tabs.py): list the test browser's tabs, close one, bring the test tab back
POST /browser       {"action": "check"|"close", "marker"?}; "close" requires a bound sitting and its key

Who may call:
- Every POST needs an Origin on the allowlist (AGENT_ALLOWED_ORIGINS, exact origins; default the production app and the
  developer app's dev port), plus the SkillBrew Chrome extension: chrome-extension://<id> for every id in EXTENSION_IDS
  and AGENT_EXTENSION_IDS. Browsers always send Origin on these cross-origin requests, so a page on another site is
  refused, and the Host check below stops DNS rebinding.
- A local process can forge any Origin, so every state-changing POST also needs the sitting's agent key, sent as
  X-SB-Client-Key (the same header and value the agent sends to the ingest service). /session may bind a new sitting
  without it only while the current binding is stale (nothing bound, no key, sitting over, or the server has not seen
  the page heartbeat lately); replacing a live keyed binding needs the current key.
"""
from __future__ import annotations

import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler

import browser_tabs
import focus_guard
import probes
from focus_guard import SWEEP_BROWSERS, page_marker
from ingest_client import check_ingest_url
from sitting import keys_equal

HOST_RE = re.compile(r"^(localhost|127\.0\.0\.1)(:\d{1,5})?$", re.I)  # DNS-rebinding guard: only loopback names address this server
KEY_HEADER = "X-SB-Client-Key"
ORIGINS_ENV = "AGENT_ALLOWED_ORIGINS"
DEFAULT_ALLOWED_ORIGINS = ("https://app.skillbrew.ai", "http://localhost:3001", "http://127.0.0.1:3001")
ORIGIN_SHAPE = re.compile(r"^https?://[a-z0-9.-]+(:\d{1,5})?$")
# TODO(release): put the Chrome Web Store id of the SkillBrew extension here once it is published (32 letters a-p,
# shown on chrome://extensions and in the store URL). Until then set AGENT_EXTENSION_IDS="<id>[,<id>...]" in the agent's
# environment (an unpacked developer build has its own id, also on chrome://extensions). These ids are added to the
# Origin allowlist as chrome-extension://<id> whatever AGENT_ALLOWED_ORIGINS says.
EXTENSION_IDS: list[str] = []
try:  # a release build may bake ids in at build time (packaging/build.py writes build_config.py from AGENT_EXTENSION_IDS)
    from build_config import EXTENSION_IDS as _BUILD_EXTENSION_IDS  # type: ignore[import-not-found]
    EXTENSION_IDS = [*EXTENSION_IDS, *_BUILD_EXTENSION_IDS]
except ImportError:
    pass
EXTENSION_IDS_ENV = "AGENT_EXTENSION_IDS"
EXTENSION_ID_RE = re.compile(r"^[a-p]{32}$")
REQUEST_TIMEOUT_S = 5.0  # a client that opens a connection and sends nothing (or a short body) is dropped after this
MAX_BODY = 4096


def allowed_origins(environ=None) -> frozenset:
    """Exact origins allowed to call the agent. AGENT_ALLOWED_ORIGINS="https://a.example,http://localhost:3000" replaces
    the default; malformed entries are ignored."""
    environ = os.environ if environ is None else environ
    raw = environ.get(ORIGINS_ENV)
    items = [o.strip().lower() for o in raw.split(",")] if raw else list(DEFAULT_ALLOWED_ORIGINS)
    web = {o for o in items if ORIGIN_SHAPE.fullmatch(o)}
    return frozenset(web | {f"chrome-extension://{i}" for i in extension_ids(environ)})


def extension_ids(environ=None) -> list[str]:
    """The SkillBrew extension ids whose chrome-extension:// origin may call the agent: EXTENSION_IDS plus
    AGENT_EXTENSION_IDS (comma-separated). Anything that is not a well-formed extension id is ignored."""
    environ = os.environ if environ is None else environ
    extra = [i.strip().lower() for i in (environ.get(EXTENSION_IDS_ENV) or "").split(",")]
    return sorted({i for i in [*EXTENSION_IDS, *extra] if EXTENSION_ID_RE.fullmatch(i)})


APP_SECRET_HEADER = "X-SB-App-Secret"
APP_SECRET_RE = re.compile(r"^[A-Za-z0-9_-]{32,128}$")


def make_handler(agent, precheck, origins=None, app_secret=None):
    """`agent` is the Agent; `precheck(origin, close, marker)` runs the browser pre-check. /health and /uninstall use
    agent.health(), agent.uninstall_decision() -> (ok, reason, record) and agent.schedule_uninstall(record, reason)."""
    # app_secret: embedded in the desktop app. Every request, reads included, must carry it (the app made it and passed it
    # on stdin). It replaces the Origin and sitting-key checks; no web page gets CORS access to this server.
    if app_secret is not None:
        origins = frozenset()
    origins = allowed_origins() if origins is None else frozenset(origins)

    class Handler(BaseHTTPRequestHandler):
        timeout = REQUEST_TIMEOUT_S  # socket timeout per connection (StreamRequestHandler applies it)

        def log_message(self, *a):  # quiet
            pass

        def _secret_ok(self) -> bool:
            if app_secret is None or keys_equal(app_secret, self.headers.get(APP_SECRET_HEADER)):
                return True
            self._json(401, {"ok": False, "error": "not allowed"})
            return False

        def _origin_ok(self) -> bool:
            if app_secret is not None:
                return True
            return self.headers.get("Origin", "") in origins

        def _cors(self):
            origin = self.headers.get("Origin", "")
            if origin in origins:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", f"Content-Type, {KEY_HEADER}")
                # Chrome's Private Network Access preflight for a public page calling localhost.
                self.send_header("Access-Control-Allow-Private-Network", "true")

        def _json(self, status: int, obj: dict):
            body = json.dumps(obj).encode()
            self.send_response(status)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _host_ok(self) -> bool:
            # A page on another site can reach 127.0.0.1 through DNS rebinding (its hostname re-resolves to loopback) and then
            # reads /status as same-origin. The Host header still names the attacker's host, so refuse anything but loopback names.
            if HOST_RE.match(self.headers.get("Host", "")):
                return True
            self._json(403, {"ok": False, "error": "host not allowed"})
            return False

        def _key(self) -> str | None:
            return self.headers.get(KEY_HEADER)

        def _need_key(self) -> bool:
            """The request carries the bound sitting's key. Sends 401 / 409 and returns False otherwise."""
            if app_secret is not None:
                return True
            if not agent.session_id or not agent.source_key:
                self._json(409, {"ok": False, "error": "bind a session with its key first"})
                return False
            if not agent.sitting.key_ok(self._key()):
                self._json(401, {"ok": False, "error": f"{KEY_HEADER} must carry this sitting's agent key"})
                return False
            return True

        def do_OPTIONS(self):
            self.send_response(204)
            self._cors()
            self.end_headers()

        def do_GET(self):
            if not self._host_ok() or not self._secret_ok():
                return
            route = self.path.split("?")[0]
            if route == "/status":
                agent.guard.ping()  # the test page polls this; silence switches the focus guard off
                return self._json(200, agent.status())
            if route == "/health":
                return self._json(200, agent.health())
            return self._json(404, {"ok": False, "error": "not found"})

        def do_POST(self):
            # /tabs only exists for the app that started this agent.
            if self.path not in ("/session", "/guard", "/guard/pull", "/browser", "/uninstall", *(("/tabs",) if app_secret is not None else ())):
                return self._json(404, {"ok": False, "error": "not found"})
            if not self._host_ok() or not self._secret_ok():
                return
            if not self._origin_ok():
                return self._json(403, {"ok": False, "error": "origin not allowed"})
            try:
                n = max(0, min(int(self.headers.get("Content-Length", 0)), MAX_BODY))  # a negative length would read until the peer hangs up
                body = json.loads(self.rfile.read(n) or b"{}")
            except (ValueError, OSError):  # OSError: the socket timed out mid-body
                return self._json(400, {"ok": False, "error": "invalid JSON"})
            if not isinstance(body, dict):
                return self._json(400, {"ok": False, "error": "body must be a JSON object"})
            origin = self.headers.get("Origin")
            if app_secret is not None and (self.path in ("/browser", "/tabs") or (self.path == "/guard" and body.get("enabled"))):
                # The app names the test page's site: it decides which browser window is kept, so nothing runs without it.
                origin = body.get("origin")
                if not isinstance(origin, str) or not ORIGIN_SHAPE.fullmatch(origin):
                    return self._json(400, {"ok": False, "error": "origin must be the test page's site"})
            if self.path == "/uninstall":
                # No key: anyone allowed to ask may ask, the agent decides from its install record and a fresh ingest check.
                ok, reason, rec = agent.uninstall_decision()
                if not ok:
                    return self._json(409, {"ok": False, "reason": reason})
                self._json(200, {"ok": True, "scheduled": True, "reason": reason})
                try:
                    self.wfile.flush()
                except OSError:
                    pass
                agent.schedule_uninstall(rec, reason)
                return None
            if self.path == "/tabs":
                marker = page_marker(body)
                if not marker:
                    return self._json(400, {"ok": False, "error": "marker must be the test page's"})
                browser = agent.test_browser or agent.guard.browser or "Google Chrome"
                path = agent.guard.path_of(browser)
                if path is None and probes.SYSTEM == "Darwin":
                    copy = focus_guard.find_copy(browser, marker, front=focus_guard.frontmost_copy())
                    path = copy and copy["path"]
                return self._json(200, browser_tabs.list_tabs(browser, marker, path) if body.get("action") == "list"
                                  else browser_tabs.act(browser, origin, body, path))
            if self.path == "/browser":
                close = body.get("action") == "close"
                if close and not self._need_key():
                    return None
                result = precheck(origin, close=close, marker=page_marker(body))
                if result.get("browser") in SWEEP_BROWSERS and result.get("status") in ("clean", "dirty"):
                    agent.test_browser = result["browser"]  # it has the test window
                if close:
                    agent.event("browser_precheck_closed", {"status": result.get("status")})
                return self._json(200, result)
            if self.path == "/guard/pull":
                if not self._need_key():
                    return None
                return self._json(200, {"ok": True, "pulled": agent.guard.pull()})
            if self.path == "/guard":
                if not self._need_key():
                    return None
                if body.get("enabled"):
                    return self._json(200, {"ok": True, **agent.guard.enable(origin=origin, marker=page_marker(body))})
                return self._json(200, {"ok": True, **agent.guard.disable()})
            sid, key = str(body.get("session_id", "")), body.get("key")
            if not agent.sitting.valid(sid, key):
                return self._json(400, {"ok": False, "error": "session_id must match ^[\\w-]{1,64}$ and key (optional) ^[A-Za-z0-9._~+/=-]{1,128}$"})
            same = sid == agent.session_id and (key is None or agent.sitting.key_ok(key))
            if app_secret is None and not same and not agent.sitting.binding_stale() and not agent.sitting.key_ok(self._key()):
                return self._json(409, {"ok": False, "error": f"bound to a live sitting: send its key in {KEY_HEADER} to replace the binding"})
            if app_secret is None:
                agent.bind(sid, key)
            else:
                ingest_url = body.get("ingest_url")
                if not isinstance(ingest_url, str) or check_ingest_url(ingest_url):
                    return self._json(400, {"ok": False, "error": "ingest_url must be the https:// server of this sitting"})
                agent.bind(sid, key, ingest_url)
            threading.Thread(target=agent.tick, daemon=True).start()
            return self._json(200, agent.status())

    return Handler

