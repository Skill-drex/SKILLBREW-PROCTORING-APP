"""Read-only system probes for the proctor agent. Python standard library only.

Every probe returns plain data and never raises: a missing tool or a permission error becomes
{"error": "..."} so one failing probe cannot stop the others. Parsing is split from command execution
(the parse_* functions) so it is unit-testable on captured output from each OS.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import platform
import re
import subprocess
import time

import toolrun

SYSTEM = platform.system()  # "Darwin" | "Windows" | "Linux"

# ---------------------------------------------------------------- catalogues
# (regex on the process name or command line, label). Names are matched case-insensitively.
REMOTE_ACCESS = [
    (r"anydesk", "AnyDesk"), (r"teamviewer", "TeamViewer"), (r"jump ?desktop|jumpconnect|jump-connect", "Jump Desktop"),
    (r"remoting_host|chromeremotedesktop|remote ?desktop ?host", "Chrome Remote Desktop host"), (r"rustdesk", "RustDesk"),
    (r"\bparsecd?\b", "Parsec"), (r"splashtop|srstreamer|srservice", "Splashtop"), (r"vncserver|x11vnc|vncagent|winvnc|tvnserver|realvnc", "VNC server"),
    (r"remotepc", "RemotePC"), (r"logmein|lmiguardian", "LogMeIn"), (r"gotomypc|g2comm", "GoTo"), (r"screenconnect|connectwise", "ScreenConnect"),
    (r"zohoassist|zaservice", "Zoho Assist"), (r"ammyy", "Ammyy Admin"), (r"supremo", "Supremo"), (r"dwagent|dwservice", "DWService"),
    (r"nxserver|nxnode|nomachine", "NoMachine"), (r"\bscreensharingd\b", "macOS Screen Sharing"),
    (r"ardagent|applevncserver", "Apple Remote Desktop"), (r"\bxrdp\b", "xrdp"), (r"meshagent", "MeshCentral"),
    (r"getscreen", "Getscreen"), (r"ultraviewer", "UltraViewer"), (r"hoptodesk", "HopToDesk"), (r"aweray|awesun", "AweSun"),
]
# The candidate's own RDP / VNC *client* window controlling some other machine.
REMOTE_CLIENT = [(r"\bmstsc\b", "Windows Remote Desktop client"), (r"microsoft remote desktop|windows app\b", "Microsoft Remote Desktop client"),
                 (r"screen sharing\.app|\bscreen sharing\b", "macOS Screen Sharing client"), (r"vncviewer|tigervnc", "VNC viewer")]
SCREEN_CAPTURE = [
    (r"\bobs\b|obs-studio|obs64", "OBS Studio"), (r"manycam", "ManyCam"), (r"snap camera", "Snap Camera"), (r"xsplit", "XSplit"),
    (r"\bloom\b", "Loom"), (r"cleanshot", "CleanShot"), (r"camtasia", "Camtasia"), (r"screenflow", "ScreenFlow"), (r"bandicam", "Bandicam"),
    (r"camo\b|reincubate", "Camo virtual camera"), (r"mmhmm", "mmhmm"), (r"deepfacelive|facefusion|avatarify|deep-live-cam", "Face-swap tool"),
]
# AI interview copilots and assistants; overlays that are invisible to screen share are the main threat.
PROHIBITED = [
    (r"cluely", "Cluely"), (r"interview ?coder", "Interview Coder"), (r"final ?round", "Final Round AI"), (r"lockedin", "LockedIn AI"),
    (r"parakeet", "ParakeetAI"), (r"interview ?solver", "Interview Solver"), (r"leetcode ?wizard", "LeetCode Wizard"),
    (r"\bchatgpt\b", "ChatGPT"), (r"^claude$|^claude\b", "Claude"), (r"\bcopilot\b", "Copilot"), (r"perplexity", "Perplexity"),
    (r"\bgemini\b", "Gemini"), (r"\bcursor\b", "Cursor"), (r"\bzoom\.us\b|\bzoom\b", "Zoom"), (r"\bms-?teams\b|microsoft teams", "Teams"),
    (r"\bdiscord\b", "Discord"), (r"\bslack\b", "Slack"), (r"whatsapp", "WhatsApp"), (r"telegram", "Telegram"), (r"\bskype\b", "Skype"),
]
VM_HOST_APPS = [(r"virtualbox|vboxheadless", "VirtualBox"), (r"vmware", "VMware"), (r"prl_client_app|parallels", "Parallels"),
                (r"\butm\b", "UTM"), (r"qemu-system", "QEMU")]

# TCP ports used by remote-access protocols: an ESTABLISHED connection on one of them is a live remote session;
# a LISTEN on one means a remote-access server is enabled on this machine.
REMOTE_PORTS = {3389: "RDP", 5900: "VNC/ARD", 5901: "VNC", 5902: "VNC", 5903: "VNC", 3283: "Apple Remote Desktop",
                5938: "TeamViewer", 7070: "AnyDesk", 6568: "AnyDesk", 21115: "RustDesk", 21116: "RustDesk", 21117: "RustDesk",
                21118: "RustDesk", 21119: "RustDesk", 4172: "PCoIP", 4000: "NoMachine", 8200: "GoTo", 6783: "Splashtop",
                6784: "Splashtop", 6785: "Splashtop"}

# Exact (lower-case) product names of the virtual keyboards / mice that remote-access tools install. An exact allowlist on
# purpose: a regex on "virtual|remote|karabiner|universal control" matches ordinary keyboards, KVMs and remappers.
# The names are what these tools register; treat additions as data to be verified on a real install.
VIRTUAL_HID_NAMES = {
    "jump desktop virtual mouse", "jump desktop virtual keyboard", "jump desktop virtual hid",
    "parsec virtual keyboard", "parsec virtual mouse", "parsec virtual usb adapter",
    "anydesk virtual keyboard", "anydesk virtual mouse", "teamviewer virtual keyboard", "teamviewer virtual mouse",
    "splashtop virtual keyboard", "splashtop virtual mouse", "rustdesk virtual keyboard", "rustdesk virtual mouse",
    "chrome remote desktop virtual keyboard", "chrome remote desktop virtual mouse",
}
# Short tokens (obs, ndi, idd, luna, camo, duet, jump) need word boundaries: as bare substrings they match ordinary names
# ("Standing desk cam", "Hidden", "Jobs").
VIRTUAL_DISPLAY = re.compile(r"virtual|dummy|headless|\bjump ?desktop|betterdisplay|deskreen|spacedesk|\bduet\b|sidecar|airplay|displaylink|"
                             r"parsec|splashtop|\bidd\b|indirect display|\bluna\b", re.I)
VIRTUAL_CAMERA = re.compile(r"\bobs\b|virtual|manycam|snap camera|xsplit|mmhmm|\bcamo\b|droidcam|epoccam|\bndi\b|e2esoft|splitcam|"
                            r"deepfacelive|avatarify|youcam", re.I)


def _prepare(cmd: list[str], timeout: float):
    """(resolved argv, clamped timeout, error). The tool is resolved to its absolute system path (toolrun) and the
    timeout is capped at the scan deadline of this thread."""
    exe = toolrun.resolve_tool(cmd[0], SYSTEM)
    if not exe:
        return None, None, f"{cmd[0]} not found"
    t = toolrun.clamp_timeout(timeout)
    if t is None:
        return None, None, "scan deadline exceeded"
    return [exe, *cmd[1:]], t, None


def run(cmd: list[str], timeout: float = 8.0, env: dict | None = None) -> tuple[str, str | None]:
    """stdout and an error (None on exit 0). The child gets a fixed minimal environment (plus `env`), never ours."""
    argv, t, err = _prepare(cmd, timeout)
    if err:
        return "", err
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=t, errors="replace",
                           env=toolrun.safe_env(SYSTEM, env), cwd=toolrun.safe_cwd(SYSTEM))
        return r.stdout, None if r.returncode == 0 else (r.stderr.strip()[:200] or f"exit {r.returncode}")
    except (subprocess.TimeoutExpired, OSError) as e:
        return "", str(e)[:200]


def run_all(cmd: list[str], timeout: float = 8.0) -> tuple[str, int | None]:
    """stdout + stderr together and the exit code (codesign -d writes everything to stderr). rc None = could not run."""
    argv, t, err = _prepare(cmd, timeout)
    if err:
        return "", None
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=t, errors="replace",
                           env=toolrun.safe_env(SYSTEM), cwd=toolrun.safe_cwd(SYSTEM))
        return r.stdout + r.stderr, r.returncode
    except (subprocess.TimeoutExpired, OSError):
        return "", None


_TTL_CACHE: dict = {}


def run_cached(cmd: list[str], ttl: float, timeout: float = 8.0, clock=None) -> tuple[str, str | None]:
    """run() whose successful output is reused for `ttl` seconds (system_profiler costs 0.3-1 s per call)."""
    key = tuple(cmd)
    hit = _TTL_CACHE.get(key)
    now = (clock or time.monotonic)()
    if hit and now - hit[0] < ttl:
        return hit[1], None
    out, err = run(cmd, timeout=timeout)
    if not err:
        _TTL_CACHE[key] = (now, out)
    return out, err


def redact_path(path: str | None, home: str | None = None) -> str | None:
    """An executable path with the user's home directory replaced by "~" (macOS /Users/<name>, Windows
    C:\\Users\\<name>, Linux /home/<name>), so the account name is not sent."""
    if not path:
        return path
    home = home if home is not None else os.path.expanduser("~")
    if home and len(home) > 1 and (path == home or path.startswith(home.rstrip("/\\") + ("\\" if "\\" in home else "/"))):
        return "~" + path[len(home.rstrip("/\\")):]
    return re.sub(r"^(/Users/|/home/|[A-Za-z]:\\Users\\)[^/\\]+", "~", path, flags=re.I)


def _match(catalogue, text: str) -> str | None:
    for pattern, label in catalogue:
        if re.search(pattern, text, re.I):
            return label
    return None


# ---------------------------------------------------------------- browser automation
# A Chromium browser started with a DevTools debugging endpoint can be driven by any local script (Puppeteer, CDP
# `Input.insertText`): it types into the test without key events the page guard could stop.
#
# Only the browser's own executable counts: its file name (lower case, no ".exe") must be exactly one of these. The
# command line's arguments never decide it, so `node puppeteer.js --remote-debugging-port=9222`, a path argument that
# mentions "chrome", or a tool's own binary is not a browser. Linux truncates `comm` to 15 characters
# ("chromium-browse").
DEBUG_BROWSERS = frozenset({
    "google chrome", "google chrome beta", "google chrome dev", "google chrome canary", "google chrome for testing",
    "chrome", "chromium", "chromium-browser", "chromium-browse",
    "msedge", "microsoft edge", "microsoft edge beta", "microsoft edge dev", "microsoft edge canary",
    "brave", "brave browser", "brave-browser", "brave browser beta", "brave browser nightly",
})
DEBUG_FLAG = re.compile(r"--remote-debugging-(port|pipe)(=(\d+))?", re.I)
# A headless instance (Playwright / Puppeteer test runs, chrome-headless-shell) has no window: it is a separate browser
# from the one the test is open in and cannot type into it, so it is not a finding.
# Only the real headless modes count (`--headless`, `=new`, `=old`, `=chrome`); any other value is not trusted.
HEADLESS_FLAG = re.compile(r"(^|\s)--headless(=(new|old|chrome|true|1))?(\s|$)", re.I)
# Not determinable from a process list: whether a headed debuggable browser is the test browser itself or a second
# instance. Both are flagged, since either can script the test; a developer's headed automation run during a sitting
# is therefore still a finding. A browser binary copied under another file name is not recognised (false negative).


def _exe_from_cmdline(cmd: str) -> str | None:
    """Best-effort executable path from a full command line, for rows with no separate executable path. A quoted
    first token is taken as is; otherwise the text before the first " --" is the path (paths may hold spaces), unless
    it carries a second path argument (" /x", " C:\\x"), in which case it is not trusted and None is returned."""
    cmd = cmd.strip()
    if cmd.startswith('"'):
        end = cmd.find('"', 1)
        return cmd[1:end] if end > 0 else None
    head = cmd.split(" --", 1)[0].strip()
    if re.search(r"\s(/|[A-Za-z]:[\\/]|\\\\)", head):
        return None
    return head or None


def exe_basename(path: str) -> str:
    """Lower-case file name of an executable path, without ".exe"."""
    exe = (path or "").replace("\\", "/").rstrip("/").split("/")[-1]
    return re.sub(r"\.exe$", "", exe, flags=re.I).strip().lower()


def parse_debuggable_browsers(procs: list[dict]) -> list[dict]:
    """procs: [{pid, cmd, exe?}] with full command lines (exe: the executable path or name, when the OS gives it
    separately). -> [{pid, browser, flag, port}] for headed browsers with a debug endpoint."""
    found = []
    for p in procs:
        cmd = p.get("cmd", "")
        flag = DEBUG_FLAG.search(cmd)
        # Renderer / GPU child processes inherit no debug flag; only the browser process carries it.
        if not flag or "--type=" in cmd or HEADLESS_FLAG.search(cmd):
            continue
        exe = p.get("exe") or _exe_from_cmdline(cmd)
        name = exe_basename(exe) if exe else ""
        if name not in DEBUG_BROWSERS:
            continue
        found.append({"pid": p["pid"], "browser": name, "flag": f"remote-debugging-{flag.group(1).lower()}",
                      "port": int(flag.group(3)) if flag.group(3) else None})
    return found


def parse_pid_exe_cmd(out: str) -> list[dict]:
    """Rows "pid<TAB>exe<TAB>command line" (Windows probe) -> [{pid, exe, cmd}]; other rows are read as "pid cmd"."""
    procs = []
    for line in out.splitlines():
        m = re.match(r"\s*(\d+)\t([^\t]*)\t(.*)$", line)
        if m:
            procs.append({"pid": int(m.group(1)), "exe": m.group(2).strip(), "cmd": m.group(3).strip()})
        else:
            procs.extend(parse_ps(line))
    return procs


def browser_automation_probe() -> dict:
    if SYSTEM == "Windows":
        out, err = run(["powershell", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ExecutablePath)`t$($_.CommandLine)\" }"],
                       timeout=15)
        procs = parse_pid_exe_cmd(out)
    else:
        out, err = run(["ps", "-axww", "-o", "pid=,args="])
        procs = parse_ps(out)
        # The executable separately from its arguments: macOS `comm` is its path, Linux `comm` its (15-char) name.
        names, _ = run(["ps", "-axo", "pid=,comm="]) if procs else ("", None)
        exe_of = {r["pid"]: r["cmd"] for r in parse_ps(names)}
        procs = [{**r, "exe": exe_of[r["pid"]]} if exe_of.get(r["pid"]) else r for r in procs]
    result = {"debuggable": parse_debuggable_browsers(procs)}
    if err:
        result["error"] = err
    return result


# ---------------------------------------------------------------- processes
def parse_ps(out: str) -> list[dict]:
    procs = []
    for line in out.splitlines():
        m = re.match(r"\s*(\d+)\s+(.*)$", line)
        if m:
            procs.append({"pid": int(m.group(1)), "cmd": m.group(2).strip()})
    return procs


def parse_tasklist_csv(out: str) -> list[dict]:
    procs = []
    for line in out.splitlines():
        parts = [p.strip('"') for p in re.findall(r'"[^"]*"', line)]
        if len(parts) >= 2 and parts[1].isdigit():
            procs.append({"pid": int(parts[1]), "cmd": parts[0]})
    return procs


PS_DETAILED = re.compile(r"^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*?)\s*$")


def _iso_utc(t: dt.datetime) -> str:
    return t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_ps_detailed(out: str) -> list[dict]:
    """`ps -axo pid=,ppid=,lstart=,comm=` (run with LC_ALL=C) -> [{pid, ppid, started_at (UTC ISO or None), cmd}]."""
    procs = []
    for line in out.splitlines():
        m = PS_DETAILED.match(line)
        if not m:
            continue
        try:
            started = _iso_utc(dt.datetime.strptime(" ".join(m.group(3).split()), "%a %b %d %H:%M:%S %Y"))  # naive = local time
        except ValueError:
            started = None
        procs.append({"pid": int(m.group(1)), "ppid": int(m.group(2)), "started_at": started, "cmd": m.group(4)})
    return procs


def _cim_date(v) -> str | None:
    """Win32_Process.CreationDate as ConvertTo-Json renders it: "/Date(1700000000000)/" (PowerShell 5.1), an ISO string
    (PowerShell 7) or {"value": "/Date(..)/", "DateTime": ...}."""
    if isinstance(v, dict):
        v = v.get("value") or v.get("DateTime")
    if isinstance(v, (int, float)):
        return _iso_utc(dt.datetime.fromtimestamp(v / 1000, dt.timezone.utc))
    if not isinstance(v, str):
        return None
    m = re.match(r"/Date\((-?\d+)", v)
    if m:
        return _iso_utc(dt.datetime.fromtimestamp(int(m.group(1)) / 1000, dt.timezone.utc))
    m = re.match(r"^(\d{14})\.\d+([+-]\d{3})$", v)  # DMTF: 20251120120000.000000+330 (UTC offset in minutes)
    if m:
        t = dt.datetime.strptime(m.group(1), "%Y%m%d%H%M%S") - dt.timedelta(minutes=int(m.group(2)))
        return _iso_utc(t.replace(tzinfo=dt.timezone.utc))
    try:
        t = dt.datetime.fromisoformat(v.replace("Z", "+00:00"))
        return _iso_utc(t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc))
    except ValueError:
        return None


def parse_win32_process_json(out: str) -> list[dict]:
    """`Get-CimInstance Win32_Process | Select ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate | ConvertTo-Json`
    (one object or a list) -> [{pid, ppid, started_at, cmd}], cmd = ExecutablePath, or Name when the path is hidden (system)."""
    try:
        data = json.loads(out)
    except ValueError:
        return []
    procs = []
    for d in data if isinstance(data, list) else [data]:
        if isinstance(d, dict) and isinstance(d.get("ProcessId"), int):
            procs.append({"pid": d["ProcessId"], "ppid": d.get("ParentProcessId") or 0, "started_at": _cim_date(d.get("CreationDate")),
                          "cmd": d.get("ExecutablePath") or d.get("Name") or ""})
    return procs


def parse_win32_process_csv(out: str) -> list[dict]:
    """Same query piped to ConvertTo-Csv -NoTypeInformation (header: "ProcessId","ParentProcessId",...)."""
    import csv
    import io
    procs = []
    for d in csv.DictReader(io.StringIO(out)):
        if (d.get("ProcessId") or "").isdigit():
            procs.append({"pid": int(d["ProcessId"]), "ppid": int(d.get("ParentProcessId") or 0), "started_at": _cim_date(d.get("CreationDate")),
                          "cmd": d.get("ExecutablePath") or d.get("Name") or ""})
    return procs


def list_processes() -> tuple[list[dict], str | None]:
    """[{pid, ppid, started_at, cmd}]: cmd is the executable path (macOS), its name (Linux, max 15 chars) or the path (Windows)."""
    if SYSTEM == "Windows":
        out, err = run(["powershell", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | "
                        "Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate | ConvertTo-Json -Compress"], timeout=20)
        procs = parse_win32_process_json(out)
        if procs:
            return procs, err
        out, err = run(["tasklist", "/fo", "csv", "/nh"])
        return parse_tasklist_csv(out), err
    out, err = run(["ps", "-axo", "pid=,ppid=,lstart=,comm="], env={"LC_ALL": "C"})
    return parse_ps_detailed(out), err


def process_name(cmd: str) -> str:
    """App-bundle name ("/Applications/Jump Desktop.app/Contents/MacOS/x" -> "Jump Desktop") or the executable's file
    name. Arguments and directory names are ignored: a path or a flag mentioning "claude" is not the Claude app."""
    path = cmd.replace("\\", "/")
    apps = re.findall(r"([^/]+)\.app/", path)
    if apps:
        return apps[0]
    exe = path.split("/")[-1] if "/" in path else path
    return re.sub(r"\.exe$", "", exe, flags=re.I).strip()


def classify_processes(procs: list[dict], self_pid: int | None = None) -> dict[str, list[dict]]:
    found: dict[str, dict[str, dict]] = {"remote_access": {}, "remote_client": {}, "screen_capture": {}, "prohibited": {}, "vm_host": {}}
    for p in procs:
        if p["pid"] == self_pid:
            continue
        name = process_name(p["cmd"])
        hay = name
        # Apple's own daemons share names with products (CoreParsec's `parsecd` is Spotlight, not Parsec).
        system_path = p["cmd"].startswith(("/System/", "/usr/libexec/", "/usr/sbin/")) and not re.search(r"screensharingd|ardagent|applevncserver", name, re.I)
        for key, cat in (("remote_access", REMOTE_ACCESS), ("remote_client", REMOTE_CLIENT), ("screen_capture", SCREEN_CAPTURE),
                         ("prohibited", PROHIBITED), ("vm_host", VM_HOST_APPS)):
            label = None if (system_path and key == "remote_access") else _match(cat, hay)
            if label:
                found[key].setdefault(label, {"name": label, "pids": [], "example": name[:80]})["pids"].append(p["pid"])
                break
    return {k: sorted(v.values(), key=lambda x: x["name"]) for k, v in found.items()}


# ---------------------------------------------------------------- network
def _lsof_command(name: str) -> str:
    """lsof escapes spaces and non-ASCII bytes in the command column as \\xNN."""
    return re.sub(r"\\x([0-9a-fA-F]{2})", lambda m: chr(int(m.group(1), 16)), name)


def parse_lsof(out: str) -> list[dict]:
    """`lsof -nP -iTCP` -> [{proc, pid, local_port, remote, remote_port, state}]."""
    conns = []
    for line in out.splitlines()[1:]:
        m = re.search(r"TCP (\S+?):(\d+)(?:->(\S+?):(\d+))? \((\w+)\)", line)
        cols = line.split()
        if m and len(cols) > 1 and cols[1].isdigit():
            conns.append({"proc": _lsof_command(cols[0]), "pid": int(cols[1]), "local_port": int(m.group(2)), "remote": m.group(3),
                          "remote_port": int(m.group(4)) if m.group(4) else None, "state": m.group(5)})
    return conns


def parse_netstat_windows(out: str) -> list[dict]:
    """`netstat -ano -p TCP` -> same shape as parse_lsof (state LISTENING is normalised to LISTEN)."""
    conns = []
    for line in out.splitlines():
        m = re.match(r"\s*TCP\s+(\S+):(\d+)\s+(\S+):(\d+)\s+(\w+)(?:\s+(\d+))?", line)
        if m:
            state = m.group(5).upper()
            conns.append({"proc": "", "pid": int(m.group(6)) if m.group(6) else None, "local_port": int(m.group(2)), "remote": m.group(3),
                          "remote_port": int(m.group(4)), "state": "LISTEN" if state == "LISTENING" else state})
    return conns


LOOPBACK = ("127.0.0.1", "[::1]", "::1", "localhost")


def remote_connections(conns: list[dict], remote_apps: list[dict]) -> dict:
    """Pure. conns from parse_lsof / parse_netstat_windows; remote_apps = classify_processes(...)["remote_access"].

    A socket is attributed to an app only through its pid -> the process table entry classify_processes matched by
    executable path, which already exempts Apple's own system binaries (CoreParsec's /usr/libexec/parsecd is not
    Parsec). lsof's command column is never used: it is a 9-character process name, not a path.

    established: INBOUND TCP connections owned by a catalogued remote-access process, i.e. the local port is that
      app's own listening port (or a well-known remote-access port) and the peer is not this machine. One entry per
      (app, local port). This is context, not proof of a live session: a LAN peer probing an idle AnyDesk, or an ARD
      console polling 3283, also connects inbound (remote_live decides "live"). An outbound connection (ephemeral
      local port to some remote port) is not evidence of anything: idle remote-access apps keep one to their relay.
    listening: a LISTEN socket owned by a catalogued process, or on a well-known remote-access port (context only).
    """
    by_pid = {pid: a["name"] for a in remote_apps for pid in a["pids"]}

    def owner(c):
        return by_pid.get(c.get("pid"))

    own_listen: dict[str, set] = {}
    for c in conns:
        if c["state"] == "LISTEN" and owner(c):
            own_listen.setdefault(owner(c), set()).add(c["local_port"])
    live: dict[tuple, dict] = {}
    listening: dict[tuple, dict] = {}
    for c in conns:
        app = owner(c)
        if c["state"] == "LISTEN" and (app or c["local_port"] in REMOTE_PORTS):
            label = app or REMOTE_PORTS[c["local_port"]]
            listening[(label, c["local_port"])] = {"app": label, "port": c["local_port"], "protocol": REMOTE_PORTS.get(c["local_port"], label)}
        elif c["state"] == "ESTABLISHED" and app and c["remote"] and c["remote"] not in LOOPBACK:
            if c["local_port"] in own_listen.get(app, ()) or c["local_port"] in REMOTE_PORTS:
                e = live.setdefault((app, c["local_port"]), {"app": app, "port": c["local_port"], "protocol": REMOTE_PORTS.get(c["local_port"], app),
                                                             "direction": "inbound", "peers": [], "pids": []})
                if c["remote"] not in e["peers"]:
                    e["peers"].append(c["remote"])
                if c.get("pid") is not None and c["pid"] not in e["pids"]:
                    e["pids"].append(c["pid"])
    return {"established": list(live.values()), "listening": list(listening.values())}


def network_probe(remote_apps: list[dict] | None = None) -> dict:
    if SYSTEM == "Windows":
        out, err = run(["netstat", "-ano", "-p", "TCP"])
        conns = parse_netstat_windows(out)
    else:
        out, err = run(["lsof", "-nP", "-iTCP"], timeout=10)
        conns = parse_lsof(out)
    res = remote_connections(conns, remote_apps or [])
    if err and not conns:
        res["error"] = err
    return res


# ---------------------------------------------------------------- remote session (is THIS session remote?)
def remote_session_probe() -> dict:
    """Windows only: SM_REMOTESESSION is set by the OS when this desktop is an RDP session. The agent's own environment
    (SSH_CONNECTION, DISPLAY, SESSIONNAME) is not evidence. On macOS a Screen Sharing session shows up as an inbound
    ESTABLISHED connection (see remote_connections)."""
    reasons = []
    if SYSTEM == "Windows":
        try:
            import ctypes
            if ctypes.windll.user32.GetSystemMetrics(0x1000):  # SM_REMOTESESSION
                reasons.append("SM_REMOTESESSION")
        except Exception:  # noqa: BLE001
            pass
    return {"remote": bool(reasons), "reasons": reasons}


# ---------------------------------------------------------------- displays
DISPLAYS_TTL_S = 10.0  # system_profiler is slow; with two-scan hysteresis a monitor change is still reported within ~20 s
def parse_macos_displays(out: str) -> list[dict]:
    try:
        data = json.loads(out)
    except ValueError:
        return []
    shown = []
    for gpu in data.get("SPDisplaysDataType", []):
        for d in gpu.get("spdisplays_ndrvs", []):
            shown.append({"name": d.get("_name", ""), "resolution": d.get("_spdisplays_resolution") or d.get("_spdisplays_pixels", ""),
                          "builtin": d.get("spdisplays_connection_type") == "spdisplays_internal" or "LCD" in d.get("_name", ""),
                          "mirror": d.get("spdisplays_mirror") == "spdisplays_on"})
    return shown


def parse_xrandr_mirroring(out: str) -> bool:
    """`xrandr --listmonitors` rows ("0: +*eDP-1 1920/344x1080/193+0+0  eDP-1"): two monitors at the same place mirror."""
    spots = re.findall(r"\d+/\d+x\d+/\d+([+-]\d+[+-]\d+)", out)
    return len(spots) != len(set(spots))


def windows_mirroring() -> bool | None:  # pragma: no cover - needs Windows
    """Duplicated screens: two active display paths that start at the same source. None when it cannot be read."""
    import ctypes

    class Path(ctypes.Structure):  # DISPLAYCONFIG_PATH_INFO, only the start of the source part is read
        _fields_ = [("adapter_low", ctypes.c_uint32), ("adapter_high", ctypes.c_int32), ("source_id", ctypes.c_uint32),
                    ("rest", ctypes.c_byte * 60)]

    class Mode(ctypes.Structure):  # DISPLAYCONFIG_MODE_INFO
        _fields_ = [("raw", ctypes.c_uint64 * 8)]

    u = ctypes.windll.user32
    paths, modes = ctypes.c_uint32(), ctypes.c_uint32()
    only_active = 2
    if u.GetDisplayConfigBufferSizes(only_active, ctypes.byref(paths), ctypes.byref(modes)):
        return None
    pa, ma = (Path * paths.value)(), (Mode * modes.value)()
    if u.QueryDisplayConfig(only_active, ctypes.byref(paths), pa, ctypes.byref(modes), ma, None):
        return None
    sources = [(p.adapter_low, p.adapter_high, p.source_id) for p in pa[: paths.value]]
    return len(sources) != len(set(sources))


def mirroring_probe(displays: dict) -> bool | None:
    """Is the screen mirrored to another one? None when this system cannot tell (Wayland, a failed call)."""
    try:
        if SYSTEM == "Darwin":
            return None if displays.get("error") else any(d.get("mirror") for d in displays.get("displays", []))
        if SYSTEM == "Windows":
            return windows_mirroring()
        if SYSTEM == "Linux" and not os.environ.get("WAYLAND_DISPLAY"):
            out, err = run(["xrandr", "--listmonitors"])
            return None if err else parse_xrandr_mirroring(out)
    except Exception:  # noqa: BLE001 - never let one probe stop the scan
        return None
    return None


def displays_probe() -> dict:
    if SYSTEM == "Darwin":
        out, err = run_cached(["system_profiler", "SPDisplaysDataType", "-json"], DISPLAYS_TTL_S, timeout=15)
        ds = parse_macos_displays(out)
    elif SYSTEM == "Windows":
        out, err = run(["powershell", "-NoProfile", "-Command",
                        "Get-CimInstance -Namespace root\\wmi -ClassName WmiMonitorID | ForEach-Object { ($_.UserFriendlyName | ? {$_ -ne 0} | % {[char]$_}) -join '' }"])
        ds = [{"name": n.strip(), "builtin": False} for n in out.splitlines() if n.strip()]
    else:
        out, err = run(["xrandr", "--listmonitors"])
        ds = [{"name": line.split()[-1], "builtin": "eDP" in line or "LVDS" in line} for line in out.splitlines()[1:] if line.strip()]
    res = {"count": len(ds), "displays": ds, "virtual": [d["name"] for d in ds if VIRTUAL_DISPLAY.search(d.get("name", ""))]}
    if err and not ds:
        res["error"] = err
    return res


# ---------------------------------------------------------------- input devices
HIDUTIL_ROW = re.compile(r"^(0x[0-9a-fA-F]+)\s+(0x[0-9a-fA-F]+)\s+(0x[0-9a-fA-F]+)\s+(\d+)\s+(\d+)\s+(0x[0-9a-fA-F]+)\s+(\S+)\s+(\S+)\s+(.*?)\s+(\S+)\s+([01])\s*$")


def parse_hidutil(out: str) -> list[dict]:
    devices = {}
    for line in out.splitlines():
        m = HIDUTIL_ROW.match(line.strip())
        if not m:
            continue
        vid, pid, loc, page, usage, _reg, transport, cls, product, _ucls, builtin = m.groups()
        page, usage = int(page), int(usage)
        kind = "keyboard" if (page, usage) == (1, 6) else "pointer" if (page, usage) in ((1, 2), (1, 1)) else None
        if not kind:
            continue
        key = (vid, pid, loc, product, kind)
        devices[key] = {"kind": kind, "product": product if product != "(null)" else "", "vendor_id": vid, "product_id": pid,
                        "transport": transport, "class": cls, "builtin": builtin == "1"}
    return list(devices.values())


def parse_linux_input(text: str) -> list[dict]:
    devices = []
    for block in text.split("\n\n"):
        name = re.search(r'N: Name="([^"]*)"', block)
        handlers = re.search(r"H: Handlers=(.*)", block)
        if not name or not handlers:
            continue
        h = handlers.group(1)
        kind = "keyboard" if "kbd" in h and "event" in h and re.search(r"leds|sysrq", h + block) else "pointer" if "mouse" in h else None
        if kind:
            devices.append({"kind": kind, "product": name.group(1), "builtin": bool(re.search(r"AT Translated|i8042|Internal|Touchpad", name.group(1), re.I))})
    return devices


def parse_pnp_hid(line: str) -> dict:
    """"Keyboard|HID Keyboard Device|HID\\VID_046D&PID_C52B&MI_00\\7&..." -> device dict (ids as 0x hex like hidutil; transport from the instance prefix)."""
    cls, name, inst = (line.split("|") + ["", ""])[:3]
    ids = re.search(r"VID_([0-9A-Fa-f]{4}).*?PID_([0-9A-Fa-f]{4})", inst)
    return {"kind": "keyboard" if cls.strip().lower() == "keyboard" else "pointer", "product": name.strip(), "builtin": False,
            "vendor_id": hex(int(ids.group(1), 16)) if ids else None, "product_id": hex(int(ids.group(2), 16)) if ids else None,
            "transport": inst.split("\\")[0].strip() or None}


def input_probe() -> dict:
    if SYSTEM == "Darwin":
        out, err = run(["hidutil", "list"])
        devs = parse_hidutil(out)
    elif SYSTEM == "Windows":
        out, err = run(["powershell", "-NoProfile", "-Command",
                        "Get-PnpDevice -PresentOnly -Class Keyboard,Mouse | Where-Object Status -eq 'OK' | ForEach-Object { $_.Class + '|' + $_.FriendlyName + '|' + $_.InstanceId }"])
        devs = [parse_pnp_hid(line) for line in out.splitlines() if line.count("|") >= 1 and line.split("|")[1].strip()]
    else:
        try:
            with open("/proc/bus/input/devices") as f:
                devs, err = parse_linux_input(f.read()), None
        except OSError as e:
            devs, err = [], str(e)
    virtual = [d for d in devs if d.get("product", "").strip().lower() in VIRTUAL_HID_NAMES]
    external = [d for d in devs if not d.get("builtin") and d not in virtual]
    res = {"keyboards": sum(d["kind"] == "keyboard" for d in devs), "pointers": sum(d["kind"] == "pointer" for d in devs),
           "external": [{"kind": d["kind"], "product": d["product"], "vendor_id": d.get("vendor_id"), "product_id": d.get("product_id"),
                         "transport": d.get("transport")} for d in external],
           "virtual": [{"kind": d["kind"], "product": d["product"], "class": d.get("class", "")} for d in virtual]}
    if err and not devs:
        res["error"] = err
    return res


# ---------------------------------------------------------------- cameras / microphones (virtual devices)
VIRTUAL_AUDIO = re.compile(r"blackhole|soundflower|loopback|vb-audio|voicemeeter|virtual", re.I)


def is_virtual_media(name: str) -> bool:
    return bool(VIRTUAL_CAMERA.search(name or "") or VIRTUAL_AUDIO.search(name or ""))


def parse_macos_media(out: str) -> dict:
    """`system_profiler SPCameraDataType SPAudioDataType -json` -> {devices: [{name, kind}], default_input: name|None}.
    kind: camera | audio_input | audio_output. CoreAudio marks the default input with
    coreaudio_default_audio_input_device = spaudio_yes."""
    try:
        data = json.loads(out)
    except ValueError:
        return {"devices": [], "default_input": None}
    devices, default_input = [], None
    for c in data.get("SPCameraDataType", []) if isinstance(data, dict) else []:
        devices.append({"name": c.get("_name", ""), "kind": "camera"})
    for a in data.get("SPAudioDataType", []) if isinstance(data, dict) else []:
        for i in a.get("_items", []):
            name = i.get("_name", "")
            is_input = "coreaudio_device_input" in i or "coreaudio_default_audio_input_device" in i
            devices.append({"name": name, "kind": "audio_input" if is_input else "audio_output"})
            if i.get("coreaudio_default_audio_input_device") == "spaudio_yes":
                default_input = name
    return {"devices": devices, "default_input": default_input}


_SYSTEMTIME = re.compile(r"^[0-9A-Fa-f]{32}$")


def parse_mmdevices_capture(out: str) -> str | None:
    """`reg query HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Capture /s` -> the friendly name
    ("<endpoint> (<adapter>)", the same form Get-PnpDevice prints) of the default capture device, or None.
    Windows stamps the default device of each role with a SYSTEMTIME in "Role:0" (console); the active
    (DeviceState 1) endpoint with the newest Role:0 stamp is the default. UNVERIFIED on a real Windows machine."""
    devs: dict[str, dict] = {}
    cur = None
    for line in out.splitlines():
        if line.startswith("HKEY_"):
            m = re.search(r"\\Capture\\(\{[^\\]+\}\.\{[^\\]+\})(\\Properties)?\s*$", line.strip())
            cur = (m.group(1), bool(m.group(2))) if m else None
            if cur:
                devs.setdefault(cur[0], {})
            continue
        if not cur:
            continue
        parts = line.strip().split(None, 2)
        if len(parts) < 3:
            continue
        name, _typ, val = parts
        d = devs[cur[0]]
        if not cur[1] and name == "DeviceState":
            d["state"] = int(val, 16) if val.lower().startswith("0x") else None
        elif not cur[1] and name == "Role:0" and _SYSTEMTIME.match(val):
            b = bytes.fromhex(val)
            w = [int.from_bytes(b[i:i + 2], "little") for i in range(0, 16, 2)]
            d["role0"] = (w[0], w[1], w[3], w[4], w[5], w[6], w[7])  # year, month, day, hour, minute, second, ms
        elif cur[1] and name.lower() == "{a45c254e-df1c-4efd-8020-67d146a850e0},2":
            d["endpoint"] = val.strip()
        elif cur[1] and name.lower() == "{b3f8fa53-0004-438e-9003-51a46e139bfc},6":
            d["adapter"] = val.strip()
    live = [d for d in devs.values() if d.get("state") == 1 and d.get("role0")]
    if not live:
        return None
    best = max(live, key=lambda d: d["role0"])
    ep, ad = best.get("endpoint") or "", best.get("adapter") or ""
    return f"{ep} ({ad})" if ep and ad else (ep or ad or None)


MMDEVICES_CAPTURE = "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Capture"


def media_devices_probe() -> dict:
    """Cameras / microphones and which of them are virtual. A virtual driver that is merely installed (BlackHole,
    Loopback, VB-Audio, OBS Virtual Camera) is context; it is "active" only when it is the default input device the
    test page records from. A camera's "in use" state is not readable without a native helper, so virtual cameras are
    reported with active: false (the app that feeds them shows up as screen_capture_process)."""
    devices: list[dict] = []
    default_input = None
    if SYSTEM == "Darwin":
        out, _ = run(["system_profiler", "SPCameraDataType", "SPAudioDataType", "-json"], timeout=15)
        parsed = parse_macos_media(out)
        devices, default_input = parsed["devices"], parsed["default_input"]
    elif SYSTEM == "Windows":
        out, _ = run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                      "Get-PnpDevice -PresentOnly -Class Camera,Image,AudioEndpoint | ForEach-Object { $_.Class + '|' + $_.FriendlyName }"])
        for line in out.splitlines():
            cls, _, name = line.partition("|")
            if name.strip():
                devices.append({"name": name.strip(), "kind": "audio" if cls.strip().lower() == "audioendpoint" else "camera"})
        reg, _ = run(["reg", "query", MMDEVICES_CAPTURE, "/s"], timeout=8)
        default_input = parse_mmdevices_capture(reg)
    else:
        try:
            devices = [{"name": open(f"/sys/class/video4linux/{d}/name").read().strip(), "kind": "camera"}
                       for d in os.listdir("/sys/class/video4linux")]
        except OSError:
            pass
    names = [d["name"] for d in devices]
    virtual: dict[str, dict] = {}
    for d in devices:
        if is_virtual_media(d["name"]):
            active = bool(default_input) and d["name"] == default_input and d["kind"] in ("audio_input", "audio")
            v = virtual.setdefault(d["name"], {"name": d["name"], "kind": d["kind"], "active": False})
            v["active"] = v["active"] or active
            if active:
                v["kind"] = d["kind"]
    return {"devices": names[:20], "virtual": sorted(virtual), "virtual_devices": [virtual[k] for k in sorted(virtual)],
            "default_input": default_input}


# ---------------------------------------------------------------- virtual machine (are WE inside one?)
def vm_probe() -> dict:
    reasons = []
    if SYSTEM == "Darwin":
        out, _ = run(["sysctl", "-n", "kern.hv_vmm_present"])
        if out.strip() == "1":
            reasons.append("kern.hv_vmm_present=1")
        out, _ = run(["sysctl", "-n", "hw.model"])
        if re.search(r"vmware|parallels|virtual", out, re.I):
            reasons.append(f"hw.model={out.strip()}")
    elif SYSTEM == "Windows":
        out, _ = run(["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_ComputerSystem | ForEach-Object { $_.Manufacturer + ' ' + $_.Model })"])
        if re.search(r"vmware|virtualbox|virtual machine|kvm|qemu|xen|parallels|hyper-v", out, re.I):
            reasons.append(out.strip())
    else:
        for f in ("/sys/class/dmi/id/product_name", "/sys/class/dmi/id/sys_vendor"):
            try:
                v = open(f).read().strip()
                if re.search(r"vmware|virtualbox|kvm|qemu|xen|bochs|parallels|virtual", v, re.I):
                    reasons.append(v)
            except OSError:
                pass
    return {"vm": bool(reasons), "reasons": reasons}


def host_info() -> dict:
    return {"os": SYSTEM, "release": platform.release(), "machine": platform.machine(), "python": platform.python_version()}


# ================================================================ system checks
# New findings / heartbeat fields for the verdict engine: new_process, ai_tool_running, capture_excluded_window,
# input_counters, synthetic_input_os, hid_attached, frontmost_app. Only counts and identities, never key content or window titles.

BROWSER_BUNDLES = {"com.google.chrome", "com.google.chrome.canary", "com.brave.browser", "com.microsoft.edgemac", "org.chromium.chromium",
                   "com.apple.safari", "org.mozilla.firefox", "company.thebrowser.browser", "com.operasoftware.opera", "com.vivaldi.vivaldi",
                   "org.safeexambrowser.safeexambrowser"}
BROWSER_NAMES = re.compile(r"^(google chrome|chromium|brave browser|microsoft edge|msedge|chrome|brave|firefox|safari|opera|vivaldi|arc|safe exam browser)$", re.I)

# AI interview copilots / assistants. Identification order: code-signing team id, bundle id, then process name, so a binary
# renamed by the candidate is still found when its signature or bundle id is known. Context only, never a finding by itself.
# UNVERIFIED: team ids / bundle ids below are from memory and no AI app is installed on the dev Mac to check them with
# `codesign -dv`; a wrong id just means that match path never fires (the name fallback still does). Extend per install.
AI_TOOLS = [
    {"label": "Cluely", "name": r"cluely", "bundle_ids": [], "team_ids": []},
    {"label": "Interview Coder", "name": r"interview ?coder", "bundle_ids": [], "team_ids": []},
    {"label": "Final Round AI", "name": r"final ?round", "bundle_ids": [], "team_ids": []},
    {"label": "LockedIn AI", "name": r"lockedin", "bundle_ids": [], "team_ids": []},
    {"label": "ParakeetAI", "name": r"parakeet", "bundle_ids": [], "team_ids": []},
    {"label": "Interview Solver", "name": r"interview ?solver", "bundle_ids": [], "team_ids": []},
    {"label": "LeetCode Wizard", "name": r"leetcode ?wizard", "bundle_ids": [], "team_ids": []},
    {"label": "ChatGPT", "name": r"\bchatgpt\b", "bundle_ids": ["com.openai.chat"], "team_ids": ["2DC432GLL2"]},
    {"label": "Claude", "name": r"^claude$", "bundle_ids": ["com.anthropic.claudefordesktop"], "team_ids": ["Q6L2SF6YDW"]},
    {"label": "Copilot", "name": r"\bcopilot\b", "bundle_ids": [], "team_ids": []},
    {"label": "Perplexity", "name": r"perplexity", "bundle_ids": [], "team_ids": []},
    {"label": "Gemini", "name": r"\bgemini\b", "bundle_ids": [], "team_ids": []},
    {"label": "Cursor", "name": r"\bcursor\b", "bundle_ids": ["com.todesktop.230313mzl4w4u92"], "team_ids": ["VDXQ22DGB9"]},
]

from signing import (ALLOWLIST_ENV, CAPTURE_ALLOWLIST, DEV_FLAG_ENV, REQ_APPLE, REQ_APPLE_ISSUED, SYSTEM_PATH_PREFIXES,  # noqa: E402,F401
                     SignatureCache, allowlisted, bundle_id_of, dev_mode, is_system_path, load_capture_allowlist, parse_authenticode_json,
                     parse_codesign, signing_root)

SIGS = SignatureCache()


# ---- new processes
class NewProcessTracker:
    """Which processes started after the sitting began. The first update is the start set. A process is reported once it has been
    seen on `need` consecutive scans (so ps / codesign children and other sub-scan blips never appear), once per executable path,
    at most `cap` per sitting. The caller confirms each report with mark() (it may defer one while a signature is unresolved)."""

    def __init__(self, cap: int = 200, need: int = 2):
        self.cap, self.need = cap, need
        self.start: set | None = None
        self.pending: dict = {}
        self.done: set = set()
        self.paths: set = set()

    @staticmethod
    def key(p: dict):
        return (p["pid"], p.get("started_at") or p.get("cmd"))

    def update(self, procs: list[dict], ignore_pids: set | None = None) -> list[dict]:
        ignore = ignore_pids or set()
        if self.start is None:
            self.start = {self.key(p) for p in procs}
            return []
        seen, out, out_paths = set(), [], set()
        for p in procs:
            k = self.key(p)
            if k in self.start or k in self.done or p["pid"] in ignore or p.get("ppid") in ignore:
                continue
            seen.add(k)
            self.pending[k] = self.pending.get(k, 0) + 1
            if self.pending[k] >= self.need and len(self.done) < self.cap:
                if p["cmd"] in self.paths:
                    self.done.add(k)
                    self.pending.pop(k, None)
                elif p["cmd"] not in out_paths:  # several workers of one executable: one report
                    out_paths.add(p["cmd"])
                    out.append(p)
        for k in [k for k in self.pending if k not in seen]:
            del self.pending[k]
        return out

    def mark(self, p: dict):
        self.done.add(self.key(p))
        self.paths.add(p["cmd"])
        self.pending.pop(self.key(p), None)


def new_process_payload(p: dict, sig: dict) -> dict:
    return {"name": process_name(p["cmd"]), "path": redact_path(p["cmd"]), "pid": p["pid"], "ppid": p.get("ppid"), "started_at": p.get("started_at"),
            "team_id": sig.get("team_id"), "signer": sig.get("signer"), "signed": bool(sig.get("signed"))}


# ---- AI tools
def identify_ai_tool(path: str, sig: dict | None) -> dict | None:
    """Pure. -> {name, path, team_id, bundle_id, match} or None. match = "team_id" | "bundle_id" | "name" (first that hits)."""
    sig = sig or {}
    team, bundle, name = sig.get("team_id"), sig.get("bundle_id") or "", process_name(path)
    for tool in AI_TOOLS:
        how = ("team_id" if team and team in tool["team_ids"] else
               "bundle_id" if bundle and (bundle in tool["bundle_ids"] or re.search(tool["name"], bundle, re.I)) else
               "name" if re.search(tool["name"], name, re.I) else None)
        if how:
            return {"name": tool["label"], "path": path, "team_id": team, "bundle_id": bundle or None, "match": how}
    return None


def ai_tools_running(procs: list[dict], sigs: SignatureCache, self_pid: int | None = None, budget: int = 20) -> list[dict]:
    """One entry per AI tool. Looks up signatures of third-party executables (cached; `budget` subprocess lookups per call)."""
    cands = [p for p in procs if p["pid"] != self_pid and p["cmd"] and not is_system_path(p["cmd"])]
    sigs.resolve([p["cmd"] for p in cands], budget)
    found: dict[str, dict] = {}
    for p in cands:
        sig = sigs.get(p["cmd"]) or {"bundle_id": bundle_id_of(signing_root(p["cmd"]))}
        hit = identify_ai_tool(p["cmd"], sig)
        if hit and (hit["name"] not in found or hit["match"] == "team_id"):
            found[hit["name"]] = {**hit, "path": redact_path(hit["path"])}
    return sorted(found.values(), key=lambda h: h["name"])


# ---- frontmost app
def parse_lsappinfo(out: str) -> dict | None:
    name = re.search(r'"LSDisplayName"="([^"]*)"', out)
    bundle = re.search(r'"CFBundleIdentifier"="([^"]*)"', out)
    pid = re.search(r'"pid"=(\d+)', out)
    if not pid:
        return None
    return {"name": name.group(1) if name else None, "bundle_id": bundle.group(1) if bundle else None, "pid": int(pid.group(1))}


def frontmost_info(names_by_pid: dict | None = None) -> dict | None:
    """{name, bundle_id|None, pid} of the app in front (macOS: lsappinfo, Windows: GetForegroundWindow). No permission needed."""
    if SYSTEM == "Darwin":
        asn, _ = run(["lsappinfo", "front"], timeout=2)
        if not asn.strip():
            return None
        out, _ = run(["lsappinfo", "info", "-only", "name,bundleid,pid", asn.strip()], timeout=2)
        return parse_lsappinfo(out)
    if SYSTEM == "Windows":  # UNVERIFIED on a real Windows machine
        try:
            import ctypes
            from ctypes import wintypes
            u = ctypes.windll.user32
            pid = wintypes.DWORD(0)
            u.GetWindowThreadProcessId(u.GetForegroundWindow(), ctypes.byref(pid))
            return {"name": (names_by_pid or {}).get(pid.value), "bundle_id": None, "pid": pid.value} if pid.value else None
        except Exception:  # noqa: BLE001
            return None
    return None


def is_browser(front: dict | None) -> bool:
    return bool(front) and ((front.get("bundle_id") or "").lower() in BROWSER_BUNDLES or bool(BROWSER_NAMES.match(front.get("name") or "")))


# ---- window list (macOS CoreGraphics via ctypes)
class _Quartz:
    """Lazy ctypes bindings. Raises on anything but macOS; callers catch and omit the field."""
    ok = None

    def __init__(self):
        import ctypes
        import ctypes.util
        self.c = ctypes
        self.cg = ctypes.CDLL(ctypes.util.find_library("CoreGraphics"))
        self.cf = ctypes.CDLL(ctypes.util.find_library("CoreFoundation"))
        cf, cg = self.cf, self.cg
        vp = ctypes.c_void_p

        class CGRect(ctypes.Structure):
            _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double), ("w", ctypes.c_double), ("h", ctypes.c_double)]
        cf.CFArrayGetCount.restype, cf.CFArrayGetCount.argtypes = ctypes.c_long, [vp]
        cf.CFArrayGetValueAtIndex.restype, cf.CFArrayGetValueAtIndex.argtypes = vp, [vp, ctypes.c_long]
        cf.CFDictionaryGetValue.restype, cf.CFDictionaryGetValue.argtypes = vp, [vp, vp]
        cf.CFStringCreateWithCString.restype, cf.CFStringCreateWithCString.argtypes = vp, [vp, ctypes.c_char_p, ctypes.c_uint32]
        cf.CFStringGetCString.argtypes = [vp, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
        cf.CFNumberGetValue.argtypes = [vp, ctypes.c_int, vp]
        cf.CFRelease.argtypes = [vp]
        cg.CGWindowListCopyWindowInfo.restype, cg.CGWindowListCopyWindowInfo.argtypes = vp, [ctypes.c_uint32, ctypes.c_uint32]
        cg.CGGetActiveDisplayList.argtypes = [ctypes.c_uint32, vp, vp]
        cg.CGDisplayBounds.restype, cg.CGDisplayBounds.argtypes = CGRect, [ctypes.c_uint32]
        cg.CGEventSourceCounterForEventType.restype = ctypes.c_uint32
        cg.CGEventSourceCounterForEventType.argtypes = [ctypes.c_int32, ctypes.c_uint32]
        self.keys = {k: cf.CFStringCreateWithCString(None, k.encode(), 0x08000100) for k in (
            "kCGWindowOwnerName", "kCGWindowOwnerPID", "kCGWindowLayer", "kCGWindowAlpha", "kCGWindowSharingState", "kCGWindowBounds",
            "X", "Y", "Width", "Height")}

    def num(self, d, k, real=False):
        v = self.cf.CFDictionaryGetValue(d, self.keys[k])
        if not v:
            return None
        o = self.c.c_double() if real else self.c.c_long()
        self.cf.CFNumberGetValue(v, 6 if real else 4, self.c.byref(o))
        return o.value

    def string(self, d, k):
        v = self.cf.CFDictionaryGetValue(d, self.keys[k])
        if not v:
            return None
        buf = self.c.create_string_buffer(256)
        return buf.value.decode("utf-8", "replace") if self.cf.CFStringGetCString(v, buf, 256, 0x08000100) else None


_quartz: _Quartz | None = None


def _q() -> _Quartz:
    global _quartz
    if _quartz is None:
        _quartz = _Quartz()
    return _quartz


def window_list() -> dict:
    """On-screen windows and display bounds (points). {"windows": [{owner_name, owner_pid, layer, alpha, sharing_state, bounds:{x,y,w,h}}],
    "displays": [{x,y,w,h}]} or {"error": ...}. Window titles are NOT read (kCGWindowName needs Screen Recording permission and is not needed)."""
    if SYSTEM != "Darwin":
        return {"error": "unsupported platform"}
    try:
        q = _q()
        arr = q.cg.CGWindowListCopyWindowInfo(1 | 16, 0)  # on screen only | without desktop elements
        if not arr:
            return {"error": "CGWindowListCopyWindowInfo returned nothing"}
        windows = []
        try:
            for i in range(q.cf.CFArrayGetCount(arr)):
                d = q.cf.CFArrayGetValueAtIndex(arr, i)
                b = q.cf.CFDictionaryGetValue(d, q.keys["kCGWindowBounds"])
                if not b:
                    continue
                windows.append({"owner_name": q.string(d, "kCGWindowOwnerName"), "owner_pid": q.num(d, "kCGWindowOwnerPID"),
                                "layer": q.num(d, "kCGWindowLayer"), "alpha": q.num(d, "kCGWindowAlpha", True),
                                "sharing_state": q.num(d, "kCGWindowSharingState"),
                                "bounds": {k.lower()[0]: round(q.num(b, k, True) or 0) for k in ("X", "Y", "Width", "Height")}})
        finally:
            q.cf.CFRelease(arr)
        ids = (q.c.c_uint32 * 16)()
        n = q.c.c_uint32(0)
        displays = []
        if q.cg.CGGetActiveDisplayList(16, ids, q.c.byref(n)) == 0:
            for i in range(n.value):
                r = q.cg.CGDisplayBounds(ids[i])
                displays.append({"x": round(r.x), "y": round(r.y), "w": round(r.w), "h": round(r.h)})
        return {"windows": windows, "displays": displays}
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)[:200]}


def screen_fraction(b: dict, displays: list[dict]) -> float:
    """Largest share of one display's area covered by the window rectangle (0..1)."""
    best = 0.0
    for d in displays:
        w = min(b["x"] + b["w"], d["x"] + d["w"]) - max(b["x"], d["x"])
        h = min(b["y"] + b["h"], d["y"] + d["h"]) - max(b["y"], d["y"])
        if w > 0 and h > 0 and d["w"] * d["h"] > 0:
            best = max(best, w * h / (d["w"] * d["h"]))
    return round(best, 4)


def capture_excluded_windows(wl: dict, sigs: SignatureCache, procs: list[dict], allowlist: dict | None = None,
                             min_fraction: float = 0.02, budget: int = 6) -> dict:
    """Pure over a window_list() result (+ signature cache / process table). -> {"reliable": bool, "windows": n, "excluded": [payload]}.

    A window is reported when it is on screen, has kCGWindowSharingState 0 (excluded from screen capture), alpha > 0, covers
    >= min_fraction of a display and its owner is not allowlisted (SIP system path, or a verified signature: see allowlisted()).
    One entry per owner (its largest window). RELIABILITY GATE: macOS reports sharing state 0 for every ordinary window when it
    does not (or cannot, e.g. no Screen Recording permission for this process, macOS 26) tell the truth. The probe is trusted only
    when at least one normal (layer 0) window reports a non-zero state, i.e. the OS can tell excluded from shared windows."""
    if wl.get("error") or not wl.get("displays"):
        return {"reliable": False, "windows": len(wl.get("windows", [])), "excluded": [], "error": wl.get("error", "no displays")}
    wins = wl["windows"]
    reliable = any(w["layer"] == 0 and w["sharing_state"] in (1, 2) for w in wins)
    res = {"reliable": reliable, "windows": len(wins), "excluded": []}
    if not reliable:
        return res
    al = allowlist or load_capture_allowlist()
    path_of = {p["pid"]: p["cmd"] for p in procs}
    best: dict[tuple, dict] = {}
    for w in wins:
        if w["sharing_state"] != 0 or not (w["alpha"] or 0) > 0:
            continue
        frac = screen_fraction(w["bounds"], wl["displays"])
        if frac < min_fraction:
            continue
        k = (w["owner_pid"], w["owner_name"])
        if k not in best or frac > best[k]["screen_fraction"]:
            best[k] = {**w, "screen_fraction": frac}
    cands = [(k, w, path_of.get(k[0])) for k, w in best.items()]
    sigs.resolve([p for _, _, p in cands if p], budget)
    for (pid, name), w, path in cands:
        if path and is_system_path(path):
            continue
        sig = (sigs.get(path) if path else None) or {}
        if path and allowlisted(sigs.trust(path), al):
            continue
        res["excluded"].append({"owner_name": name, "owner_pid": pid, "team_id": sig.get("team_id"), "bundle_id": sig.get("bundle_id"),
                                "bounds": w["bounds"], "screen_fraction": w["screen_fraction"], "layer": w["layer"],
                                "alpha": round(w["alpha"], 2), "sharing_state": w["sharing_state"]})
    return res


# ---- input counters (macOS: CGEventSourceCounterForEventType; counts only, never which keys)
KEY_DOWN = 10
MOUSE_EVENTS = (1, 3, 25, 5, 22)  # left / right / other down, moved, scroll wheel
HID_STATE, COMBINED_STATE = 1, 0  # kCGEventSourceStateHIDSystemState / kCGEventSourceStateCombinedSessionState


def input_counters_snapshot() -> dict | None:
    """Cumulative since-boot event counters {t, hw_key, all_key, hw_mouse, all_mouse} or None where unavailable (never zeros).
    HID state counts events that came from hardware; the combined session state also counts events posted by software
    (CGEventPost, remote-control and automation tools). Needs no permission."""
    if SYSTEM != "Darwin":
        return None
    try:
        q = _q()
        c = q.cg.CGEventSourceCounterForEventType
        return {"t": time.monotonic(), "hw_key": c(HID_STATE, KEY_DOWN), "all_key": c(COMBINED_STATE, KEY_DOWN),
                "hw_mouse": sum(c(HID_STATE, e) for e in MOUSE_EVENTS), "all_mouse": sum(c(COMBINED_STATE, e) for e in MOUSE_EVENTS)}
    except Exception:  # noqa: BLE001
        return None


def counter_window(prev: dict | None, cur: dict | None) -> dict | None:
    """Pure. Counter deltas between two snapshots -> input_counters payload, or None when either is missing."""
    if not prev or not cur:
        return None
    d = lambda k: (cur[k] - prev[k]) % (1 << 32)  # noqa: E731 - uint32 counters wrap
    return {"window_ms": round((cur["t"] - prev["t"]) * 1000), "hw_key_events": d("hw_key"), "all_key_events": d("all_key"),
            "hw_mouse_events": d("hw_mouse"), "all_mouse_events": d("all_mouse")}


def synthetic_from_counters(ic: dict | None) -> dict:
    """synthetic = all - hw (never negative)."""
    if not ic:
        return {}
    return {"synthetic_key_events": max(0, ic["all_key_events"] - ic["hw_key_events"]),
            "synthetic_mouse_events": max(0, ic["all_mouse_events"] - ic["hw_mouse_events"])}
