# PyInstaller spec for the SkillBrew desktop proctor. Run through packaging/build.py, which sets the environment below.
#   SB_AGENT_DIR    proctor-agent/ (the sources)
#   SB_GENERATED    directory holding the generated build_config.py (baked extension ids), may be empty
#   SB_TARGET_ARCH  macOS only: "universal2", "arm64" or "x86_64" (empty = the interpreter's own arch)
#   SB_VERSION      version string (from version.py)
# macOS: a windowed .app bundle (onedir inside the bundle, LSUIElement so there is no Dock icon).
# Windows: one .exe, no console window. Linux: one executable.
import os
import sys

agent_dir = os.environ["SB_AGENT_DIR"]
generated = os.environ.get("SB_GENERATED") or ""
version = os.environ["SB_VERSION"]
target_arch = os.environ.get("SB_TARGET_ARCH") or None
name = "SkillBrewProctor"
is_mac, is_win = sys.platform == "darwin", sys.platform == "win32"

a = Analysis(
    [os.path.join(agent_dir, "agent.py")],
    pathex=[p for p in (generated, agent_dir) if p],
    hiddenimports=["build_config"] if generated and os.path.isfile(os.path.join(generated, "build_config.py")) else [],
    excludes=["tkinter", "unittest", "pydoc", "pytest", "test", "lib2to3", "idlelib"],
    noarchive=False,
)
pyz = PYZ(a.pure)

if is_mac:
    exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name=name, console=False, debug=False, strip=False, upx=False,
              target_arch=target_arch, codesign_identity=None, entitlements_file=None)
    coll = COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name=name)
    app = BUNDLE(
        coll,
        name=name + ".app",
        bundle_identifier="ai.skillbrew.proctor",
        version=version,
        info_plist={
            "CFBundleName": "SkillBrew Proctor",
            "CFBundleDisplayName": "SkillBrew Proctor",
            "CFBundleShortVersionString": version,
            "CFBundleVersion": version,
            "LSUIElement": True,  # agent app: no Dock icon, no menu bar
            "LSMinimumSystemVersion": "11.0",
            "NSHighResolutionCapable": True,
            "NSAppleEventsUsageDescription": "SkillBrew Proctor brings your test browser back to the front and closes "
                                             "other browser windows while your test is running.",
        },
    )
else:
    exe = EXE(pyz, a.scripts, a.binaries, a.datas, [], name=name, console=not is_win, debug=False, strip=False,
              upx=False, runtime_tmpdir=None)
