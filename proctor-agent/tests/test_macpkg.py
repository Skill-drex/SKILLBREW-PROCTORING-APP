"""packaging/macpkg.py: the per-user macOS .pkg the extension downloads and opens.

The postinstall script runs for real under /bin/sh against a fake staged app in a temporary HOME, so nothing on this
machine is installed. The full pkgbuild / productbuild round trip runs only on macOS, around a stub bundle.
"""
import os
import plistlib
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "packaging"))
import build  # noqa: E402
import macpkg  # noqa: E402


def test_distribution_is_home_only_with_no_choices():
    root = ET.fromstring(macpkg.distribution_xml("1.2.3", "arm64", "c.pkg"))
    d = root.find("domains").attrib
    assert d == {"enable_anywhere": "false", "enable_currentUserHome": "true", "enable_localSystem": "false"}
    opts = root.find("options").attrib
    assert opts["customize"] == "never" and opts["hostArchitectures"] == "arm64"
    ref = [r for r in root.findall("pkg-ref") if r.text][0]
    assert (ref.get("id"), ref.get("version"), ref.text) == (macpkg.PKG_ID, "1.2.3", "c.pkg")
    assert root.find("volume-check/allowed-os-versions/os-version").get("min") == "11.0"
    # Intel builds also install on Apple silicon (Rosetta)
    assert ET.fromstring(macpkg.distribution_xml("1", "x86_64", "c.pkg")).find("options").get("hostArchitectures") == "x86_64,arm64"
    with pytest.raises(ValueError):
        macpkg.distribution_xml("1", "ppc", "c.pkg")


def test_distribution_escapes_values():
    root = ET.fromstring(macpkg.distribution_xml('1"<&', "arm64", "a&b.pkg"))
    ref = [r for r in root.findall("pkg-ref") if r.text][0]
    assert (ref.get("version"), ref.text) == ('1"<&', "a&b.pkg")


def test_set_auth_none():
    src = '<?xml version="1.0"?>\n<pkg-info overwrite-permissions="true" auth="root" identifier="x">\n<auth>keep</auth></pkg-info>'
    out = macpkg.set_auth_none(src)
    assert 'auth="none" identifier="x"' in out and "<auth>keep</auth>" in out
    with pytest.raises(ValueError):
        macpkg.set_auth_none("<pkg-info identifier='x'/>")


def test_release_names():
    assert build.mac_pkg_names("arm64") == ["SkillBrewProctor-macos-arm64.pkg"]
    assert build.mac_pkg_names("x86_64") == ["SkillBrewProctor-macos-x64.pkg"]
    assert build.mac_pkg_names("universal2") == ["SkillBrewProctor-macos-arm64.pkg", "SkillBrewProctor-macos-x64.pkg"]
    for n in build.MAC_PKGS.values():
        assert n in build.ALL_ASSETS  # covered by SHA256SUMS.txt


def _fake_app(parent: str, rc: int = 0) -> str:
    """A stub SkillBrewProctor.app whose executable records its arguments."""
    exe_dir = os.path.join(parent, macpkg.APP, "Contents", "MacOS")
    os.makedirs(exe_dir)
    exe = os.path.join(exe_dir, macpkg.EXE)
    with open(exe, "w") as f:
        f.write(f'#!/bin/sh\necho "$@" > "$HOME/ran.txt"\nexit {rc}\n')
    os.chmod(exe, 0o755)
    return exe


def _postinstall(tmp_path, home, *args):
    script = tmp_path / "postinstall"
    script.write_text(macpkg.POSTINSTALL)
    script.chmod(0o755)
    env = {"PATH": "/usr/bin:/bin", "HOME": str(home)}
    return subprocess.run(["/bin/sh", str(script), "/x.pkg", *args], env=env, capture_output=True, text=True)


@pytest.mark.parametrize("dest_arg", ["home", "stage", "none"])
def test_postinstall_runs_staged_app_with_install_then_removes_stage(tmp_path, dest_arg):
    home = tmp_path / "home"
    stage = home / macpkg.STAGE_DIR
    _fake_app(str(stage))
    arg = {"home": [str(home), "/"], "stage": [str(stage), "/"], "none": []}[dest_arg]
    r = _postinstall(tmp_path, home, *arg)
    assert r.returncode == 0, r.stderr
    assert (home / "ran.txt").read_text().strip() == "--install"
    assert not stage.exists(), "staging copy removed"
    assert (home / "Library" / "Caches").is_dir(), "only the staging folder is removed"


def test_postinstall_fails_loudly_without_the_app_and_passes_install_failures_on(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    r = _postinstall(tmp_path, home, str(home))
    assert r.returncode == 1 and "not found" in r.stderr
    _fake_app(str(home / macpkg.STAGE_DIR), rc=3)
    assert _postinstall(tmp_path, home, str(home)).returncode == 3


@pytest.mark.skipif(sys.platform != "darwin" or not shutil.which("pkgbuild"), reason="needs macOS pkgbuild")
def test_build_pkg_round_trip(tmp_path):
    app_parent = tmp_path / "dist"
    _fake_app(str(app_parent))
    with open(app_parent / macpkg.APP / "Contents" / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleIdentifier": "ai.skillbrew.proctor", "CFBundleExecutable": macpkg.EXE,
                       "CFBundlePackageType": "APPL", "CFBundleShortVersionString": "9.9.9", "CFBundleVersion": "9.9.9"}, f)
    out = tmp_path / "out.pkg"
    macpkg.build_pkg(str(app_parent / macpkg.APP), "9.9.9", "arm64", str(out), str(tmp_path / "work"))
    dom = subprocess.run(["/usr/sbin/installer", "-dominfo", "-pkg", str(out)], capture_output=True, text=True).stdout
    assert dom.split() == ["CurrentUserHomeDirectory"]
    x = tmp_path / "x"
    subprocess.run(["/usr/sbin/pkgutil", "--expand", str(out), str(x)], check=True)
    info = (x / "SkillBrewProctor-component.pkg" / "PackageInfo").read_text()
    assert 'auth="none"' in info and 'relocatable="false"' in info and 'version="9.9.9"' in info
    assert f'path="./{macpkg.STAGE_DIR}/{macpkg.APP}"' in info
    assert (x / "SkillBrewProctor-component.pkg" / "Scripts" / "postinstall").exists() or "postinstall" in info
