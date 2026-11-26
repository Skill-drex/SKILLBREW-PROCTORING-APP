"""Code-signing identity and the capture allowlist (macOS codesign, Windows Authenticode).

`codesign -dv` only DISPLAYS a signature: good enough to recognise an app, never to exempt one. Exemptions use
SignatureCache.trust(), which verifies the signature against an Apple anchor requirement. Tool runs go through
probes.run / probes.run_all (absolute tool paths, minimal environment, scan deadline).
"""
from __future__ import annotations

import json
import os
import plistlib
import re
import sys


def _probes():
    import probes  # late: probes re-exports this module
    return probes


# Paths whose binaries are Apple-signed and SIP-protected on macOS: no codesign call is needed for them.
SYSTEM_PATH_PREFIXES = ("/System/", "/usr/libexec/", "/usr/sbin/", "/usr/bin/", "/sbin/", "/bin/", "/Library/Apple/", "/private/var/db/")


# Windows that are legitimately excluded from screen capture: OS UI, password managers, our own apps. An owner is exempt
# only on a VERIFIED signature (codesign --verify --strict against an Apple anchor requirement), never on a name or an
# Info.plist CFBundleIdentifier, which any app can claim:
#   - an Apple platform binary (anchored to Apple itself, "Authority=Software Signing"), or SIP system paths;
#   - a Developer ID / App Store signature (anchored to Apple's CA) whose team id is listed in team_ids;
#   - a Developer ID signature whose signed Identifier is in bundle_ids (a forger needs a real, revocable Developer ID).
# bundle_prefixes is only honoured for Apple-platform binaries ("com.apple.") and verified Developer ID signatures.
# UNVERIFIED: the team ids and bundle ids below are from memory (see probes.AI_TOOLS); a wrong id only means no exemption.
CAPTURE_ALLOWLIST = {
    "team_ids": {"2BUA8C4S2C", "LTZ2PFU5D6"},  # 1Password, Bitwarden
    "bundle_ids": {"com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "org.keepassxc.keepassxc",
                   "org.safeexambrowser.safeexambrowser"},
    "bundle_prefixes": ("ai.skillbrew.", "com.skillbrew."),
}
ALLOWLIST_ENV = "PROCTOR_ALLOWLIST_FILE"
DEV_FLAG_ENV = "PROCTOR_DEV"


def dev_mode(environ=None, frozen=None, managed=None) -> bool:
    """Developer-only switches (the allowlist file) need an explicit PROCTOR_DEV=1, a source checkout (not a frozen
    build) and no managed install record. A candidate's environment cannot extend what a real install trusts."""
    environ = os.environ if environ is None else environ
    frozen = getattr(sys, "frozen", False) if frozen is None else frozen
    if managed is None:
        import install_state
        managed = install_state.is_managed(install_state.load())
    return environ.get(DEV_FLAG_ENV) == "1" and not frozen and not managed


def load_capture_allowlist(path: str | None = None, dev: bool | None = None) -> dict:
    """The built-in allowlist, extended from a JSON file only in dev mode (an explicit `path`, or PROCTOR_ALLOWLIST_FILE)."""
    al = {"team_ids": set(CAPTURE_ALLOWLIST["team_ids"]), "bundle_ids": set(CAPTURE_ALLOWLIST["bundle_ids"]),
          "bundle_prefixes": tuple(CAPTURE_ALLOWLIST["bundle_prefixes"])}
    if not path and os.environ.get(ALLOWLIST_ENV):
        if not (dev_mode() if dev is None else dev):
            return al
        path = os.environ[ALLOWLIST_ENV]
    if path:
        try:
            with open(path) as f:
                extra = json.load(f)
            al["team_ids"] |= {str(x) for x in extra.get("team_ids", [])}
            al["bundle_ids"] |= {str(x).lower() for x in extra.get("bundle_ids", [])}
            al["bundle_prefixes"] += tuple(str(x).lower() for x in extra.get("bundle_prefixes", []))
        except (OSError, ValueError, AttributeError):
            pass
    return al


def is_system_path(path: str) -> bool:
    return _probes().SYSTEM == "Darwin" and path.startswith(SYSTEM_PATH_PREFIXES) and not path.startswith("/usr/local/")


def signing_root(path: str) -> str:
    """Outermost .app bundle of an executable path (helpers inside Foo.app share Foo's signature), else the path itself."""
    i = path.find(".app/")
    return path[:i + 4] if i >= 0 else path


# ---- code signing
def parse_codesign(text: str) -> dict:
    """`codesign -dv --verbose=2 <path>` output (stderr) -> {signed, team_id, signer, identifier}. Pure."""
    ident = re.search(r"^Identifier=(.*)$", text, re.M)
    team = re.search(r"^TeamIdentifier=(.+?)\s*$", text, re.M)
    auth = re.findall(r"^Authority=(.*)$", text, re.M)
    signer = None
    if auth:
        m = re.match(r"^(?:Developer ID Application|Apple Development|Mac Developer|Apple Distribution|3rd Party Mac Developer Application): (.*?)(?: \([A-Z0-9]{10}\))?$", auth[0])
        signer = m.group(1) if m else ("Apple" if re.match(r"^(macOS )?Software Signing$|^Apple (Mac OS Application )?Signing", auth[0]) else auth[0])
    team_id = team.group(1) if team and team.group(1) != "not set" else None
    return {"signed": bool(auth), "team_id": team_id, "signer": signer, "identifier": ident.group(1) if ident else None}


def parse_authenticode_json(out: str) -> dict[str, dict]:
    """`Get-AuthenticodeSignature -FilePath <paths> | Select-Object Path,Status,@{n='Subject';e={$_.SignerCertificate.Subject}} | ConvertTo-Json`
    (one object or a list) -> {lower-case path: {signed, team_id: None, signer}}. Status 0 / "Valid" = signed; the signer is the
    certificate subject's O= (else CN=)."""
    try:
        data = json.loads(out)
    except ValueError:
        return {}
    res = {}
    for d in data if isinstance(data, list) else [data]:
        if not isinstance(d, dict) or not d.get("Path"):
            continue
        subj = d.get("Subject") or ""
        m = re.search(r'(?:^|, )O=(?:"([^"]*)"|([^,]*))', subj) or re.search(r'(?:^|, )CN=(?:"([^"]*)"|([^,]*))', subj)
        signer = (m.group(1) or m.group(2) or "").strip() if m else ""
        status = d.get("Status")
        res[str(d["Path"]).lower()] = {"signed": status in (0, "Valid") and bool(signer), "team_id": None, "signer": signer or None}
    return res


def bundle_id_of(root: str) -> str | None:
    """CFBundleIdentifier from the .app's Info.plist (a file read, no subprocess)."""
    if not root.endswith(".app"):
        return None
    try:
        with open(os.path.join(root, "Contents", "Info.plist"), "rb") as f:
            return plistlib.load(f).get("CFBundleIdentifier")
    except (OSError, ValueError, plistlib.InvalidFileException):
        return None


# codesign requirement strings. "anchor apple" = signed by Apple itself (platform binaries, Apple apps); "anchor apple
# generic" = any certificate Apple issued (Developer ID, App Store). A self-signed certificate that merely calls itself
# "Software Signing", or an ad-hoc signature, satisfies neither.
REQ_APPLE = "anchor apple"
REQ_APPLE_ISSUED = "anchor apple generic"


def _mtime(path: str) -> int | None:
    try:
        return os.stat(path).st_mtime_ns
    except OSError:
        return None


class SignatureCache:
    """Code-signing identity per executable / app bundle, looked up once and cached by path + modification time (a
    replaced bundle is looked up again). `budget` limits subprocess lookups per call so a first scan with hundreds of
    processes spreads the cost over a few scans (unresolved paths return None).

    The identity (team id, signer, identifier) comes from `codesign -dv`, which only DISPLAYS a signature; it is good
    enough to recognise an app (ai_tool_running) but never to exempt one. Exemptions use trust(), which also runs
    `codesign --verify --strict -R=<requirement>`."""

    def __init__(self, codesign=None, authenticode=None, verify=None, mtime=_mtime):
        self.cache: dict[str, dict] = {}
        self.codesign = codesign or self._codesign
        self.authenticode = authenticode or self._authenticode
        self.verify = verify or self._verify
        self.mtime = mtime

    @staticmethod
    def _codesign(path: str) -> str:
        out, _ = _probes().run_all(["codesign", "-dv", "--verbose=2", path], timeout=6)
        return out

    @staticmethod
    def _verify(path: str, requirement: str) -> bool:
        _, rc = _probes().run_all(["codesign", "--verify", "--strict", f"-R={requirement}", path], timeout=10)
        return rc == 0

    # The paths reach PowerShell through an environment variable (one per line) and -LiteralPath: no character in a
    # path (a quote, U+2018 / U+2019, which PowerShell also treats as quotes, or [ ] * ? wildcards) is ever parsed.
    AUTHENTICODE_ENV = "SB_SIG_PATHS"
    AUTHENTICODE_SCRIPT = ("$p = @($env:SB_SIG_PATHS -split \"`n\" | Where-Object { $_ }); if (-not $p) { exit 0 }; "
                           "Get-AuthenticodeSignature -LiteralPath $p | Select-Object Path,Status,"
                           "@{n='Subject';e={$_.SignerCertificate.Subject}} | ConvertTo-Json -Compress")

    @classmethod
    def _authenticode(cls, paths: list[str]) -> str:
        clean = [p for p in paths if "\n" not in p and "\r" not in p and "\x00" not in p]
        if not clean:
            return ""
        out, _ = _probes().run(["powershell", "-NoProfile", "-NonInteractive", "-Command", cls.AUTHENTICODE_SCRIPT], timeout=30,
                     env={cls.AUTHENTICODE_ENV: "\n".join(clean)})
        return out

    def _key(self, path: str) -> str:
        return signing_root(path) if _probes().SYSTEM != "Windows" else path.lower()

    def known(self, path: str) -> dict | None:
        k = self._key(path)
        hit = self.cache.get(k)
        if hit is not None and "_mtime" in hit and hit["_mtime"] != self.mtime(k if _probes().SYSTEM != "Windows" else path):
            del self.cache[k]  # the file changed since it was looked up
            return None
        return hit

    def resolve(self, paths: list[str], budget: int = 20) -> int:
        """Looks up uncached paths (at most `budget` subprocess lookups); returns how many were looked up."""
        done = 0
        if _probes().SYSTEM == "Windows":
            uniq: dict[str, str] = {}
            for p in paths:
                uniq.setdefault(p.lower(), p)  # Windows paths are case-insensitive: one lookup per file
            todo = [p for k, p in uniq.items() if self.known(p) is None and "\\" in p][:budget]
            if todo:
                found = parse_authenticode_json(self.authenticode(todo))
                for p in todo:
                    self.cache[p.lower()] = {**found.get(p.lower(), {"signed": False, "team_id": None, "signer": None}), "bundle_id": None,
                                             "_mtime": self.mtime(p)}
            return len(todo)
        for p in dict.fromkeys(signing_root(x) for x in paths):
            if self.known(p) is not None:
                continue
            if is_system_path(p):  # SIP-protected Apple binaries: no subprocess
                self.cache[p] = {"signed": True, "team_id": None, "signer": "Apple", "bundle_id": bundle_id_of(p), "apple_platform": True,
                                 "verified": True}
                continue
            if done >= budget or not p.startswith("/"):
                continue
            cs = parse_codesign(self.codesign(p))
            self.cache[p] = {"signed": cs["signed"], "team_id": cs["team_id"], "signer": cs["signer"], "identifier": cs["identifier"],
                             "bundle_id": bundle_id_of(p) or cs["identifier"], "_mtime": self.mtime(p)}
            done += 1
        return done

    def get(self, path: str) -> dict | None:
        return self.known(path)

    def trust(self, path: str) -> dict:
        """Verified identity for allowlisting: {verified, apple_platform, team_id, identifier}. team_id / identifier are
        only set when the signature verified against an Apple-issued certificate. Cached with the entry. Unknown /
        unresolved paths are untrusted."""
        sig = self.known(path)
        if not sig or not sig.get("signed"):
            return {"verified": False, "apple_platform": False, "team_id": None, "identifier": None}
        if "verified" not in sig and _probes().SYSTEM == "Windows":
            sig["apple_platform"], sig["verified"] = False, bool(sig.get("signed"))  # Get-AuthenticodeSignature checks the chain
        elif "verified" not in sig:
            root = self._key(path)
            apple = sig.get("signer") == "Apple" and not sig.get("team_id") and self.verify(root, REQ_APPLE)
            issued = apple or self.verify(root, REQ_APPLE_ISSUED)
            sig["apple_platform"], sig["verified"] = bool(apple), bool(issued)
        ok = bool(sig.get("verified"))
        return {"verified": ok, "apple_platform": bool(sig.get("apple_platform")) and ok,
                "team_id": sig.get("team_id") if ok else None, "identifier": (sig.get("identifier") or sig.get("bundle_id")) if ok else None}


def allowlisted(trust: dict, al: dict) -> bool:
    """Whether a VERIFIED signing identity (SignatureCache.trust) is exempt from capture_excluded_window."""
    if not trust.get("verified"):
        return False
    ident = (trust.get("identifier") or "").lower()
    if trust.get("apple_platform"):
        return True
    if trust.get("team_id") and trust["team_id"] in al["team_ids"]:
        return True
    # A Developer ID (team-bearing) signature is needed for an identifier to count: an ad-hoc signature verifies too.
    return bool(trust.get("team_id")) and bool(ident) and (ident in al["bundle_ids"] or ident.startswith(tuple(al["bundle_prefixes"])))
