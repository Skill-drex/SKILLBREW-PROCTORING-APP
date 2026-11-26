"""Is an inbound remote-access connection a LIVE session, or just a peer touching an idle app?

An ESTABLISHED inbound TCP connection to a catalogued app's port is not proof: a LAN peer connecting to an idle
AnyDesk (7070), or an Apple Remote Desktop console polling 3283, connects too. A connection becomes a live session
(the one hard remote-access finding, remote_session_active) only with an app-specific signal:

- session_process: a process that exists only while someone is connected (SESSION_PROCESSES), or
- traffic: the same peer stays connected for LIVE_MIN_SCANS consecutive scans AND at least LIVE_MIN_BYTES move over
  that connection meanwhile (macOS `nettop` per-connection byte counters; a screen stream moves far more than a poll).

Windows has no per-connection byte counter without admin rights, so there only the session-process signal and the OS
itself (SM_REMOTESESSION for RDP) count. The thresholds and process names are UNVERIFIED against real sessions; they
are data, tune them on real installs.
"""
from __future__ import annotations

import re

import probes

# app label (probes.REMOTE_ACCESS) -> process names (regex on probes.process_name) present only during a live session.
SESSION_PROCESSES = {
    # Started by screensharingd for the logged-in user when a viewer is actually connected (UNVERIFIED).
    "macOS Screen Sharing": [r"^ScreensharingAgent$"],
    "Apple Remote Desktop": [r"^ScreensharingAgent$"],
    "VNC server": [r"^ScreensharingAgent$"],
    # TeamViewer's desktop-capture process for an incoming session (UNVERIFIED).
    "TeamViewer": [r"^TeamViewer_Desktop$"],
}
LIVE_MIN_SCANS = 3  # ~15 s at the default 5 s interval
LIVE_MIN_BYTES = 256 * 1024  # in + out since the connection was first seen: one compressed full-screen frame is ~100 KB+


def _split_hostport(addr: str, v6: bool) -> tuple[str, int | None]:
    host, sep, port = addr.rpartition("." if v6 else ":")
    if not sep or not port.isdigit():
        return addr, None
    return host.strip("[]"), int(port)


def parse_nettop(out: str) -> dict[tuple[int, str], int]:
    """`nettop -m tcp -L 1 -n -x -J bytes_in,bytes_out` -> {(local_port, remote_ip): bytes_in + bytes_out}. Connection
    rows look like "tcp4 192.168.1.5:7070<->203.0.113.9:51234,1200,3400," (IPv6 uses "." before the port)."""
    res: dict[tuple[int, str], int] = {}
    for line in out.splitlines():
        m = re.match(r"^tcp([46]) (\S+?)<->(\S+?),(\d*),(\d*),", line.strip())
        if not m:
            continue
        v6 = m.group(1) == "6"
        _, lport = _split_hostport(m.group(2), v6)
        rhost, _ = _split_hostport(m.group(3), v6)
        if lport is None:
            continue
        res[(lport, rhost)] = res.get((lport, rhost), 0) + int(m.group(4) or 0) + int(m.group(5) or 0)
    return res


def connection_bytes(inbound: list[dict], run=None) -> dict[tuple[int, str], int] | None:
    """Byte counters for the inbound connections' owning processes (macOS only; None elsewhere or when unknown).
    Runs nothing when there is no inbound connection, which is the normal case."""
    if probes.SYSTEM != "Darwin" or not inbound:
        return None
    run = run or probes.run
    pids = sorted({pid for c in inbound for pid in c.get("pids", [])})[:4]
    if not pids:
        return None
    total: dict[tuple[int, str], int] = {}
    for pid in pids:
        out, err = run(["nettop", "-m", "tcp", "-L", "1", "-n", "-x", "-J", "bytes_in,bytes_out", "-p", str(pid)], timeout=5)
        if err and not out:
            continue
        for k, v in parse_nettop(out).items():
            total[k] = total.get(k, 0) + v
    return total


def _peer_ip(peer: str) -> str:
    return peer.strip("[]")


class LiveSessionTracker:
    """Per sitting. update() is called once per scan with that scan's inbound connections; it returns the ones that
    are live sessions now. The agent's two-scan hysteresis (stabilize) still applies on top."""

    def __init__(self, min_scans: int = LIVE_MIN_SCANS, min_bytes: int = LIVE_MIN_BYTES):
        self.min_scans, self.min_bytes = min_scans, min_bytes
        self.seen: dict[tuple, dict] = {}  # (app, port, peer) -> {"scans": n, "base": bytes at first sight or None}

    def update(self, inbound: list[dict], proc_names: set[str], conn_bytes: dict | None) -> list[dict]:
        live = []
        now_keys = set()
        for c in inbound:
            app, port = c["app"], c["port"]
            entry = None
            for pat in SESSION_PROCESSES.get(app, []):
                hit = next((n for n in proc_names if re.search(pat, n)), None)
                if hit:
                    entry = {"via": "session_process", "signal": hit}
                    break
            moved = 0
            for peer in c.get("peers", []):
                k = (app, port, peer)
                now_keys.add(k)
                b = conn_bytes.get((port, _peer_ip(peer))) if conn_bytes is not None else None
                st = self.seen.setdefault(k, {"scans": 0, "base": b})
                st["scans"] += 1
                if st["base"] is None:
                    st["base"] = b
                if b is not None and st["base"] is not None and st["scans"] >= self.min_scans:
                    moved = max(moved, b - st["base"])
            if entry is None and moved >= self.min_bytes:
                entry = {"via": "traffic", "bytes": moved}
            if entry:
                live.append({"app": app, "port": port, "protocol": c.get("protocol"), "peers": c.get("peers", [])[:5], **entry})
        for k in [k for k in self.seen if k not in now_keys]:
            del self.seen[k]
        return live
