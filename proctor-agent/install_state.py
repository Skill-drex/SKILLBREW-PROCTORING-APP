"""The desktop proctor's install record: written by the installer, read by the agent to remove itself cleanly.

A real install drops `install.json` in a per-user state directory with `managed: true`, where the agent is, and how
it was set to start at login. The agent self-removes only when this record says `managed: true`; run from a source
checkout (no record, or `managed` false) it never deletes anything, so a developer's tree is safe.
"""

from __future__ import annotations

import json
import os
import sys
import time

import probes

APP_DIR_NAME = "SkillBrewProctor"
RECORD_NAME = "install.json"
# Dropped by the installer at the top of the install directory. Self-removal deletes a directory only when this file is
# in it and names that same directory, so a hand-edited install.json cannot point the delete anywhere else.
MARKER_NAME = ".skillbrew-proctor-install"
MARKER_APP = "SkillBrewProctor"


def state_dir() -> str:
    """Per-user state directory for the record (not the install itself)."""
    if probes.SYSTEM == "Windows":
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~\\AppData\\Local")
        return os.path.join(base, APP_DIR_NAME)
    if probes.SYSTEM == "Darwin":
        return os.path.join(os.path.expanduser("~/Library/Application Support"), APP_DIR_NAME)
    base = os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
    return os.path.join(base, "skillbrew-proctor")


def record_path() -> str:
    return os.path.join(state_dir(), RECORD_NAME)


def load(path: str | None = None) -> dict | None:
    """The install record, or None when there is none (a source checkout / not installed)."""
    try:
        with open(path or record_path(), encoding="utf-8") as f:
            rec = json.load(f)
        return rec if isinstance(rec, dict) else None
    except (OSError, ValueError):
        return None


def is_managed(rec: dict | None) -> bool:
    """True only for a real install done by the SkillBrew installer; gates every self-removal."""
    return bool(rec) and rec.get("managed") is True and bool(rec.get("install_root"))


def save(rec: dict, path: str | None = None) -> None:
    """Atomic write, readable by this user only (the record may hold the sitting's agent key)."""
    p = path or record_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = p + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(rec, f)
    os.replace(tmp, p)


def touch_active(rec: dict | None, session_id: str | None, now: float | None = None, path: str | None = None,
                 key: str | None = None) -> None:
    """Records that the agent is alive now (and for which sitting, with its agent key), so the login-time check can tell
    a fresh install mid-test from a stale leftover and can authenticate its status query. Only a managed install keeps
    a record (a source checkout writes nothing); the record is deleted with the install. A best-effort write: never
    breaks the scan loop."""
    if not is_managed(rec):
        return
    try:
        rec = {**rec, "last_active_at": now or time.time()}
        if session_id:
            if rec.get("session_id") != session_id:
                rec.pop("agent_key", None)  # a key belongs to one sitting
            rec["session_id"] = session_id
        if key and session_id:
            rec["agent_key"] = key
        save(rec, path)
    except OSError:
        pass


def saved_key(rec: dict | None) -> str | None:
    k = (rec or {}).get("agent_key")
    return k if isinstance(k, str) and 0 < len(k) <= 128 else None


def agent_path() -> str:
    """Where the running agent is: the frozen executable for a packaged install (e.g.
    /Applications/SkillBrewProctor.app/Contents/MacOS/<exe>, %LOCALAPPDATA%\\Programs\\SkillBrewProctor\\<exe>.exe),
    else this source file. A managed install root must contain it."""
    if getattr(sys, "frozen", False):
        return sys.executable
    return os.path.abspath(__file__)


def write_marker(root: str) -> str:
    """Installer step: mark `root` as a SkillBrew install directory (see MARKER_NAME). Returns the marker path. The
    installer must call this after copying the agent into `root` and before writing install.json."""
    real = os.path.realpath(root)
    path = os.path.join(real, MARKER_NAME)
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"app": MARKER_APP, "root": real}, f)
    return path


def read_marker(root: str) -> dict | None:
    """The install marker in `root`, or None when there is none / it is not ours."""
    try:
        with open(os.path.join(root, MARKER_NAME), encoding="utf-8") as f:
            m = json.load(f)
    except (OSError, ValueError):
        return None
    return m if isinstance(m, dict) and m.get("app") == MARKER_APP else None
