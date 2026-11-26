"""Per-user installer for the packaged desktop proctor (macOS .app, Windows / Linux onefile binary).

The candidate downloads one file from the test page and opens it. That copy (running from Downloads) installs itself:

1. copy the running bundle / binary into the per-user install root (no admin rights):
   macOS   ~/Library/Application Support/SkillBrewProctor/app/SkillBrewProctor.app
   Windows %LOCALAPPDATA%\\SkillBrewProctor\\app\\SkillBrewProctor.exe
   Linux   ~/.local/share/skillbrew-proctor/app/skillbrew-proctor
2. write the install marker into the root (install_state.write_marker), so self-removal can later prove the directory
   is ours;
3. register a login-time start: macOS LaunchAgent ~/Library/LaunchAgents/ai.skillbrew.proctor.plist (RunAtLoad +
   KeepAlive), Windows HKCU Run value "SkillBrewProctor", Linux systemd --user unit skillbrew-proctor.service (or an
   XDG autostart .desktop file when systemd --user is not available);
4. write install.json (managed: true) whose `install_root` / `startup` fields are exactly what uninstaller.plan reads;
5. start the installed copy (launchctl bootstrap / systemctl --user enable --now / a detached process).

Re-running it upgrades in place: the old copy is stopped, replaced and restarted; the sitting binding in install.json
is kept. The installed copy, started from inside the install root, runs the agent as usual.

Every side effect (OS tools, starting processes, killing the old copy, the user id) goes through an injected `Ctx`,
so tests install into a temporary HOME without touching the real LaunchAgents, registry or systemd. File copies are
real file operations under the paths the Ctx names.
"""
from __future__ import annotations

import json
import logging
import os
import plistlib
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
from dataclasses import dataclass, field

import install_state
import probes
import toolrun
import uninstaller
from version import VERSION

log = logging.getLogger("proctor-agent")

APP_NAME = "SkillBrewProctor"
BUNDLE_NAME = APP_NAME + ".app"
LAUNCHD_LABEL = "ai.skillbrew.proctor"
WINDOWS_RUN_NAME = APP_NAME
WINDOWS_RUN_KEY = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run"
SYSTEMD_UNIT = "skillbrew-proctor.service"
LINUX_DIR = "skillbrew-proctor"
LINUX_EXE = "skillbrew-proctor"
AUTOSTART_NAME = "skillbrew-proctor.desktop"
HEALTH_URL = "http://127.0.0.1:{port}/health"
INSTALLED_MESSAGE = "SkillBrew Proctor is installed and running — you can return to your test."
# The desktop session variables systemctl --user / zenity need; toolrun.safe_env drops everything else.
SESSION_ENV = ("XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY")


# ---------------------------------------------------------------- injected side effects
def _default_run(cmd: list[str], env: dict | None = None) -> int | None:
    """Runs an OS tool by its absolute system path with the fixed minimal environment. Exit code, None = not run."""
    exe = toolrun.resolve_tool(cmd[0], probes.SYSTEM)
    if not exe:
        log.warning("installer: %s not found", cmd[0])
        return None
    try:
        r = subprocess.run([exe, *cmd[1:]], capture_output=True, timeout=30, check=False,
                           env=toolrun.safe_env(probes.SYSTEM, env), cwd=toolrun.safe_cwd(probes.SYSTEM))
        return r.returncode
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("installer: %s failed: %s", cmd[0], type(e).__name__)
        return None


def _default_spawn(argv: list[str]) -> None:
    """Start the installed agent detached from this process (it must outlive the installer)."""
    if probes.SYSTEM == "Windows":
        flags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        subprocess.Popen(argv, creationflags=flags, close_fds=True, cwd=os.path.dirname(argv[0]))
    else:
        subprocess.Popen(argv, start_new_session=True, close_fds=True, cwd=os.path.dirname(argv[0]),
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _linux_pids_running(exe: str) -> list[int]:
    """Pids whose executable is `exe` (Linux /proc). The installer's own pid is never included."""
    out, real = [], os.path.realpath(exe)
    try:
        names = os.listdir("/proc")
    except OSError:
        return out
    for n in names:
        if not n.isdigit() or int(n) == os.getpid():
            continue
        try:
            if os.path.realpath(os.readlink(f"/proc/{n}/exe")) == real:
                out.append(int(n))
        except OSError:
            continue
    return out


def _default_kill(pids: list[int]) -> None:
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass


def _default_health(port: int) -> dict | None:
    try:
        with urllib.request.urlopen(HEALTH_URL.format(port=port), timeout=1.5) as r:
            body = json.loads(r.read() or b"{}")
        return body if isinstance(body, dict) else None
    except (OSError, ValueError):
        return None


@dataclass
class Ctx:
    """Everything the installer touches outside the install directories. Defaults are the real machine."""
    system: str = field(default_factory=lambda: probes.SYSTEM)
    home: str = field(default_factory=lambda: os.path.expanduser("~"))
    environ: dict = field(default_factory=lambda: dict(os.environ))
    exe: str = field(default_factory=install_state.agent_path)  # the running agent
    frozen: bool = field(default_factory=lambda: bool(getattr(sys, "frozen", False)))
    run: object = _default_run  # (argv, env=None) -> exit code | None
    spawn: object = _default_spawn  # (argv) -> None
    pids_running: object = _linux_pids_running  # (exe) -> [pid]
    kill: object = _default_kill  # ([pid]) -> None
    health: object = _default_health  # (port) -> dict | None
    uid: int = field(default_factory=lambda: os.getuid() if hasattr(os, "getuid") else 0)
    now: object = time.time
    sleep: object = time.sleep
    pid: int = field(default_factory=os.getpid)

    def session_env(self) -> dict:
        return {k: self.environ[k] for k in SESSION_ENV if self.environ.get(k)}


# ---------------------------------------------------------------- layout (pure)
def state_dir(ctx: Ctx) -> str:
    """Same directory as install_state.state_dir(), computed from the Ctx (so a test HOME is honoured)."""
    if ctx.system == "Windows":
        return os.path.join(_localappdata(ctx), APP_NAME)
    if ctx.system == "Darwin":
        return os.path.join(ctx.home, "Library", "Application Support", APP_NAME)
    base = ctx.environ.get("XDG_STATE_HOME") or os.path.join(ctx.home, ".local", "state")
    return os.path.join(base, LINUX_DIR)


def record_path(ctx: Ctx) -> str:
    return os.path.join(state_dir(ctx), install_state.RECORD_NAME)


def _localappdata(ctx: Ctx) -> str:
    return ctx.environ.get("LOCALAPPDATA") or os.path.join(ctx.home, "AppData", "Local")


def layout(ctx: Ctx) -> dict:
    """Where this OS's install goes: root (the directory self-removal deletes), dest (what is copied there), exe (the
    installed executable) and the startup entry {kind, path, name} as uninstaller.plan reads it."""
    if ctx.system == "Darwin":
        root = os.path.join(ctx.home, "Library", "Application Support", APP_NAME, "app")
        bundle = macos_bundle(ctx.exe)
        dest = os.path.join(root, BUNDLE_NAME) if bundle else os.path.join(root, APP_NAME)
        exe = os.path.join(dest, "Contents", "MacOS", os.path.basename(ctx.exe)) if bundle else dest
        startup = {"kind": "launchd", "name": LAUNCHD_LABEL,
                   "path": os.path.join(ctx.home, "Library", "LaunchAgents", LAUNCHD_LABEL + ".plist")}
        return {"root": root, "src": bundle or ctx.exe, "dest": dest, "exe": exe, "bundle": bool(bundle), "startup": startup}
    if ctx.system == "Windows":
        root = os.path.join(_localappdata(ctx), APP_NAME, "app")
        dest = os.path.join(root, APP_NAME + ".exe")
        return {"root": root, "src": ctx.exe, "dest": dest, "exe": dest, "bundle": False,
                "startup": {"kind": "windows_run", "name": WINDOWS_RUN_NAME, "path": None}}
    data = ctx.environ.get("XDG_DATA_HOME") or os.path.join(ctx.home, ".local", "share")
    root = os.path.join(data, LINUX_DIR, "app")
    dest = os.path.join(root, LINUX_EXE)
    config = ctx.environ.get("XDG_CONFIG_HOME") or os.path.join(ctx.home, ".config")
    return {"root": root, "src": ctx.exe, "dest": dest, "exe": dest, "bundle": False,
            "startup": {"kind": "systemd", "name": SYSTEMD_UNIT, "path": os.path.join(config, "systemd", "user", SYSTEMD_UNIT)},
            "autostart_path": os.path.join(config, "autostart", AUTOSTART_NAME)}


def macos_bundle(exe: str) -> str | None:
    """The .app bundle that contains `exe` (…/X.app/Contents/MacOS/exe), or None for a bare binary."""
    macos = os.path.dirname(os.path.abspath(exe))
    contents = os.path.dirname(macos)
    app = os.path.dirname(contents)
    if os.path.basename(macos) == "MacOS" and os.path.basename(contents) == "Contents" and app.endswith(".app"):
        return app
    return None


def _within(parent: str, child: str) -> bool:
    try:
        p, c = os.path.realpath(parent), os.path.realpath(child)
        return os.path.commonpath([p, c]) == p
    except ValueError:
        return False


def running_from_install(ctx: Ctx) -> bool:
    """True when this process is the installed copy (its executable is inside the install root)."""
    return _within(layout(ctx)["root"], ctx.exe)


# ---------------------------------------------------------------- startup entries (content is pure)
def launchd_plist(exe: str, args: list[str]) -> bytes:
    return plistlib.dumps({
        "Label": LAUNCHD_LABEL,
        "ProgramArguments": [exe, *args],
        "RunAtLoad": True,
        # Restarted if it crashes or is killed; a clean exit (self-removal) is final.
        "KeepAlive": {"SuccessfulExit": False},
        "ThrottleInterval": 10,
        "ProcessType": "Interactive",  # the focus guard / browser sweep act in the user's GUI session
        "LimitLoadToSessionType": "Aqua",
        "StandardOutPath": "/dev/null",
        "StandardErrorPath": "/dev/null",
    })


def _systemd_quote(arg: str) -> str:
    return '"' + arg.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$") + '"'


def systemd_unit(exe: str, args: list[str]) -> str:
    cmd = " ".join(_systemd_quote(a) for a in [exe, *args])
    return ("[Unit]\nDescription=SkillBrew Proctor (runs during a SkillBrew test, removes itself afterwards)\n\n"
            f"[Service]\nType=simple\nExecStart={cmd}\nRestart=on-failure\nRestartSec=5\n\n"
            "[Install]\nWantedBy=default.target\n")


def _desktop_quote(arg: str) -> str:
    for ch in ("\\", '"', "`", "$"):
        arg = arg.replace(ch, "\\" + ch)
    return '"' + arg.replace("%", "%%") + '"'


def autostart_desktop(exe: str, args: list[str]) -> str:
    cmd = " ".join(_desktop_quote(a) for a in [exe, *args])
    return ("[Desktop Entry]\nType=Application\nName=SkillBrew Proctor\n"
            "Comment=Runs during a SkillBrew test and removes itself afterwards\n"
            f"Exec={cmd}\nTerminal=false\nNoDisplay=true\nX-GNOME-Autostart-enabled=true\n")


def windows_run_value(exe: str, args: list[str]) -> str:
    return subprocess.list2cmdline([exe, *args])


def _write(path: str, data, mode: int = 0o644) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode("utf-8"))
    os.chmod(tmp, mode)
    os.replace(tmp, path)


# ---------------------------------------------------------------- stop / copy / register / start
def _stop_existing(ctx: Ctx, lay: dict, rec: dict | None) -> None:
    """Stop an installed copy before it is replaced (an upgrade). Never this process."""
    kind = ((rec or {}).get("startup") or {}).get("kind") or lay["startup"]["kind"]
    if ctx.system == "Darwin":
        ctx.run(["launchctl", "bootout", f"gui/{ctx.uid}/{LAUNCHD_LABEL}"])
    elif ctx.system == "Windows":
        name = os.path.basename(lay["exe"])
        ctx.run(["taskkill", "/F", "/T", "/IM", name, "/FI", f"PID ne {ctx.pid}"])
    else:
        if kind == "systemd":
            ctx.run(["systemctl", "--user", "stop", SYSTEMD_UNIT], env=ctx.session_env())
        pids = [p for p in ctx.pids_running(lay["exe"]) if p != ctx.pid]
        if pids:
            ctx.kill(pids)
            ctx.sleep(0.5)


def _copy(ctx: Ctx, lay: dict) -> None:
    src, dest = lay["src"], lay["dest"]
    if os.path.realpath(src) == os.path.realpath(dest):
        return  # --install from the installed copy: nothing to copy
    os.makedirs(lay["root"], exist_ok=True)
    tmp = dest + ".new"
    if os.path.isdir(tmp) and not os.path.islink(tmp):
        shutil.rmtree(tmp)
    elif os.path.lexists(tmp):
        os.remove(tmp)
    if lay["bundle"]:
        shutil.copytree(src, tmp, symlinks=True)  # frameworks inside the bundle are symlinks; keep them so the signature holds
    else:
        shutil.copy2(src, tmp)
        os.chmod(tmp, 0o755)
    old = dest + ".old"
    for _ in range(20):  # Windows: the old .exe stays locked for a moment after taskkill
        try:
            if os.path.lexists(dest):
                if os.path.lexists(old):
                    shutil.rmtree(old) if os.path.isdir(old) and not os.path.islink(old) else os.remove(old)
                os.replace(dest, old)
            os.replace(tmp, dest)
            break
        except OSError:
            if ctx.system != "Windows":
                raise
            ctx.sleep(0.25)
    else:
        raise OSError("could not replace the installed copy")
    if os.path.lexists(old):
        try:
            shutil.rmtree(old) if os.path.isdir(old) and not os.path.islink(old) else os.remove(old)
        except OSError:
            pass


def _register_and_start(ctx: Ctx, lay: dict, args: list[str]) -> dict:
    """Write the login-start entry and start the installed agent. Returns the startup record."""
    exe, st = lay["exe"], dict(lay["startup"])
    if ctx.system == "Darwin":
        _write(st["path"], launchd_plist(exe, args))
        rc = ctx.run(["launchctl", "bootstrap", f"gui/{ctx.uid}", st["path"]])
        if rc not in (0, None):
            # Already loaded (an upgrade that raced the bootout): restart it in place.
            ctx.run(["launchctl", "kickstart", "-k", f"gui/{ctx.uid}/{LAUNCHD_LABEL}"])
        return st
    if ctx.system == "Windows":
        ctx.run(["reg", "add", WINDOWS_RUN_KEY, "/v", WINDOWS_RUN_NAME, "/t", "REG_SZ", "/d", windows_run_value(exe, args), "/f"])
        ctx.spawn([exe, *args])
        return st
    env = ctx.session_env()
    if ctx.run(["systemctl", "--user", "show-environment"], env=env) == 0:
        _write(st["path"], systemd_unit(exe, args))
        ctx.run(["systemctl", "--user", "daemon-reload"], env=env)
        if ctx.run(["systemctl", "--user", "enable", "--now", SYSTEMD_UNIT], env=env) == 0:
            _remove_quiet(lay["autostart_path"])
            return st
        _remove_quiet(st["path"])
        ctx.run(["systemctl", "--user", "daemon-reload"], env=env)
    # No systemd --user session (WSL, some containers, non-systemd distros): XDG autostart at the next login, and start now.
    path = lay["autostart_path"]
    _write(path, autostart_desktop(exe, args))
    ctx.spawn([exe, *args])
    return {"kind": "xdg_autostart", "name": AUTOSTART_NAME, "path": path}


def _remove_quiet(path: str | None) -> None:
    if path:
        try:
            os.remove(path)
        except OSError:
            pass


def install(ctx: Ctx | None = None, ingest_url: str | None = None) -> dict:
    """Install (or upgrade in place) the running packaged agent for this user and start it. Idempotent."""
    ctx = ctx or Ctx()
    if not ctx.frozen:
        return {"ok": False, "reason": "not_packaged",
                "detail": "--install copies the packaged app; run it from a release build, not a source checkout"}
    lay = layout(ctx)
    rpath = record_path(ctx)
    prev = install_state.load(rpath)
    args = ["--ingest", ingest_url] if ingest_url else []
    upgrade = install_state.is_managed(prev)
    if upgrade or os.path.lexists(lay["dest"]):
        _stop_existing(ctx, lay, prev)
    _copy(ctx, lay)
    install_state.write_marker(lay["root"])
    startup = _register_and_start_record(ctx, lay, args, prev, rpath)
    return {"ok": True, "upgraded": upgrade, "version": VERSION, "root": os.path.realpath(lay["root"]), "exe": lay["exe"],
            "startup": startup, "record": rpath}


def _register_and_start_record(ctx: Ctx, lay: dict, args: list[str], prev: dict | None, rpath: str) -> dict:
    """install.json is written before the agent starts (the agent reads it at startup), with the startup fields the
    registration will create; if the registration had to fall back (Linux autostart), the record is rewritten."""
    keep = {k: prev[k] for k in ("session_id", "agent_key", "last_active_at") if install_state.is_managed(prev) and k in prev}

    def save(startup):
        install_state.save({**keep, "managed": True, "install_root": os.path.realpath(lay["root"]), "app_path": lay["exe"],
                            "version": VERSION, "installed_at": ctx.now(), "platform": ctx.system, "startup": startup,
                            **({"ingest_url": args[1]} if args else {})}, rpath)

    save(lay["startup"])
    startup = _register_and_start(ctx, lay, args)
    if startup != lay["startup"]:
        save(startup)
    return startup


# ---------------------------------------------------------------- status / notice
def status(ctx: Ctx | None = None, port: int = 8791) -> dict:
    """What `--status` prints: whether a managed install exists, its version and root, and whether an agent answers."""
    ctx = ctx or Ctx()
    rec = install_state.load(record_path(ctx))
    managed = install_state.is_managed(rec)
    h = ctx.health(port)
    return {"installed": managed, "version": VERSION, "installed_version": (rec or {}).get("version") if managed else None,
            "root": (rec or {}).get("install_root") if managed else None, "running": bool(h and h.get("ok")),
            "running_version": (h or {}).get("version"), "this_copy_installed": running_from_install(ctx)}


def notify(message: str, ctx: Ctx | None = None, ctypes_mod=None, out=None) -> str:
    """A small native "installed" message. The text is passed as data (osascript argv, MessageBoxW argument), never
    spliced into a script. Returns which channel was used."""
    ctx = ctx or Ctx()
    if ctx.system == "Darwin":
        script = ['-e', 'on run argv', '-e',
                  'display dialog (item 1 of argv) with title "SkillBrew Proctor" buttons {"OK"} default button 1 giving up after 60',
                  '-e', 'end run', message]
        if ctx.run(["osascript", *script]) == 0:
            return "osascript"
    elif ctx.system == "Windows":
        try:
            ct = ctypes_mod or __import__("ctypes")
            ct.windll.user32.MessageBoxW(None, message, "SkillBrew Proctor", 0x40 | 0x40000)  # MB_ICONINFORMATION | MB_TOPMOST
            return "messagebox"
        except (AttributeError, OSError, ImportError):
            pass
    else:
        env = ctx.session_env()
        if env.get("DISPLAY") or env.get("WAYLAND_DISPLAY"):
            if ctx.run(["zenity", "--info", "--title=SkillBrew Proctor", "--no-wrap", "--text", message], env=env) == 0:
                return "zenity"
            if ctx.run(["notify-send", "SkillBrew Proctor", message], env=env) == 0:
                return "notify-send"
    stream = out if out is not None else sys.stdout
    if stream is not None:
        print(message, file=stream)
    return "stdout"


def install_and_notify(ctx: Ctx | None = None, ingest_url: str | None = None, out=None) -> dict:
    """The no-argument double-click path: install, then tell the candidate they can go back to the test."""
    ctx = ctx or Ctx()
    res = install(ctx, ingest_url)
    if res.get("ok"):
        res["notice"] = notify(INSTALLED_MESSAGE, ctx, out=out)
    else:
        notify("SkillBrew Proctor could not be installed: " + str(res.get("reason")), ctx, out=out)
    return res


def uninstall(ctx: Ctx | None = None, dry_run: bool = False) -> dict:
    """`--uninstall`: remove the managed install described by install.json (uninstaller.perform does every check).
    With dry_run the OS tools are not run (ctx.run records them), so only files under the Ctx's HOME change."""
    ctx = ctx or Ctx()
    rpath = record_path(ctx)
    run = (lambda cmd, check=False, detach=False, env=None: ctx.run(cmd, env=env)) if dry_run else None
    return uninstaller.perform(install_state.load(rpath) or {}, run=run, self_path=ctx.exe, home=ctx.home, record_path=rpath)


class DryRun:
    """`--dry-run`: an OS-tool runner / process starter that only records what it would have done (exit code 0)."""

    def __init__(self):
        self.calls: list[list[str]] = []

    def run(self, cmd, env=None):
        self.calls.append(list(cmd))
        return 0

    def spawn(self, argv):
        self.calls.append(["<start>", *argv])
