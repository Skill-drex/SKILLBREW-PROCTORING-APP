"""The desktop proctor removing itself when its sitting is over (on a real finish, with a login-time self-check as
the fallback).

The candidate is told up front that the app installs, runs only during the test, and removes itself afterwards, so
this is disclosed cleanup, not stealth. Two triggers:

- Real end: while running, the agent sees its sitting reach a final state (ended / terminated) and removes itself.
- Login-time self-check: on startup it asks the server whether its recorded sitting is over; if so it removes itself
  before doing anything else. If the server cannot be reached it keeps running (a test may be in progress) unless the
  install is older than a hard cap, so nothing lingers forever.

All removal is driven by the install record (install_state.py) and gated on `managed: true`, so a source checkout is
never touched. install.json is user-writable, so its `install_root` is not trusted on its own: the directory is
deleted only when (after resolving symlinks) it contains the running agent, holds the installer's marker file naming
that same directory, and is neither a filesystem root, the home directory or one of its ancestors, nor a well-known
system / user directory (see check_root). The side-effecting pieces (shell, file removal, exit) are injected, so the
decision and the plan are unit-tested without removing anything.
"""

from __future__ import annotations

import logging
import ntpath
import os
import posixpath
import subprocess
import sys
import time

import install_state
import probes
import toolrun

# If the server stays unreachable, a managed install still removes itself once it is this old, so nothing lingers.
STALE_INSTALL_S = 12 * 3600


def should_uninstall_on_start(rec: dict, server, now: float | None = None) -> tuple[bool, str]:
    """Login-time decision for a managed install. `server` is called with the recorded session id and returns
    {"final": bool} / {"final": True} for a gone sitting, or None when the server could not be reached.
    Returns (uninstall?, reason)."""
    now = now or time.time()
    sid = rec.get("session_id")
    if not sid:
        # Installed but never bound to a sitting (install was interrupted): remove once it is clearly stale.
        age = now - (rec.get("installed_at") or now)
        return (age > STALE_INSTALL_S, "stale_no_session" if age > STALE_INSTALL_S else "no_session_fresh")
    status = server(sid)
    if status is None:
        age = now - (rec.get("last_active_at") or rec.get("installed_at") or now)
        return (age > STALE_INSTALL_S, "stale_unreachable" if age > STALE_INSTALL_S else "server_unreachable")
    return (bool(status.get("final")), "sitting_final" if status.get("final") else "sitting_active")


# ---------------------------------------------------------------- removal plan (per OS, from the record)
def plan(rec: dict) -> dict:
    """What removing this install means: the startup entry to clear and the directory to delete. Pure."""
    startup = rec.get("startup") or {}
    return {"root": rec.get("install_root"), "startup_kind": startup.get("kind"),
            "startup_path": startup.get("path"), "startup_name": startup.get("name")}


SESSION_ENV = ("XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS")  # systemctl --user needs them; toolrun.safe_env drops them


def _clear_startup(p: dict, run) -> list[str]:
    """Clear the login-start entry so it never launches again. Returns notes for the log.

    Runs last in perform(): when this process is itself the launchd job / systemd unit, the final command (bootout /
    stop) terminates it, so everything else must already be done. The entry's file is removed before that command."""
    kind = p["startup_kind"]
    notes = []
    try:
        if kind == "launchd" and p["startup_path"]:
            if p["startup_name"]:
                # The service target needs no plist, so the file goes first and the job (maybe us) is unloaded last.
                _remove_file(p["startup_path"])
                notes.append("launchd unloaded")
                run(["launchctl", "bootout", f"gui/{os.getuid()}/{p['startup_name']}"], check=False)
            else:
                run(["launchctl", "bootout", f"gui/{os.getuid()}", p["startup_path"]], check=False)
                _remove_file(p["startup_path"])
                notes.append("launchd unloaded")
        elif kind == "systemd" and p["startup_name"]:
            env = {k: os.environ[k] for k in SESSION_ENV if os.environ.get(k)} or None
            run(["systemctl", "--user", "disable", p["startup_name"]], check=False, env=env)
            if p["startup_path"]:
                _remove_file(p["startup_path"])
            run(["systemctl", "--user", "daemon-reload"], check=False, env=env)
            notes.append("systemd disabled")
            run(["systemctl", "--user", "stop", p["startup_name"]], check=False, env=env)  # may stop this process
        elif kind == "xdg_autostart" and p["startup_path"]:
            _remove_file(p["startup_path"])
            notes.append("autostart entry removed")
        elif kind == "windows_run" and p["startup_name"]:
            run(["reg", "delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                 "/v", p["startup_name"], "/f"], check=False)
            notes.append("run key removed")
        elif kind == "windows_task" and p["startup_name"]:
            run(["schtasks", "/delete", "/tn", p["startup_name"], "/f"], check=False)
            notes.append("task removed")
    except (OSError, subprocess.SubprocessError) as e:
        notes.append(f"startup error: {type(e).__name__}")
    return notes


def _remove_file(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


# Directories an install root may never be, nor be an ancestor of. Home-relative ones are joined to the home directory.
POSIX_PROTECTED = (
    "/Applications", "/Library", "/System", "/Users", "/Volumes", "/Network", "/private", "/private/var", "/private/tmp",
    "/private/etc", "/tmp", "/var", "/var/tmp", "/etc", "/usr", "/usr/local", "/usr/local/bin", "/usr/bin", "/usr/lib",
    "/usr/share", "/bin", "/sbin", "/lib", "/lib64", "/opt", "/home", "/root", "/srv", "/mnt", "/media", "/boot", "/dev",
    "/proc", "/sys", "/run", "/snap",
)
WINDOWS_PROTECTED = (r"C:\Windows", r"C:\Program Files", r"C:\Program Files (x86)", r"C:\ProgramData", r"C:\Users")
WINDOWS_PROTECTED_ENV = ("SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData",
                         "LOCALAPPDATA", "APPDATA", "PUBLIC", "USERPROFILE")
HOME_PROTECTED = (
    "Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Videos", "Public", "OneDrive", "Applications",
    "Library", "Library/Application Support", "Library/Caches", "Library/LaunchAgents", "Library/Preferences",
    ".local", ".local/share", ".local/state", ".local/bin", ".config", ".cache", "bin",
    "AppData", "AppData/Local", "AppData/LocalLow", "AppData/Roaming", "AppData/Local/Programs",
)
ROOT_ENV = "SB_PROCTOR_ROOT"  # the Windows helper reads the directory from here, never from its script text


def _is_within(pm, parent: str, child: str) -> bool:
    """child is parent or below it (both already normalised)."""
    try:
        return pm.commonpath([parent, child]) == parent
    except ValueError:  # different drives / mixed absolute and relative
        return False


def check_root(root, *, self_path: str, home: str | None, read_marker, system: str) -> tuple[str | None, str | None]:
    """Whether `root` may be deleted as this install. Returns (None, resolved root) when it may, else (why, None)."""
    pm = ntpath if system == "Windows" else posixpath
    if not isinstance(root, str) or not root.strip() or "\x00" in root or not pm.isabs(root):
        return "not_absolute", None
    if system == "Windows" and not pm.splitdrive(root)[0]:
        return "not_absolute", None  # "\\x" is relative to the current drive
    real = pm.realpath(root)
    key = lambda x: pm.normcase(pm.normpath(x))  # noqa: E731
    r = key(real)
    if pm.dirname(r) == r or pm.splitdrive(r)[1] in ("", "\\", "/"):
        return "filesystem_root", None
    if not home or not pm.isabs(home):
        return "no_home", None
    h = key(pm.realpath(home))
    if _is_within(pm, r, h):
        return "home_or_ancestor", None
    protected = [pm.join(home, d) for d in HOME_PROTECTED]
    if system == "Windows":
        protected += list(WINDOWS_PROTECTED) + [os.environ[v] for v in WINDOWS_PROTECTED_ENV if os.environ.get(v)]
    else:
        protected += list(POSIX_PROTECTED)
    for d in protected:
        if not pm.isabs(d):
            continue
        for form in {key(d), key(pm.realpath(d))}:
            if _is_within(pm, r, form):  # the protected dir itself, or root is an ancestor of it
                return "protected_dir", None
    me = key(pm.realpath(self_path)) if self_path else ""
    if not me or me == r or not _is_within(pm, r, me):
        return "agent_not_inside", None
    marker = read_marker(real)
    if not isinstance(marker, dict) or not isinstance(marker.get("root"), str) or key(marker["root"]) != r:
        return "no_install_marker", None
    return None, real


def _delete_root(root: str, run, rmtree, pid: int) -> tuple[str, list[str]]:
    """Delete the install directory. POSIX can delete its own running files; Windows cannot delete a running .exe, so
    a detached helper waits for this process to exit, then removes the folder. The path reaches the helper through an
    environment variable, so no character in it (a quote in "D'Souza") is ever parsed as PowerShell."""
    if probes.SYSTEM == "Windows":
        ps = (f"$r = $env:{ROOT_ENV}; if (-not $r) {{ exit 1 }}; "
              f"Wait-Process -Id {int(pid)} -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500; "
              f"if (-not (Test-Path -LiteralPath (Join-Path -Path $r -ChildPath '{install_state.MARKER_NAME}'))) {{ exit 1 }}; "
              # A onefile build's launcher process holds the .exe a moment longer than this process: retry for ~15 s.
              "for ($i = 0; $i -lt 30 -and (Test-Path -LiteralPath $r); $i++) { "
              "Remove-Item -LiteralPath $r -Recurse -Force -ErrorAction SilentlyContinue; "
              "if (Test-Path -LiteralPath $r) { Start-Sleep -Milliseconds 500 } }; "
              # The per-user SkillBrewProctor folder that held the install goes too, but only when nothing else is in it.
              "$p = Split-Path -Parent $r; "
              f"if ((Split-Path -Leaf $p) -eq '{install_state.APP_DIR_NAME}' -and -not (Get-ChildItem -LiteralPath $p -Force)) "
              "{ Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }")
        run(["powershell", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
            check=False, detach=True, env={ROOT_ENV: root})
        return "scheduled (windows helper)", []
    errors: list[str] = []

    def on_error(_fn, path, exc):
        e = exc[1] if isinstance(exc, tuple) else exc
        errors.append(f"{path}: {type(e).__name__}")

    rmtree(root, **({"onexc": on_error} if sys.version_info >= (3, 12) else {"onerror": on_error}))
    if errors:
        logging.getLogger("proctor-agent").warning("self-uninstall: %d path(s) not removed under %s: %s",
                                                   len(errors), root, errors[:5])
        return "deleted with errors", errors
    return "deleted", errors


# Parent directories the installer creates; removed after the install when they are left empty (never anything else).
OWNED_PARENT_NAMES = (install_state.APP_DIR_NAME, "skillbrew-proctor")


def _prune_empty(dirs) -> None:
    for d in dirs:
        if d and os.path.basename(os.path.normpath(d)) in OWNED_PARENT_NAMES:
            try:
                os.rmdir(d)  # only succeeds when the directory is empty
            except OSError:
                pass


def perform(rec: dict, *, run=None, rmtree=None, pid: int | None = None, self_path: str | None = None,
            home: str | None = None, read_marker=None, record_path: str | None = None) -> dict:
    """Remove this managed install: delete the install record and directory, then clear the login-start entry (last,
    because unloading our own launchd job / systemd unit ends this process). Refuses a record that is not a real
    managed install, or whose root fails check_root, before any side effect, so it can never delete a developer's
    checkout or a directory a hand-edited record names. Side effects are injected."""
    if not install_state.is_managed(rec):
        return {"ok": False, "reason": "not_managed"}
    run = run or (lambda cmd, check=False, detach=False, env=None: _run(cmd, detach, env))
    rmtree = rmtree or __import__("shutil").rmtree
    pid = pid if pid is not None else os.getpid()
    pm = ntpath if probes.SYSTEM == "Windows" else posixpath
    p = plan(rec)
    why, real = check_root(p["root"], self_path=self_path if self_path is not None else install_state.agent_path(),
                           home=home if home is not None else pm.expanduser("~"),
                           read_marker=read_marker or install_state.read_marker, system=probes.SYSTEM)
    if why:
        return {"ok": False, "reason": "unsafe_root", "why": why, "root": p["root"]}
    rpath = record_path or install_state.record_path()
    _remove_file(rpath)
    disposition, errors = _delete_root(real, run, rmtree, pid)
    if probes.SYSTEM != "Windows":
        _prune_empty([pm.dirname(real), pm.dirname(rpath)])
    notes = _clear_startup(p, run)
    return {"ok": True, "root": real, "disposition": disposition, "notes": notes, "errors": len(errors)}


def _run(cmd: list[str], detach: bool, env: dict | None = None) -> int | None:
    """Runs an OS tool by its absolute system path with a fixed minimal environment (toolrun), never via PATH."""
    exe = toolrun.resolve_tool(cmd[0], probes.SYSTEM)
    if not exe:
        logging.getLogger("proctor-agent").warning("self-uninstall: %s not found", cmd[0])
        return None
    argv = [exe, *cmd[1:]]
    full_env = toolrun.safe_env(probes.SYSTEM, env)
    kwargs = {"capture_output": True, "timeout": 20, "check": False, "env": full_env, "cwd": toolrun.safe_cwd(probes.SYSTEM)}
    if detach:
        # The folder-deleting helper must outlive this process: no wait, no inherited handles.
        flags = 0x00000008 | 0x00000200 if probes.SYSTEM == "Windows" else 0  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        if probes.SYSTEM == "Windows":
            subprocess.Popen(argv, creationflags=flags, env=full_env, cwd=kwargs["cwd"])
        else:
            subprocess.Popen(argv, start_new_session=True, env=full_env, cwd=kwargs["cwd"])
        return None
    return subprocess.run(argv, **kwargs).returncode


def self_remove_and_exit(rec: dict, reason: str, exit_fn=sys.exit) -> None:
    """Remove this install and quit. The one place the agent calls when its sitting is over."""
    log = logging.getLogger("proctor-agent")
    result = perform(rec)
    log.info("self-uninstall (%s): %s", reason, result)
    exit_fn(0)
