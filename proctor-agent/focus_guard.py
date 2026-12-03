"""Focus guard and browser hygiene for a running test (macOS focus return; window / tab sweep on every OS).

While a test runs the guard keeps the test browser in front (macOS) and periodically closes other browser windows and
off-site tabs. It never traps a candidate: it releases itself when the test page stops checking in and the server no
longer sees the page heartbeat, and it stands aside while the candidate is in System Settings granting the permission
the sweep needs.
"""
from __future__ import annotations

import logging
import re
import threading
import time
from functools import partial
from urllib.parse import urlsplit

import browser_hygiene
import probes

log = logging.getLogger("proctor-agent")


# Apps that may legitimately take the front for a moment (password / unlock prompts, screen lock).
GUARD_SYSTEM_APPS = {"loginwindow", "SecurityAgent", "ScreenSaverEngine", "coreautha", "UserNotificationCenter"}
# Sweep states in which the candidate has to leave the browser to fix a permission (Automation for the browser). The
# server holds the sitting meanwhile (browser_sweep_failed), so the guard pauses focus-return instead of fighting the
# recovery, and does not report the trip to System Settings.
PERMISSION_RECOVERY_STATES = {"not_authorized"}
RECOVERY_APPS = {"System Settings", "System Preferences"}
RECOVERY_GRACE_S = 30.0  # after the permission is granted, System Settings may stay in front this long without a pull
# The guard looks at the front app every GUARD_IDLE_SLICES * GUARD_INTERVAL_S (1 s) while all is well, and every
# GUARD_INTERVAL_S for GUARD_FAST_FOR_S after the front app changes, the guard pulls the browser back or the page asks
# it to: a candidate tabbing away is brought back as quickly as before, a quiet test costs a quarter of the work.
GUARD_INTERVAL_S = 0.25
GUARD_IDLE_SLICES = 4
GUARD_FAST_FOR_S = 5.0
GUARD_PING_TIMEOUT_S = 30.0  # no status poll from the test page for this long -> fall back to the server signal below
GUARD_SERVER_GRACE_S = 20.0  # ...and only switch off if the server has not confirmed the sitting active this recently
GUARD_EVENT_MIN_GAP_S = 2.0


# lsappinfo ASN -> {name, pid, path} of the app it names. An ASN is never given to another app within a login session,
# so an app's details are asked for once per launch and every later look at the front app is one `lsappinfo front`.
_FRONT_CACHE: dict[str, dict] = {}
_FRONT_CACHE_MAX = 64


def front_info() -> dict | None:
    """{name, pid, path} of the app in front (macOS, no permission needed; pid / path None when not known). None when
    unknown or unsupported. One process per call once the app in front has been seen."""
    if probes.SYSTEM != "Darwin":
        return None
    asn, _ = probes.run(["lsappinfo", "front"], timeout=2)
    asn = asn.strip()
    if not asn:
        return None
    hit = _FRONT_CACHE.get(asn)  # one read: another thread may clear the cache between a check and a read
    if hit:
        return dict(hit)
    out, _ = probes.run(["lsappinfo", "info", "-only", "name,bundlepath,pid", asn], timeout=2)
    name, path, pid = (re.search(p, out) for p in (r'"LSDisplayName"="([^"]*)"', r'"LSBundlePath"="([^"]*)"', r'"pid"=(\d+)'))
    if not name:
        return None
    info = {"name": name.group(1), "pid": int(pid.group(1)) if pid else None, "path": path.group(1) if path else None}
    if info["pid"] is not None:  # a complete answer (an app still launching may not have one yet)
        if len(_FRONT_CACHE) >= _FRONT_CACHE_MAX:
            _FRONT_CACHE.clear()
        _FRONT_CACHE[asn] = dict(info)
    return info


def _as_copy(info: dict | None) -> dict | None:
    return {"name": info["name"], "pid": info["pid"], "path": info["path"]} if info and info["pid"] is not None and info["path"] else None


def frontmost_app() -> str | None:
    """Name of the frontmost app (macOS, no permission needed). None when unknown or unsupported."""
    info = front_info()
    return info["name"] if info else None


def frontmost_copy() -> dict | None:
    """{name, pid, path} of the app in front. Two copies of a browser can have the same name."""
    return _as_copy(front_info())


def running_copies(name: str) -> list[dict]:
    """The main process of every running copy of this app (macOS)."""
    out, err = probes.run(["ps", "-axo", "pid=,comm="], timeout=3)
    found = re.findall(rf"^\s*(\d+)\s+(/.*\.app)/Contents/MacOS/{re.escape(name)}\s*$", out, re.M) if not err else []
    return [{"name": name, "pid": int(pid), "path": path} for pid, path in found]


def find_copy(name: str, marker: str | None = None, known: dict | None = None, front: dict | None = None) -> dict | None:
    """Which running copy has the test: the only one, else the one with the test tab, else the one known before, else
    the one in front. None: cannot tell."""
    copies = running_copies(name)
    if len(copies) <= 1:
        return copies[0] if copies else None
    paths = {c["path"] for c in copies}
    if marker and len(paths) > 1:
        import browser_tabs  # it imports this module
        with_test = [p for p in sorted(paths) if any(t["test"] for w in browser_tabs.list_tabs(name, marker, path=p).get("windows", []) for t in w["tabs"])]
        if len(with_test) == 1:
            copies = [c for c in copies if c["path"] == with_test[0]]
    if len(copies) == 1:
        return copies[0]
    return next((c for c in (known, front) if c in copies), None)


def script_target(name: str, path: str | None) -> tuple[str | None, str | None]:
    """-> (what AppleScript's `application "..."` gets, error). By name, macOS picks any of several copies."""
    if path is None:
        return (None, "several_copies") if len({c["path"] for c in running_copies(name)}) > 1 else (name, None)
    ok = path.startswith("/") and path.endswith(".app") and path.isprintable() and not set('"\\') & set(path)
    return (path, None) if ok else (None, "bad path")


def activate_app(name: str, copy: dict | None = None) -> bool:
    """Brings a running copy forward. `open` would start a browser that is not running (seen live: another copy of it),
    so it only gets the path of one that is."""
    copies = running_copies(name)
    if copy is not None:
        copies = [c for c in copies if c == copy]
    paths = {c["path"] for c in copies}
    if len(paths) != 1:
        return False
    _, err = probes.run(["open", "-a", paths.pop()], timeout=3)
    return err is None


# Chromium browsers that share Chrome's AppleScript dictionary (windows / tabs / URL / close).
SWEEP_BROWSERS = {"Google Chrome", "Google Chrome Beta", "Google Chrome Canary", "Chromium", "Brave Browser", "Microsoft Edge"}
SWEEP_INTERVAL_S = 2.0
# Embedded, the app already reads the test browser's windows and tabs several times a second (browser_tabs) and closes
# what is new: this sweep is the fallback (and finds other browsers), so it runs less often.
EMBEDDED_SWEEP_INTERVAL_S = 5.0
# Closes every window but the test window and every tab of the test window that is not on the test origin or a
# SkillBrew page (https://skillbrew.ai, https://skillbrew.io and their subdomains). Unlike
# the extension (which only sees its own Chrome profile), Chrome's AppleScript sees the windows of every open profile
# and incognito, so a ChatGPT window left open in another profile is closed too. The test window is the first window,
# front to back, whose active tab is on the test origin, else the first with any tab on it. Never launches the browser. A second argument "check" only
# counts. Prints "<windows>,<tabs>" then one URL per line of what is (or would be) closed, "none" (browser not
# running) or "nokeep" (no window on the test origin: nothing is closed).
SWEEP_SCRIPT = """
on hostOf(u)
  if u does not start with "https://" or (length of u) < 9 then return ""
  set h to text 9 thru -1 of u
  set saved to AppleScript's text item delimiters
  repeat with d in {"/", "?", "#"}
    set AppleScript's text item delimiters to (contents of d)
    set h to text item 1 of h
  end repeat
  -- user:pass@host: the host is after the last "@"; then drop the port
  set AppleScript's text item delimiters to "@"
  set h to last text item of h
  set AppleScript's text item delimiters to ":"
  set h to text item 1 of h
  set AppleScript's text item delimiters to saved
  return h
end hostOf

on allowedTab(u, o)
  if u is o or u starts with (o & "/") then return true
  set h to my hostOf(u)
  return h is "skillbrew.ai" or h ends with ".skillbrew.ai" or h is "skillbrew.io" or h ends with ".skillbrew.io"
end allowedTab

on run argv
  set o to item 1 of argv
  set dry to (count of argv) > 1 and item 2 of argv is "check"
  if not (application "%(app)s" is running) then return "none"
  set cw to 0
  set ct to 0
  set urls to {}
  tell application "%(app)s"
    set keepId to missing value
    repeat with w in windows
      set u to URL of active tab of w
      if u is o or u starts with (o & "/") then
        set keepId to id of w
        exit repeat
      end if
    end repeat
    -- The test tab may be behind another of its window's tabs (the extension's calibration page, for one).
    if keepId is missing value then
      repeat with w in windows
        repeat with t in tabs of w
          set u to URL of t
          if u is o or u starts with (o & "/") then
            set keepId to id of w
            exit repeat
          end if
        end repeat
        if keepId is not missing value then exit repeat
      end repeat
    end if
    if keepId is missing value then return "nokeep"
    -- By id, not "repeat with w in every window": that re-indexes the live list, so each close skipped the next item.
    set otherIds to id of every window whose id is not keepId
    repeat with wid in otherIds
      set wid to contents of wid
      set urls to urls & (URL of every tab of window id wid)
      if not dry then close window id wid
      set cw to cw + 1
    end repeat
    set tabIds to id of every tab of window id keepId
    repeat with tid in tabIds
      set tid to contents of tid
      set u to URL of tab id tid of window id keepId
      if not (my allowedTab(u, o)) then
        set end of urls to u
        if not dry then close tab id tid of window id keepId
        set ct to ct + 1
      end if
    end repeat
  end tell
  set AppleScript's text item delimiters to linefeed
  return (cw as text) & "," & (ct as text) & linefeed & (urls as text)
end run
"""


def _host_label(url: str) -> str:
    parts = urlsplit(url)
    return parts.hostname or parts.netloc or parts.scheme or url[:40]


def sweep_browser(app: str, origin: str, dry: bool = False, path: str | None = None) -> dict:
    """Close the browser's other windows (all profiles) and the test window's off-origin tabs; with dry=True only
    count them. macOS only; the first run asks the user once to let the agent control the browser (Automation), no
    Accessibility permission needed."""
    if probes.SYSTEM != "Darwin" or app not in SWEEP_BROWSERS:
        return {"ok": False, "error": "unsupported"}
    target, err = script_target(app, path)
    if err:
        return {"ok": False, "error": err}
    out, err = probes.run(["osascript", "-e", SWEEP_SCRIPT % {"app": target}, origin, *(["check"] if dry else [])], timeout=8 if dry else 30)
    if err:
        # -1743: the user declined (or has not yet answered) "allow the agent to control <browser>".
        return {"ok": False, "error": "not_authorized" if "-1743" in err else err[:120]}
    lines = out.strip().splitlines()
    head = lines[0].strip() if lines else ""
    if head in ("none", "nokeep"):
        return {"ok": True, "windows": 0, "tabs": 0, "hosts": [], "note": head}
    m = re.fullmatch(r"(\d+),(\d+)", head)
    if not m:
        return {"ok": False, "error": "bad output"}
    hosts = list(dict.fromkeys(_host_label(u.strip()) for u in lines[1:] if u.strip()))[:30]
    return {"ok": True, "windows": int(m.group(1)), "tabs": int(m.group(2)), "hosts": hosts}


def browser_precheck(origin: str, close: bool, marker: str | None = None, front=frontmost_app, sweep=None) -> dict:
    """Before a test starts: are other browser windows (any profile, incognito), non-SkillBrew tabs or other browsers
    open? With close=True they are closed first. The page asking is in the browser, which is normally the front app.
    Every OS: macOS by AppleScript, Windows / Linux by window (the test window's title carries `marker`)."""
    app = front()
    if probes.SYSTEM == "Darwin" and app and browser_hygiene.browser_of(app) and app not in SWEEP_BROWSERS:
        return {"ok": True, "status": "unsupported_browser", "browser": app}
    browser = app if app in SWEEP_BROWSERS else "Google Chrome"
    if sweep is None:
        copy = find_copy(browser, marker, front=frontmost_copy()) if probes.SYSTEM == "Darwin" else None
        mac_sweep = partial(sweep_browser, path=copy and copy["path"])
        sweep = lambda b, o, dry=False: browser_hygiene.sweep(b, o, marker, dry, mac_sweep=mac_sweep)  # noqa: E731
    if close:
        sweep(browser, origin)
    r = sweep(browser, origin, dry=True)
    base = {"ok": True, "browser": r.get("browser") or browser}
    if not r.get("ok"):
        err = r.get("error")
        status = {"not_authorized": "not_authorized", "wayland": "wayland", "unsupported": "unsupported_browser"}.get(err, "error")
        return {**base, "status": status, "error": err}
    if r.get("note"):
        return {**base, "status": r["note"]}
    others = r.get("other_browsers") or []
    dirty = r["windows"] or r["tabs"] or others
    return {**base, "status": "dirty" if dirty else "clean", "windows": r["windows"], "tabs": r["tabs"], "hosts": r["hosts"],
            "other_browsers": others}


def page_marker(body: dict) -> str | None:
    """The marker the test page carries in its title (how Windows / Linux tell the test window from the others)."""
    m = body.get("marker")
    return m if isinstance(m, str) and browser_hygiene.MARKER_RE.fullmatch(m) else None


class FocusGuard:
    """Keeps the test browser in front while a test runs: macOS cannot stop Cmd+Tab / the Dock reaching another app,
    but the moment one does, the guard brings the browser straight back and reports it. The app it protects is the
    one in front when the test page enables the guard (the page is in that browser). It switches itself off when the
    page stops checking in and the server no longer sees the page's heartbeat, so a crashed tab can never trap the user."""

    def __init__(self, agent, front=frontmost_app, activate=activate_app, clock=time.monotonic, sweep=None, embedded=False):
        # Embedded in the desktop app: the app runs in the background, the test runs in the candidate's browser.
        self.embedded = embedded
        self._others_seen = False
        self.agent, self.front, self.activate, self.clock = agent, front, activate, clock
        # Closing other windows / browsers runs on every OS; bringing the browser back to the front is macOS only.
        self.sweep_fn = sweep or (lambda b, o, dry=False: browser_hygiene.sweep(b, o, self.marker, dry, mac_sweep=partial(sweep_browser, path=self.path_of(b))))
        self.copy_in_front = frontmost_copy if front is frontmost_app else (lambda: None)
        self.copy: dict | None = None  # the test browser's process: {name, pid, path}
        self.enabled = False
        self.focus = False
        self.browser: str | None = None
        self.origin: str | None = None
        self.marker: str | None = None
        self.last_sweep = -1e9
        self.sweep_status: str | None = None  # None (not run) | "ok" | "not_authorized" | "unsupported" | an error
        self.last_ping = 0.0
        self.returns = 0
        self._paused = False
        self._recovered_at = -1e9
        self.interval = GUARD_INTERVAL_S
        self.idle_slices = GUARD_IDLE_SLICES
        self.sweep_interval = EMBEDDED_SWEEP_INTERVAL_S if embedded else SWEEP_INTERVAL_S
        self._fast_until = -1e9
        self._last_front: str | None = None
        self._last_event: dict[str, float] = {}
        self._lock = threading.Lock()

    def path_of(self, browser: str | None) -> str | None:
        return self.copy["path"] if self.copy and self.copy["name"] == browser else None

    def hurry(self):
        """Look at the front app every GUARD_INTERVAL_S for the next GUARD_FAST_FOR_S."""
        self._fast_until = self.clock() + GUARD_FAST_FOR_S

    def fast(self) -> bool:
        return self.enabled and self.focus and self.clock() < self._fast_until

    def bring_back(self):
        self.hurry()
        if self.copy:
            self.activate(self.browser, self.copy)
        else:
            self.activate(self.browser)
        self.returns += 1

    def supported(self) -> bool:
        return probes.SYSTEM == "Darwin"

    def enable(self, browser: str | None = None, origin: str | None = None, marker: str | None = None) -> dict:
        with self._lock:
            front = browser or self.front()
            if self.embedded and not (front and browser_hygiene.browser_of(front)):
                front = None  # the app's own window may be in front: it is not the test browser
            self.browser = front or "Google Chrome"
            in_front = self.copy_in_front()
            if in_front or self.copy:
                self.copy = find_copy(self.browser, marker, known=self.copy, front=in_front)
            self.origin = origin
            self.marker = marker
            self.enabled = True
            self.focus = self.supported()
            self.last_ping = self.clock()
            self.returns = 0
            self.sweep_status = None
            self._paused = False
            self._last_front = None
            self.hurry()
        self.agent.sitting_active_at = self.clock()
        self.agent.event("focus_guard_on" if self.focus else "focus_guard_unsupported", {"browser": self.browser, "os": probes.SYSTEM})
        self.sweep(at_start=True)
        return self.state()

    def sweep(self, at_start: bool = False):
        """Close the browser's other windows (every profile) and the test window's off-origin tabs. At the start this
        is housekeeping; during the test a window or tab that had to be closed is reported (flagged)."""
        self.last_sweep = self.clock()
        if not self.origin or self.sweep_status == "unsupported":
            return
        # A declined permission is retried every sweep (osascript fails fast and macOS does not ask again): the server
        # holds the sitting meanwhile, and once the candidate allows it in System Settings the sweep succeeds and the
        # hold lifts.
        if self.embedded and not at_start:
            # The app sees a new tab or window within a second, closes it and counts it (browser_tabs). Closed here first,
            # it would not count. This is the fallback: only what is still there at the next sweep is closed.
            r = self.sweep_fn(self.browser, self.origin, dry=True)
            found = bool(r.get("ok") and (r.get("windows") or r.get("tabs") or r.get("other_browsers")))
            again, self._others_seen = found and self._others_seen, found
            if again:
                self._others_seen = False
                r = self.sweep_fn(self.browser, self.origin)
            elif found:
                r = {"ok": True}
        else:
            r = self.sweep_fn(self.browser, self.origin)
        status = "ok" if r.get("ok") else r.get("error", "error")
        if status != "ok" and status != self.sweep_status:
            self.agent.event("browser_sweep_failed", {"browser": self.browser, "error": status,
                                                      **({"flagged": True, "severity": "high"} if status == "not_authorized" else {})})
        elif status == "ok" and self.sweep_status not in (None, "ok"):
            self.agent.event("browser_sweep_ok", {"browser": self.browser, "after": self.sweep_status})
        self.sweep_status = status
        if r.get("ok") and (r.get("windows") or r.get("tabs") or r.get("other_browsers")):
            payload = {"windows": r["windows"], "tabs": r["tabs"], "other_browsers": r.get("other_browsers") or [],
                       "at": "start" if at_start else "during"}
            if not at_start:
                payload.update(flagged=True, severity="medium")
            self.agent.event("browser_others_closed", payload)

    def disable(self, reason: str = "test_page") -> dict:
        with self._lock:
            was = self.enabled
            self.enabled = False
        if was:
            self.agent.event("focus_guard_off", {"reason": reason, "returns": self.returns})
            # The test is over (or its page is gone): stop reporting into that sitting. The next test page binds again.
            self.agent.unbind()
        return self.state()

    def ping(self):
        self.last_ping = self.clock()

    def pull(self) -> bool:
        """The test page just lost focus (it sees Spotlight, panels and Mission Control, which leave the browser
        as the front app): bring the browser forward now instead of waiting for the next tick."""
        if not self.enabled or not self.focus or not self.browser or self.recovering():
            return False
        self.last_ping = self.clock()
        self.bring_back()  # also looks again sooner
        return True

    def recovering(self) -> bool:
        """The candidate must leave the browser to grant a permission: focus-return is paused."""
        return self.sweep_status in PERMISSION_RECOVERY_STATES

    def state(self) -> dict:
        return {"enabled": self.enabled, "supported": self.supported(), "focus": self.focus, "browser": self.browser, "returns": self.returns,
                "sweep": self.sweep_status, "paused": self.recovering()}

    def tick(self):
        if not self.enabled:
            return
        # The guard stays on while the TEST PAGE is alive: it polls /status (last_ping), or the server still receives
        # its lockdown heartbeat (agent.sitting_active_at, refreshed only from the page-originated state the server
        # returns, never from the agent's own heartbeat). When both are silent (a crashed tab, a closed window, a lost
        # connection) the guard releases, so a candidate is never trapped.
        page_silent = self.clock() - self.last_ping > GUARD_PING_TIMEOUT_S
        server_active_recently = self.clock() - self.agent.sitting_active_at <= GUARD_SERVER_GRACE_S
        if page_silent and not server_active_recently:
            self.disable("test_over_or_lost")
            return
        if self.clock() - self.last_sweep >= self.sweep_interval:
            self.sweep()
        if not self.focus:
            return
        if self.recovering():
            if not self._paused:
                self._paused = True
                self.agent.event("focus_guard_paused", {"reason": "permission_recovery", "sweep": self.sweep_status, "flagged": False, "severity": "info"})
            return
        if self._paused:
            self._paused = False
            self._recovered_at = self.clock()
            self.agent.event("focus_guard_resumed", {"flagged": False, "severity": "info"})
        app, copy_in_front = self._front_now()
        if app != self._last_front:
            self._last_front = app
            self.hurry()
        if not app or app in GUARD_SYSTEM_APPS:
            return
        if app == self.browser:
            other = self.copy and copy_in_front()
            if not other or other["name"] != app or other["pid"] == self.copy["pid"]:
                return  # the test browser, not another copy with the same name
        if app in RECOVERY_APPS and self.clock() - self._recovered_at < RECOVERY_GRACE_S:
            return  # the candidate is closing the settings window they just used to grant the permission
        self.bring_back()
        now = self.clock()
        if now - self._last_event.get(app, -1e9) >= GUARD_EVENT_MIN_GAP_S:
            self._last_event[app] = now
            self.agent.event("focus_guard_returned", {"app": app, "returns": self.returns, "flagged": True, "severity": "medium"})

    def _front_now(self):
        """-> (name of the app in front, () -> its {name, pid, path}). The real lookup is one call for both."""
        if self.front is frontmost_app and self.copy_in_front is frontmost_copy:
            info = front_info()
            return (info["name"] if info else None), (lambda: _as_copy(info))
        return self.front(), self.copy_in_front

    def run(self, stop: threading.Event):
        while not stop.is_set():
            try:
                self.tick()
            except Exception:  # noqa: BLE001 - the guard must never crash the agent
                log.exception("focus guard tick failed")
            # Wait in slices (no process is started for one) so a pull or a new test speeds the next look up at once.
            for _ in range(max(1, self.idle_slices)):
                if stop.wait(self.interval) or self.fast():
                    break
