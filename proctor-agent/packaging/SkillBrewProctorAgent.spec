# PyInstaller spec for the agent inside the desktop app (proctor-app/scripts/package.mjs runs it).
# A folder, not one file: it starts faster and nothing is unpacked at run time. console=True on every OS because the app
# talks to it over stdin / stdout, which a windowed Windows build does not have (the app starts it without a console
# window). No install, uninstall or startup entry: the app owns it.
#   SB_AGENT_DIR    proctor-agent/ (the sources)
#   SB_TARGET_ARCH  macOS only: "arm64" or "x86_64"
import os

agent_dir = os.environ["SB_AGENT_DIR"]
name = "SkillBrewProctorAgent"
a = Analysis(
    [os.path.join(agent_dir, "agent.py")],
    pathex=[agent_dir],
    excludes=["tkinter", "unittest", "pydoc", "pytest", "test", "lib2to3", "idlelib", "build_config"],
    noarchive=False,
)
exe = EXE(PYZ(a.pure), a.scripts, [], exclude_binaries=True, name=name, console=True, debug=False, strip=False, upx=False,
          target_arch=os.environ.get("SB_TARGET_ARCH") or None)
COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name=name)
