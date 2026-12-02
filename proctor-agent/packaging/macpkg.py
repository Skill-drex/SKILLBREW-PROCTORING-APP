"""macOS installer package (.pkg) around the built SkillBrewProctor.app, for packaging/build.py.

Why a .pkg: the extension launches the download with chrome.downloads.open. A .pkg goes straight to Installer.app
(Continue -> Install), while a .zip only unzips into Downloads and leaves the candidate to find and open the app.

Layout:
- Per-user install, no admin password: the distribution enables only the CurrentUserHomeDirectory domain, so the
  payload lands under the candidate's home and the scripts run as the candidate.
- The payload is only a staging copy at ~/Library/Caches/ai.skillbrew.proctor.installer/SkillBrewProctor.app.
  postinstall runs that copy with --install. installer.py then copies it into
  ~/Library/Application Support/SkillBrewProctor/app, writes install.json (managed: true), registers the LaunchAgent and
  starts it, exactly as a double-click of the app did. postinstall then deletes the staging copy.
- The bundle is marked non-relocatable. Otherwise Installer would find the already-installed copy (same bundle id) and
  "upgrade" it in place, which would bypass installer.py.
- Files that Installer writes are not quarantined, so the installed app opens without its own Gatekeeper prompt. Only
  the unsigned .pkg itself needs "Open Anyway" until it is signed with a Developer ID Installer certificate.

Unsigned for now. Set MAC_INSTALLER_IDENTITY="Developer ID Installer: ..." to sign with productbuild --sign;
notarization is still a separate step.
"""
from __future__ import annotations

import os
import plistlib
import re
import shutil
import subprocess
from xml.sax.saxutils import escape

PKG_ID = "ai.skillbrew.proctor.pkg"
STAGE_DIR = "Library/Caches/ai.skillbrew.proctor.installer"  # relative to the candidate's home
APP = "SkillBrewProctor.app"
EXE = "SkillBrewProctor"
# Installer's hostArchitectures per build arch. An x86_64 build also runs on Apple silicon under Rosetta.
HOST_ARCHS = {"arm64": "arm64", "x86_64": "x86_64,arm64", "universal2": "x86_64,arm64"}


def distribution_xml(version: str, arch: str, component: str, min_os: str = "11.0") -> str:
    """productbuild distribution: home-only domain, no customization, one hidden choice."""
    if arch not in HOST_ARCHS:
        raise ValueError(f"unsupported arch {arch!r}")
    v, c = escape(version, {'"': "&quot;"}), escape(component)
    return f"""<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
    <title>SkillBrew Proctor</title>
    <options customize="never" require-scripts="false" rootVolumeOnly="false" hostArchitectures="{HOST_ARCHS[arch]}"/>
    <domains enable_anywhere="false" enable_currentUserHome="true" enable_localSystem="false"/>
    <volume-check>
        <allowed-os-versions><os-version min="{escape(min_os)}"/></allowed-os-versions>
    </volume-check>
    <choices-outline>
        <line choice="default"><line choice="{PKG_ID}"/></line>
    </choices-outline>
    <choice id="default"/>
    <choice id="{PKG_ID}" visible="false"><pkg-ref id="{PKG_ID}"/></choice>
    <pkg-ref id="{PKG_ID}" version="{v}" onConclusion="none">{c}</pkg-ref>
</installer-gui-script>
"""


# Runs as the candidate (home-domain install). $2 is the install location Installer used. The staging copy is looked up
# there first and then under $HOME, because what $2 holds for home installs differs between macOS versions.
POSTINSTALL = f"""#!/bin/sh
# SkillBrew Proctor postinstall: hand the staged app to its own per-user installer (installer.py via --install), which
# copies it to ~/Library/Application Support/SkillBrewProctor/app, registers the LaunchAgent and starts it. Then the
# staging copy is removed.
set -u
if [ -z "${{HOME:-}}" ]; then
  HOME=$(/usr/bin/dscl . -read "/Users/$(/usr/bin/id -un)" NFSHomeDirectory | /usr/bin/awk '{{print $2}}')
fi
stage=""
for d in "${{2:-}}" "${{2:-}}/{STAGE_DIR}" "$HOME/{STAGE_DIR}"; do
  if [ -n "$d" ] && [ -x "$d/{APP}/Contents/MacOS/{EXE}" ]; then stage="$d"; break; fi
done
if [ -z "$stage" ]; then
  echo "SkillBrew Proctor: staged {APP} not found" >&2
  exit 1
fi
"$stage/{APP}/Contents/MacOS/{EXE}" --install
rc=$?
case "$stage" in
  */ai.skillbrew.proctor.installer) /bin/rm -rf "$stage" ;;
esac
exit $rc
"""


def _run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True, capture_output=True)


def set_auth_none(package_info: str) -> str:
    """PackageInfo text with auth="none". pkgbuild always writes auth="root", which makes Installer ask for an admin
    password even though this package only writes into the candidate's home."""
    out, n = re.subn(r'(<pkg-info\b[^>]*?\bauth=)"[^"]*"', r'\1"none"', package_info, count=1)
    if n != 1:
        raise ValueError("PackageInfo has no <pkg-info auth=...>")
    return out


def no_root_auth(component: str, scratch: str) -> None:
    """Rewrites the flat component package in place with auth="none" (expand, edit PackageInfo, flatten)."""
    shutil.rmtree(scratch, ignore_errors=True)
    _run(["/usr/sbin/pkgutil", "--expand", component, scratch])
    info = os.path.join(scratch, "PackageInfo")
    with open(info, encoding="utf-8") as f:
        text = set_auth_none(f.read())
    with open(info, "w", encoding="utf-8") as f:
        f.write(text)
    os.remove(component)
    _run(["/usr/sbin/pkgutil", "--flatten", scratch, component])


def build_pkg(app: str, version: str, arch: str, out_pkg: str, work: str) -> str:
    """Wraps the signed (ad-hoc) `app` bundle into `out_pkg`. `work` is a scratch directory this function owns."""
    if os.path.basename(app) != APP:
        raise ValueError(f"expected {APP}, got {app}")
    root = os.path.join(work, "pkgroot")
    scripts = os.path.join(work, "scripts")
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(os.path.join(root, STAGE_DIR))
    os.makedirs(scripts)
    # ditto keeps the bundle's symlinks and signature (as for the zip)
    _run(["/usr/bin/ditto", "--norsrc", "--noextattr", "--noacl", app, os.path.join(root, STAGE_DIR, APP)])
    post = os.path.join(scripts, "postinstall")
    with open(post, "w", encoding="utf-8", newline="\n") as f:
        f.write(POSTINSTALL)
    os.chmod(post, 0o755)
    # Component plist: not relocatable (see the module docstring); no version check, the staging copy is always replaced.
    comp = os.path.join(work, "component.plist")
    _run(["/usr/bin/pkgbuild", "--analyze", "--root", root, comp])
    with open(comp, "rb") as f:
        entries = plistlib.load(f)
    for e in entries:
        e["BundleIsRelocatable"] = False
        e["BundleIsVersionChecked"] = False
        e["BundleOverwriteAction"] = "upgrade"
    with open(comp, "wb") as f:
        plistlib.dump(entries, f)
    component = os.path.join(work, "SkillBrewProctor-component.pkg")
    # The root holds Library/Caches/...; installed at "/" of the home domain, i.e. under the candidate's home.
    _run(["/usr/bin/pkgbuild", "--root", root, "--component-plist", comp, "--scripts", scripts,
          "--identifier", PKG_ID, "--version", version, "--install-location", "/", component])
    no_root_auth(component, os.path.join(work, "expanded"))
    dist = os.path.join(work, "distribution.xml")
    with open(dist, "w", encoding="utf-8") as f:
        f.write(distribution_xml(version, arch, os.path.basename(component)))
    cmd = ["/usr/bin/productbuild", "--distribution", dist, "--package-path", work]
    identity = os.environ.get("MAC_INSTALLER_IDENTITY", "").strip()
    if identity:
        cmd += ["--sign", identity]
    if os.path.exists(out_pkg):
        os.remove(out_pkg)
    _run(cmd + [out_pkg])
    return out_pkg
