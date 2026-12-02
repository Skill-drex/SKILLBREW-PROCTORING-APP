"""Only the test window may be open during a proctored sitting.

Every other browser window (any browser, any profile, incognito, minimised, on another virtual desktop) is found
through the operating system and closed, and every other browser is quit:

- macOS: the test browser's own windows and tabs through its AppleScript dictionary (agent.sweep_browser, which also
  closes the test window's off-site tabs); other browsers are asked to quit.
- Windows: every visible top-level window (EnumWindows) whose process is a browser; WM_CLOSE closes it.
- Linux (X11): every client window (_NET_CLIENT_LIST) whose _NET_WM_PID is a browser; _NET_CLOSE_WINDOW closes it.
  Under Wayland, windows of Wayland-native apps are invisible to X11: other browsers are then found by process and
  terminated, and a test browser that is not visible at all is reported ("wayland") so the page can block.

On Windows / Linux the test window is the one whose title carries the marker the test page puts in its title (window
titles are the page title); off-site tabs inside it are closed by the extension when the lockdown starts.
"""

from __future__ import annotations

import os
import re
import signal
import subprocess

import probes

# Executable name (lower case, no ".exe") -> browser name. The AppleScript app name on macOS is process_name(path).
BROWSERS = {
    "google chrome": "Google Chrome", "chrome": "Google Chrome", "google-chrome": "Google Chrome",
    "google chrome beta": "Google Chrome Beta", "google chrome canary": "Google Chrome Canary", "google chrome dev": "Google Chrome Dev",
    "chromium": "Chromium", "chromium-browser": "Chromium", "thorium": "Thorium",
    "msedge": "Microsoft Edge", "microsoft edge": "Microsoft Edge", "microsoft-edge": "Microsoft Edge",
    "brave": "Brave Browser", "brave browser": "Brave Browser", "brave-browser": "Brave Browser",
    "firefox": "Firefox", "firefox-bin": "Firefox", "firefox-esr": "Firefox", "librewolf": "LibreWolf", "waterfox": "Waterfox",
    "floorp": "Floorp", "zen": "Zen", "seamonkey": "SeaMonkey", "palemoon": "Pale Moon",
    "safari": "Safari", "orion": "Orion", "duckduckgo": "DuckDuckGo", "arc": "Arc", "sidekick": "Sidekick",
    "opera": "Opera", "opera_gx": "Opera GX", "vivaldi": "Vivaldi", "vivaldi-bin": "Vivaldi", "iexplore": "Internet Explorer",
    "epiphany": "GNOME Web", "falkon": "Falkon", "konqueror": "Konqueror", "qutebrowser": "qutebrowser", "midori": "Midori",
}
MARKER_RE = re.compile(r"^[A-Za-z0-9-]{6,40}$")


def browser_of(path_or_name: str) -> str | None:
    exe = (path_or_name or "").replace("\\", "/").split("/")[-1]
    return BROWSERS.get(re.sub(r"\.exe$", "", exe, flags=re.I).strip().lower())


def plan(windows: list[dict], marker: str) -> dict:
    """Pure: which browser windows to keep (title carries the marker) and close. windows = [{id, title, exe}]."""
    wins = [w for w in windows if browser_of(w.get("exe", ""))]
    keep = [w for w in wins if marker and marker in (w.get("title") or "")]
    if not keep:
        return {"keep": [], "close": [], "browser": None}
    test = browser_of(keep[0]["exe"])
    close = [w for w in wins if w not in keep]
    return {"keep": keep, "close": close, "browser": test,
            "windows": sum(1 for w in close if browser_of(w["exe"]) == test),
            "other_browsers": sorted({browser_of(w["exe"]) for w in close} - {test})}


# ---------------------------------------------------------------- other browsers, by process
def other_browser_processes(procs: list[dict], test: str | None) -> dict[str, list[int]]:
    """{browser name: [pid]} of running browsers other than the test browser. macOS counts only an app's main
    executable (".app/Contents/MacOS/<name>"), not its helpers."""
    found: dict[str, list[int]] = {}
    for p in procs:
        cmd = p.get("cmd") or ""
        if probes.SYSTEM == "Darwin" and not re.search(r"\.app/Contents/MacOS/[^/]+$", cmd):
            continue
        name = browser_of(cmd)
        if name and name != test:
            found.setdefault(name, []).append(p["pid"])
    return found


# The app name comes from another process's executable path (a .app directory name is free text), so it is never
# spliced into AppleScript source: the script is constant and the name arrives as data in argv. A name that is not a
# plain app name is not handed to AppleScript at all; that process is asked to stop by pid instead.
QUIT_SCRIPT = """on run argv
  set n to item 1 of argv
  if not (application n is running) then error "not running" number 1
  tell application n to quit
end run"""
APP_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,63}$")


def safe_app_name(app: str | None) -> str | None:
    """`app` when it is a plain application name (letters, digits, space and ._()+-), else None."""
    return app if app and APP_NAME_RE.fullmatch(app) else None


def quit_browser(name: str, pids: list[int], cmd_of: dict[int, str]) -> None:
    """Asks the browser to quit. macOS: AppleScript quit (the app saves its session), else SIGTERM; elsewhere SIGTERM
    (taskkill without /F on Windows, which sends WM_CLOSE)."""
    if probes.SYSTEM == "Darwin":
        app = safe_app_name(probes.process_name(cmd_of.get(pids[0], name)) if pids else name)
        if app:
            _, err = probes.run(["osascript", "-e", QUIT_SCRIPT, app], timeout=10)
            if not err:
                return
    for pid in pids:
        try:
            if probes.SYSTEM == "Windows":
                probes.run(["taskkill", "/PID", str(pid), "/T"], timeout=10)
            else:
                os.kill(pid, signal.SIGTERM)
        except (OSError, subprocess.SubprocessError):
            pass


# ---------------------------------------------------------------- Windows
def _win_api():  # pragma: no cover - needs Windows
    import ctypes
    from ctypes import wintypes
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.GetWindow.argtypes = [wintypes.HWND, ctypes.c_uint]
    user32.GetWindow.restype = wintypes.HWND
    user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.PostMessageW.argtypes = [wintypes.HWND, ctypes.c_uint, wintypes.WPARAM, wintypes.LPARAM]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    return ctypes, wintypes, user32, kernel32


def list_windows_windows() -> tuple[list[dict], str | None]:  # pragma: no cover - needs Windows
    """Visible, unowned, non-tool top-level windows with their title and process image. Cloaked windows (another
    virtual desktop) are included on purpose: a browser parked on another desktop is still open."""
    try:
        ctypes, wintypes, user32, kernel32 = _win_api()
    except (OSError, AttributeError) as e:
        return [], f"win32 unavailable: {e}"
    exe_cache: dict[int, str] = {}

    def exe_of(pid: int) -> str:
        if pid not in exe_cache:
            path = ""
            h = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            if h:
                buf = ctypes.create_unicode_buffer(1024)
                size = wintypes.DWORD(1024)
                if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                    path = buf.value
                kernel32.CloseHandle(h)
            exe_cache[pid] = path
        return exe_cache[pid]

    out: list[dict] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(hwnd, _):
        if not user32.IsWindowVisible(hwnd) or user32.GetWindow(hwnd, 4):  # GW_OWNER
            return True
        if user32.GetWindowLongW(hwnd, -20) & 0x80:  # GWL_EXSTYLE & WS_EX_TOOLWINDOW
            return True
        n = user32.GetWindowTextLengthW(hwnd)
        buf = ctypes.create_unicode_buffer(n + 1)
        user32.GetWindowTextW(hwnd, buf, n + 1)
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        out.append({"id": int(hwnd), "title": buf.value, "exe": exe_of(pid.value), "pid": pid.value})
        return True

    user32.EnumWindows(each, 0)
    return out, None


def close_window_windows(w: dict) -> None:  # pragma: no cover - needs Windows
    _, _, user32, _ = _win_api()
    user32.PostMessageW(w["id"], 0x0010, 0, 0)  # WM_CLOSE


# ---------------------------------------------------------------- Linux / X11
def _x11():  # pragma: no cover - needs X11
    import ctypes
    import ctypes.util
    lib = ctypes.util.find_library("X11")
    if not lib:
        raise OSError("libX11 not found")
    x = ctypes.cdll.LoadLibrary(lib)
    x.XOpenDisplay.restype = ctypes.c_void_p
    x.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x.XDefaultRootWindow.restype = ctypes.c_ulong
    x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    x.XInternAtom.restype = ctypes.c_ulong
    x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    x.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int,
                                     ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),
                                     ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p)]
    x.XFree.argtypes = [ctypes.c_void_p]
    x.XCloseDisplay.argtypes = [ctypes.c_void_p]
    x.XFlush.argtypes = [ctypes.c_void_p]
    return ctypes, x


def _x_prop(ctypes, x, dpy, win, atom, fmt_long: bool):  # pragma: no cover - needs X11
    t, f, n, after, data = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong(), ctypes.c_void_p()
    if x.XGetWindowProperty(dpy, win, atom, 0, 1 << 16, 0, 0, ctypes.byref(t), ctypes.byref(f), ctypes.byref(n),
                            ctypes.byref(after), ctypes.byref(data)) != 0 or not data.value:
        return None
    try:
        if fmt_long:  # format-32 items are C longs
            return list(ctypes.cast(data, ctypes.POINTER(ctypes.c_ulong))[: n.value])
        return ctypes.string_at(data, n.value).decode("utf-8", "replace")
    finally:
        x.XFree(data)


def list_windows_x11() -> tuple[list[dict], str | None]:  # pragma: no cover - needs X11
    if not os.environ.get("DISPLAY"):
        return [], "wayland" if os.environ.get("WAYLAND_DISPLAY") else "no_display"
    try:
        ctypes, x = _x11()
    except OSError as e:
        return [], str(e)
    dpy = x.XOpenDisplay(None)
    if not dpy:
        return [], "cannot open X display"
    try:
        atom = lambda name: x.XInternAtom(dpy, name, 0)  # noqa: E731
        root = x.XDefaultRootWindow(dpy)
        ids = _x_prop(ctypes, x, dpy, root, atom(b"_NET_CLIENT_LIST"), True) or []
        out = []
        for wid in ids:
            pid = (_x_prop(ctypes, x, dpy, wid, atom(b"_NET_WM_PID"), True) or [0])[0]
            title = _x_prop(ctypes, x, dpy, wid, atom(b"_NET_WM_NAME"), False) or _x_prop(ctypes, x, dpy, wid, atom(b"WM_NAME"), False) or ""
            try:
                exe = os.readlink(f"/proc/{pid}/exe") if pid else ""
            except OSError:
                exe = ""
            out.append({"id": int(wid), "title": title, "exe": exe, "pid": int(pid)})
        return out, None
    finally:
        x.XCloseDisplay(dpy)


def close_window_x11(w: dict) -> None:  # pragma: no cover - needs X11
    ctypes, x = _x11()

    class XClientMessageEvent(ctypes.Structure):
        _fields_ = [("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int), ("display", ctypes.c_void_p),
                    ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong), ("format", ctypes.c_int), ("l", ctypes.c_long * 5)]

    class XEvent(ctypes.Union):
        _fields_ = [("xclient", XClientMessageEvent), ("pad", ctypes.c_long * 24)]

    dpy = x.XOpenDisplay(None)
    if not dpy:
        return
    try:
        ev = XEvent()
        ev.xclient.type = 33  # ClientMessage
        ev.xclient.send_event = 1
        ev.xclient.window = w["id"]
        ev.xclient.message_type = x.XInternAtom(dpy, b"_NET_CLOSE_WINDOW", 0)
        ev.xclient.format = 32
        ev.xclient.l[1] = 2  # source: pager / taskbar, honoured by window managers
        mask = (1 << 19) | (1 << 20)  # SubstructureNotify | SubstructureRedirect
        x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
        x.XSendEvent(dpy, x.XDefaultRootWindow(dpy), 0, mask, ctypes.byref(ev))
        x.XFlush(dpy)
    finally:
        x.XCloseDisplay(dpy)


# ---------------------------------------------------------------- entry point
def sweep_windows_os(marker: str, dry: bool, lister, closer, procs: list[dict] | None = None) -> dict:
    """Windows / Linux: close every browser window but the marked test window, and quit other browsers."""
    if not marker or not MARKER_RE.fullmatch(marker):
        return {"ok": False, "error": "no_marker"}
    wins, err = lister()
    if err:
        return {"ok": False, "error": err}
    p = plan(wins, marker)
    if not p["keep"]:
        # Under Wayland a native browser window is not an X11 client: the test window cannot be seen at all.
        if os.environ.get("WAYLAND_DISPLAY"):
            return {"ok": False, "error": "wayland"}
        return {"ok": True, "windows": 0, "tabs": 0, "hosts": [], "other_browsers": [], "note": "nokeep"}
    others = set(p["other_browsers"])
    hidden: dict[str, list[int]] = {}
    if os.environ.get("WAYLAND_DISPLAY") and procs is not None:
        # Browsers with no X11 window may still be open as Wayland windows: those are found by process.
        seen = {browser_of(w["exe"]) for w in wins}
        hidden = {n: pids for n, pids in other_browser_processes(procs, p["browser"]).items() if n not in seen}
        others |= set(hidden)
    if not dry:
        for w in p["close"]:
            closer(w)
        for name, pids in hidden.items():
            quit_browser(name, pids, {})
    return {"ok": True, "browser": p["browser"], "windows": p["windows"], "tabs": 0, "hosts": [], "other_browsers": sorted(others)}


def sweep(browser: str, origin: str, marker: str | None, dry: bool = False, mac_sweep=None, procs_fn=None) -> dict:
    """One sweep (or, with dry=True, a count) on any OS. Returns {ok, windows, tabs, hosts, other_browsers, browser?,
    note?} or {ok: False, error}."""
    procs_fn = procs_fn or (lambda: probes.list_processes()[0])
    if probes.SYSTEM == "Darwin":
        r = mac_sweep(browser, origin, dry=dry)
        if not r.get("ok"):
            return r
        if r.get("note"):
            # The test window was not found in this browser: the test may be in another one. Quit nothing.
            return {**r, "browser": browser, "other_browsers": []}
        procs = procs_fn()
        others = other_browser_processes(procs, browser)
        if not dry and others:
            cmd_of = {p["pid"]: p.get("cmd", "") for p in procs}
            for name, pids in others.items():
                quit_browser(name, pids, cmd_of)
        return {**r, "browser": browser, "other_browsers": sorted(others)}
    if probes.SYSTEM == "Windows":
        return sweep_windows_os(marker or "", dry, list_windows_windows, close_window_windows)
    if probes.SYSTEM == "Linux":
        return sweep_windows_os(marker or "", dry, list_windows_x11, close_window_x11, procs_fn())
    return {"ok": False, "error": "unsupported"}
