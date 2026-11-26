"""Running OS tools safely: fixed absolute paths, a fixed minimal environment and a per-scan deadline.

Nothing is resolved through the inherited PATH (a candidate-controlled `ps` or `lsof` earlier on PATH, or, on Windows,
an `netstat.exe` in the current directory, would otherwise answer every probe). Known tools map to their absolute
system path; anything else is looked up only in the fixed system directories. Children get a minimal environment
built here, never the agent's own.
"""
from __future__ import annotations

import os
import shutil
import threading
import time

POSIX_SAFE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"

# First existing candidate wins (Linux distributions differ between /bin and /usr/bin).
POSIX_TOOLS = {
    "ps": ("/bin/ps", "/usr/bin/ps"),
    "lsof": ("/usr/sbin/lsof", "/usr/bin/lsof", "/sbin/lsof"),
    "codesign": ("/usr/bin/codesign",),
    "osascript": ("/usr/bin/osascript",),
    "system_profiler": ("/usr/sbin/system_profiler",),
    "lsappinfo": ("/usr/bin/lsappinfo",),
    "open": ("/usr/bin/open",),
    "sysctl": ("/usr/sbin/sysctl", "/sbin/sysctl"),
    "hidutil": ("/usr/bin/hidutil",),
    "nettop": ("/usr/bin/nettop",),
    "launchctl": ("/bin/launchctl",),
    "xrandr": ("/usr/bin/xrandr",),
    "systemctl": ("/usr/bin/systemctl", "/bin/systemctl"),
}
# Relative to the Windows system directory (GetSystemDirectoryW, normally C:\Windows\System32).
WINDOWS_TOOLS = {
    "powershell": "WindowsPowerShell\\v1.0\\powershell.exe",
    "netstat": "netstat.exe",
    "tasklist": "tasklist.exe",
    "reg": "reg.exe",
    "taskkill": "taskkill.exe",
    "schtasks": "schtasks.exe",
}
POSIX_ENV_KEEP = ("HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "__CF_USER_TEXT_ENCODING")
WINDOWS_ENV_KEEP = ("SystemRoot", "windir", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "USERNAME",
                    "USERDOMAIN", "COMPUTERNAME", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "ProgramData",
                    "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "ComSpec")


def windows_system_dir() -> str:
    """The real System32 directory from the OS (not from %SystemRoot%, which the user's environment can change)."""
    try:
        import ctypes
        buf = ctypes.create_unicode_buffer(260)
        n = ctypes.windll.kernel32.GetSystemDirectoryW(buf, 260)
        if 0 < n < 260:
            return buf.value
    except Exception:  # noqa: BLE001 - not Windows, or no ctypes
        pass
    return "C:\\Windows\\System32"


def resolve_tool(name: str, system: str, exists=os.path.isfile) -> str | None:
    """Absolute path of `name` for this OS, or None when it is not installed. Never consults the inherited PATH."""
    if system == "Windows":
        rel = WINDOWS_TOOLS.get(name.lower().removesuffix(".exe"))
        if not rel:
            return None
        path = os.path.join(windows_system_dir(), rel) if os.name == "nt" else windows_system_dir() + "\\" + rel
        return path if exists(path) else None
    if name.startswith("/"):
        return name if exists(name) else None
    for path in POSIX_TOOLS.get(name, ()):
        if exists(path):
            return path
    if name in POSIX_TOOLS or "/" in name:
        return None
    return shutil.which(name, path=POSIX_SAFE_PATH)


def safe_env(system: str, extra: dict | None = None, environ=None) -> dict:
    """A fixed minimal environment for child processes: a system-only PATH plus the few variables tools need."""
    environ = os.environ if environ is None else environ
    if system == "Windows":
        sysdir = windows_system_dir()
        windir = os.path.dirname(sysdir)
        env = {k: environ[k] for k in WINDOWS_ENV_KEEP if environ.get(k)}
        env["PATH"] = ";".join((sysdir, windir, sysdir + "\\Wbem", sysdir + "\\WindowsPowerShell\\v1.0"))
        # Module autoload only from the system's own module directory, not one the user's environment points at.
        env["PSModulePath"] = sysdir + "\\WindowsPowerShell\\v1.0\\Modules"
    else:
        env = {k: environ[k] for k in POSIX_ENV_KEEP if environ.get(k)}
        env["PATH"] = POSIX_SAFE_PATH
    env.update(extra or {})
    return env


def safe_cwd(system: str) -> str:
    return windows_system_dir() if system == "Windows" else "/"


# ---------------------------------------------------------------- per-scan deadline (thread-local)
_local = threading.local()


class scan_deadline:
    """`with scan_deadline(12):` caps every tool run in this thread so the whole scan ends within 12 s. Other threads
    (the focus guard) are unaffected."""

    def __init__(self, seconds: float, clock=None):
        self.seconds, self.clock = seconds, clock or (lambda: time.monotonic())

    def __enter__(self):
        self.prev = getattr(_local, "deadline", None)
        _local.deadline = self.clock() + self.seconds
        return self

    def __exit__(self, *exc):
        _local.deadline = self.prev
        return False


def remaining(clock=None) -> float | None:
    """Seconds left before this thread's scan deadline, or None when no deadline is set."""
    d = getattr(_local, "deadline", None)
    return None if d is None else d - (clock or time.monotonic)()


def clamp_timeout(timeout: float) -> float | None:
    """`timeout` capped at the deadline; None when the deadline has passed (the tool must not run)."""
    left = remaining()
    if left is None:
        return timeout
    if left <= 0.05:
        return None
    return min(timeout, left)
