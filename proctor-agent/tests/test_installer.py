"""Installer: per-OS install into a temporary HOME with every OS side effect injected, the install -> uninstall round trip
through the real uninstaller, and the packaged entry point's CLI dispatch. Nothing here touches the real LaunchAgents,
registry, systemd or install record."""
import io
import json
import os
import plistlib
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import agent as A  # noqa: E402
import install_state as S  # noqa: E402
import installer as I  # noqa: E402
import uninstaller as U  # noqa: E402
from version import VERSION  # noqa: E402


class Recorder:
    """Injected tool runner: records every command, answers with a per-command exit code."""

    def __init__(self, codes=None):
        self.calls, self.envs, self.codes = [], [], codes or {}

    def __call__(self, cmd, env=None, check=False, detach=False):
        self.calls.append(list(cmd))
        self.envs.append(env)
        for prefix, code in self.codes.items():
            if " ".join(cmd).startswith(prefix):
                return code
        return 0


def files_under(d):
    return sorted(os.path.relpath(os.path.join(r, f), d) for r, _, fs in os.walk(d) for f in fs)


class Base(unittest.TestCase):
    system = "Darwin"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = os.path.realpath(self.tmp.name)
        self.downloads = os.path.join(self.home, "Downloads")
        os.makedirs(self.downloads)
        self.run = Recorder()
        self.spawned, self.killed = [], []
        self.environ = {}

    def ctx(self, exe, **kw):
        base = dict(system=self.system, home=self.home, environ=self.environ, exe=exe, frozen=True, run=self.run,
                    spawn=self.spawned.append, pids_running=lambda exe: [], kill=self.killed.extend,
                    health=lambda port: None, uid=501, now=lambda: 1000.0, sleep=lambda s: None, pid=4242)
        base.update(kw)
        return I.Ctx(**base)

    def uninstall(self, rec, installed_exe, rpath):
        """The real uninstaller against the real files, with only the OS tools injected."""
        with mock.patch.object(U.probes, "SYSTEM", self.system), mock.patch.object(U.os, "getuid", return_value=501, create=True):
            return U.perform(rec, run=self.run, self_path=installed_exe, home=self.home, record_path=rpath)


def fake_bundle(parent, body=b"v1"):
    app = os.path.join(parent, "SkillBrewProctor.app")
    os.makedirs(os.path.join(app, "Contents", "MacOS"))
    os.makedirs(os.path.join(app, "Contents", "Frameworks", "Python.framework", "Versions", "3.12"))
    exe = os.path.join(app, "Contents", "MacOS", "SkillBrewProctor")
    with open(exe, "wb") as f:
        f.write(body)
    os.symlink("Versions/3.12", os.path.join(app, "Contents", "Frameworks", "Python.framework", "Current"))
    with open(os.path.join(app, "Contents", "Info.plist"), "wb") as f:
        plistlib.dump({"CFBundleIdentifier": "ai.skillbrew.proctor", "LSUIElement": True}, f)
    return exe


class MacOS(Base):
    system = "Darwin"

    def test_installs_the_bundle_registers_a_launch_agent_and_round_trips_with_the_uninstaller(self):
        src = fake_bundle(self.downloads)
        ctx = self.ctx(src)
        self.assertFalse(I.running_from_install(ctx))
        res = I.install(ctx)
        self.assertTrue(res["ok"], res)
        root = os.path.join(self.home, "Library", "Application Support", "SkillBrewProctor", "app")
        exe = os.path.join(root, "SkillBrewProctor.app", "Contents", "MacOS", "SkillBrewProctor")
        self.assertEqual((res["root"], res["exe"], res["upgraded"]), (root, exe, False))
        self.assertTrue(os.path.islink(os.path.join(root, "SkillBrewProctor.app", "Contents", "Frameworks", "Python.framework", "Current")),
                        "symlinks inside the bundle are kept")
        self.assertEqual(S.read_marker(root), {"app": S.MARKER_APP, "root": root})
        plist_path = os.path.join(self.home, "Library", "LaunchAgents", "ai.skillbrew.proctor.plist")
        with open(plist_path, "rb") as f:
            pl = plistlib.load(f)
        self.assertEqual(pl["Label"], "ai.skillbrew.proctor")
        self.assertEqual(pl["ProgramArguments"], [exe])
        self.assertIs(pl["RunAtLoad"], True)
        self.assertEqual(pl["KeepAlive"], {"SuccessfulExit": False})
        self.assertEqual(self.run.calls, [["launchctl", "bootstrap", "gui/501", plist_path]])
        rpath = os.path.join(self.home, "Library", "Application Support", "SkillBrewProctor", "install.json")
        rec = S.load(rpath)
        self.assertTrue(S.is_managed(rec))
        self.assertEqual(rec["startup"], {"kind": "launchd", "name": "ai.skillbrew.proctor", "path": plist_path})
        self.assertEqual((rec["version"], rec["installed_at"], rec["app_path"]), (VERSION, 1000.0, exe))
        self.assertEqual(U.plan(rec), {"root": root, "startup_kind": "launchd", "startup_path": plist_path,
                                       "startup_name": "ai.skillbrew.proctor"})
        self.assertTrue(I.running_from_install(self.ctx(exe)), "the installed copy knows it is installed")

        self.run.calls.clear()
        out = self.uninstall(rec, exe, rpath)
        self.assertEqual((out["ok"], out["disposition"]), (True, "deleted"), out)
        self.assertEqual(self.run.calls[-1], ["launchctl", "bootout", "gui/501/ai.skillbrew.proctor"],
                         "unloading our own job (which ends this process) is the last step")
        self.assertFalse(os.path.exists(os.path.join(self.home, "Library", "Application Support", "SkillBrewProctor")))
        self.assertFalse(os.path.exists(plist_path))
        self.assertEqual([f for f in files_under(self.home) if not f.startswith("Downloads")], [], "nothing left behind")

    def test_reinstall_upgrades_in_place_and_keeps_the_sitting_binding(self):
        I.install(self.ctx(fake_bundle(self.downloads, b"v1")))
        rpath = I.record_path(self.ctx("x"))
        S.save({**S.load(rpath), "session_id": "enr-7", "agent_key": "k" * 20, "last_active_at": 900.0}, rpath)
        newer = os.path.join(self.home, "new")
        os.makedirs(newer)
        self.run.calls.clear()
        res = I.install(self.ctx(fake_bundle(newer, b"v2"), now=lambda: 2000.0))
        self.assertTrue(res["upgraded"])
        self.assertEqual(self.run.calls[0], ["launchctl", "bootout", "gui/501/ai.skillbrew.proctor"], "old copy stopped first")
        self.assertEqual(self.run.calls[-1][:2], ["launchctl", "bootstrap"])
        with open(res["exe"], "rb") as f:
            self.assertEqual(f.read(), b"v2")
        rec = S.load(rpath)
        self.assertEqual((rec["session_id"], rec["agent_key"], rec["installed_at"]), ("enr-7", "k" * 20, 2000.0))
        self.assertFalse(any(n.endswith((".old", ".new")) for n in os.listdir(res["root"])))

    def test_install_from_the_installed_copy_is_a_no_op_copy(self):
        res = I.install(self.ctx(fake_bundle(self.downloads)))
        again = I.install(self.ctx(res["exe"]))
        self.assertTrue(again["ok"])
        self.assertTrue(os.path.isfile(again["exe"]))

    def test_a_bootstrap_that_fails_falls_back_to_kickstart(self):
        self.run.codes = {"launchctl bootstrap": 5}
        I.install(self.ctx(fake_bundle(self.downloads)))
        self.assertEqual(self.run.calls[-1], ["launchctl", "kickstart", "-k", "gui/501/ai.skillbrew.proctor"])

    def test_a_bare_binary_is_installed_as_a_file(self):
        src = os.path.join(self.downloads, "SkillBrewProctor")
        with open(src, "wb") as f:
            f.write(b"bin")
        res = I.install(self.ctx(src))
        self.assertEqual(res["exe"], os.path.join(res["root"], "SkillBrewProctor"))
        self.assertTrue(os.access(res["exe"], os.X_OK))

    def test_ingest_url_is_recorded_and_passed_to_the_launch_agent(self):
        res = I.install(self.ctx(fake_bundle(self.downloads)), ingest_url="https://ingest.example/ingest")
        with open(res["startup"]["path"], "rb") as f:
            self.assertEqual(plistlib.load(f)["ProgramArguments"][1:], ["--ingest", "https://ingest.example/ingest"])
        self.assertEqual(S.load(res["record"])["ingest_url"], "https://ingest.example/ingest")

    def test_a_source_checkout_never_installs(self):
        res = I.install(self.ctx(os.path.join(self.home, "agent.py"), frozen=False))
        self.assertEqual(res["reason"], "not_packaged")
        self.assertEqual((self.run.calls, os.listdir(self.home)), ([], ["Downloads"]))


class Linux(Base):
    system = "Linux"

    def binary(self):
        src = os.path.join(self.downloads, "SkillBrewProctor-linux-x86_64")
        with open(src, "wb") as f:
            f.write(b"elf")
        return src

    def test_systemd_user_unit_install_and_full_removal(self):
        self.environ = {"XDG_RUNTIME_DIR": "/run/user/1000", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus", "SECRET": "x"}
        res = I.install(self.ctx(self.binary()))
        root = os.path.join(self.home, ".local", "share", "skillbrew-proctor", "app")
        exe = os.path.join(root, "skillbrew-proctor")
        unit = os.path.join(self.home, ".config", "systemd", "user", "skillbrew-proctor.service")
        self.assertEqual((res["root"], res["exe"]), (root, exe))
        self.assertTrue(os.access(exe, os.X_OK))
        with open(unit) as f:
            text = f.read()
        self.assertIn(f'ExecStart="{exe}"', text)
        self.assertIn("WantedBy=default.target", text)
        self.assertEqual(self.run.calls, [["systemctl", "--user", "show-environment"], ["systemctl", "--user", "daemon-reload"],
                                          ["systemctl", "--user", "enable", "--now", "skillbrew-proctor.service"]])
        self.assertEqual(self.run.envs[0], {"XDG_RUNTIME_DIR": "/run/user/1000", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus"},
                         "only the session bus variables reach systemctl")
        self.assertEqual(self.spawned, [], "systemd starts it")
        rpath = os.path.join(self.home, ".local", "state", "skillbrew-proctor", "install.json")
        rec = S.load(rpath)
        self.assertEqual(rec["startup"], {"kind": "systemd", "name": "skillbrew-proctor.service", "path": unit})

        self.run.calls.clear()
        out = self.uninstall(rec, exe, rpath)
        self.assertTrue(out["ok"], out)
        self.assertEqual(self.run.calls[-1], ["systemctl", "--user", "stop", "skillbrew-proctor.service"])
        self.assertEqual([f for f in files_under(self.home) if not f.startswith("Downloads")], [])
        for d in (".local/share/skillbrew-proctor", ".local/state/skillbrew-proctor"):
            self.assertFalse(os.path.exists(os.path.join(self.home, d)), d)

    def test_without_systemd_user_falls_back_to_xdg_autostart(self):
        self.run.codes = {"systemctl --user show-environment": 1}
        res = I.install(self.ctx(self.binary()))
        desktop = os.path.join(self.home, ".config", "autostart", "skillbrew-proctor.desktop")
        self.assertEqual(res["startup"], {"kind": "xdg_autostart", "name": "skillbrew-proctor.desktop", "path": desktop})
        with open(desktop) as f:
            self.assertIn(f'Exec="{res["exe"]}"', f.read())
        self.assertEqual(self.spawned, [[res["exe"]]])
        rec = S.load(res["record"])
        self.assertEqual(rec["startup"]["kind"], "xdg_autostart", "the record names the entry actually created")
        self.assertFalse(os.path.exists(os.path.join(self.home, ".config", "systemd", "user", "skillbrew-proctor.service")))
        out = self.uninstall(rec, res["exe"], res["record"])
        self.assertTrue(out["ok"], out)
        self.assertFalse(os.path.exists(desktop))
        self.assertEqual([f for f in files_under(self.home) if not f.startswith("Downloads")], [])

    def test_enable_failure_also_falls_back(self):
        self.run.codes = {"systemctl --user enable": 1}
        res = I.install(self.ctx(self.binary()))
        self.assertEqual(res["startup"]["kind"], "xdg_autostart")
        self.assertFalse(os.path.exists(os.path.join(self.home, ".config", "systemd", "user", "skillbrew-proctor.service")))

    def test_upgrade_stops_the_unit_and_kills_a_stray_copy(self):
        src = self.binary()
        I.install(self.ctx(src))
        self.run.calls.clear()
        I.install(self.ctx(src, pids_running=lambda exe: [77, 4242]))
        self.assertEqual(self.run.calls[0], ["systemctl", "--user", "stop", "skillbrew-proctor.service"])
        self.assertEqual(self.killed, [77], "never the installer itself")

    def test_unit_and_desktop_quoting(self):
        self.assertEqual(I.systemd_unit('/h/a b/"x"%$', []).split("ExecStart=")[1].split("\n")[0], r'"/h/a b/\"x\"%%$$"')
        self.assertIn(r'Exec="/h/a\$b\"c%%"', I.autostart_desktop('/h/a$b"c%', []))


class Windows(Base):
    system = "Windows"

    def setUp(self):
        super().setUp()
        self.environ = {"LOCALAPPDATA": os.path.join(self.home, "AppData", "Local")}
        self.src = os.path.join(self.downloads, "SkillBrewProctor-windows-x64.exe")
        with open(self.src, "wb") as f:
            f.write(b"MZ")

    def test_run_key_install_and_matching_uninstall_plan(self):
        res = I.install(self.ctx(self.src))
        root = os.path.join(self.environ["LOCALAPPDATA"], "SkillBrewProctor", "app")
        exe = os.path.join(root, "SkillBrewProctor.exe")
        self.assertEqual((res["root"], res["exe"]), (root, exe))
        self.assertEqual(self.run.calls, [["reg", "add", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "SkillBrewProctor",
                                           "/t", "REG_SZ", "/d", I.windows_run_value(exe, []), "/f"]])
        self.assertEqual(self.spawned, [[exe]])
        rpath = os.path.join(self.environ["LOCALAPPDATA"], "SkillBrewProctor", "install.json")
        rec = S.load(rpath)
        self.assertEqual(rec["startup"], {"kind": "windows_run", "name": "SkillBrewProctor", "path": None})
        p = U.plan(rec)
        self.assertEqual((p["root"], p["startup_kind"], p["startup_name"]), (root, "windows_run", "SkillBrewProctor"))
        calls = []
        U._clear_startup(p, lambda cmd, **k: calls.append(cmd))
        self.assertEqual(calls, [["reg", "delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "SkillBrewProctor", "/f"]],
                         "the uninstaller deletes exactly the value the installer wrote")

    def test_run_value_quotes_a_path_with_spaces(self):
        self.assertEqual(I.windows_run_value(r"C:\Users\A B\x.exe", []), r'"C:\Users\A B\x.exe"')

    def test_upgrade_kills_the_installed_exe_but_not_the_installer(self):
        I.install(self.ctx(self.src))
        self.run.calls.clear()
        I.install(self.ctx(self.src))
        self.assertEqual(self.run.calls[0], ["taskkill", "/F", "/T", "/IM", "SkillBrewProctor.exe", "/FI", "PID ne 4242"])


class Notice(Base):
    def test_macos_dialog_gets_the_text_as_an_argument(self):
        self.assertEqual(I.notify("it's \"done\"", self.ctx("x", system="Darwin")), "osascript")
        cmd = self.run.calls[0]
        self.assertEqual((cmd[0], cmd[-1]), ("osascript", "it's \"done\""))
        self.assertTrue(all("done" not in part for part in cmd[1:-1]), "the text is never part of the script")

    def test_windows_message_box(self):
        ct = mock.MagicMock()
        self.assertEqual(I.notify("hi", self.ctx("x", system="Windows"), ctypes_mod=ct), "messagebox")
        self.assertEqual(ct.windll.user32.MessageBoxW.call_args.args[1:3], ("hi", "SkillBrew Proctor"))

    def test_linux_zenity_then_notify_send_then_stdout(self):
        out = io.StringIO()
        self.assertEqual(I.notify("hi", self.ctx("x", system="Linux", environ={"DISPLAY": ":0"})), "zenity")
        self.run.codes = {"zenity": 1}
        self.assertEqual(I.notify("hi", self.ctx("x", system="Linux", environ={"DISPLAY": ":0"})), "notify-send")
        self.assertEqual(I.notify("hi", self.ctx("x", system="Linux", environ={}), out=out), "stdout")
        self.assertEqual(out.getvalue(), "hi\n")

    def test_status_reports_install_and_running_agent(self):
        ctx = self.ctx(fake_bundle(self.downloads), system="Darwin")
        self.assertEqual(I.status(ctx)["installed"], False)
        I.install(ctx)
        st = I.status(self.ctx("x", system="Darwin", health=lambda port: {"ok": True, "version": "0.3.0"}))
        self.assertEqual((st["installed"], st["running"], st["version"], st["installed_version"], st["running_version"]),
                         (True, True, VERSION, VERSION, "0.3.0"))


class Cli(Base):
    def main(self, argv, ctx):
        out = io.StringIO()
        with mock.patch("sys.stdout", out):
            rc = A.main(argv, ctx=ctx)
        return rc, out.getvalue()

    def test_version(self):
        self.assertEqual(self.main(["--version"], self.ctx("x"))[1].strip(), f"SkillBrewProctor {VERSION}")

    def test_status_prints_json(self):
        _, out = self.main(["--status"], self.ctx("x"))
        self.assertEqual(json.loads(out)["installed"], False)

    def test_double_clicked_download_installs_and_shows_the_notice(self):
        ctx = self.ctx(fake_bundle(self.downloads))
        with mock.patch.object(A, "Agent") as ag:
            rc, out = self.main(["-psn_0_12345"], ctx)
        ag.assert_not_called()
        res = json.loads(out)
        self.assertEqual((rc, res["ok"], res["notice"]), (None, True, "osascript"))
        self.assertEqual(self.run.calls[-1][-1], I.INSTALLED_MESSAGE)

    def test_the_installed_copy_runs_the_agent(self):
        src = fake_bundle(self.downloads)
        installed = I.install(self.ctx(src))["exe"]
        with mock.patch.object(A, "installer") as inst, mock.patch.object(A, "Agent") as ag, \
                mock.patch.object(A, "ThreadingHTTPServer"), mock.patch.object(A.threading, "Thread"), \
                mock.patch.object(A, "login_time_self_check", return_value=False):
            inst.running_from_install.return_value = True
            ag.return_value.run.side_effect = KeyboardInterrupt
            self.main([], self.ctx(installed))
        inst.install_and_notify.assert_not_called()
        ag.assert_called_once_with(A.PROD_INGEST_URL, 5.0)

    def test_a_source_checkout_with_no_args_runs_the_agent(self):
        with mock.patch.object(A, "installer") as inst, mock.patch.object(A, "Agent") as ag, \
                mock.patch.object(A, "ThreadingHTTPServer"), mock.patch.object(A.threading, "Thread"), \
                mock.patch.object(A, "login_time_self_check", return_value=False), mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("INGEST_URL", None)
            ag.return_value.run.side_effect = KeyboardInterrupt
            self.main([], self.ctx("x", frozen=False))
        inst.install_and_notify.assert_not_called()
        ag.assert_called_once_with(A.DEV_INGEST_URL, 5.0)

    def test_explicit_install_from_source_is_refused(self):
        rc, out = self.main(["--install"], self.ctx("x", frozen=False))
        self.assertEqual((rc, json.loads(out)["reason"]), (1, "not_packaged"))

    def test_dry_run_install_then_uninstall_changes_only_files(self):
        ctx = self.ctx(fake_bundle(self.downloads), run=lambda *a, **k: self.fail("dry run ran a tool"),
                       spawn=lambda argv: self.fail("dry run started a process"))
        rc, out = self.main(["--install", "--dry-run"], ctx)
        res = json.loads(out)
        self.assertEqual((rc, res["ok"]), (None, True))
        self.assertEqual(res["dry_run_commands"][0][:2], ["launchctl", "bootstrap"])
        installed = res["exe"]
        with mock.patch.object(U.probes, "SYSTEM", "Darwin"):
            rc, out = self.main(["--uninstall", "--dry-run"], self.ctx(installed, run=lambda *a, **k: self.fail("tool")))
        res = json.loads(out)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["dry_run_commands"][-1], ["launchctl", "bootout", "gui/%d/ai.skillbrew.proctor" % os.getuid()])
        self.assertEqual([f for f in files_under(self.home) if not f.startswith("Downloads")], [])

    def test_install_refuses_a_plain_http_remote_ingest(self):
        err = io.StringIO()
        with mock.patch("sys.stderr", err):
            rc, _ = self.main(["--install", "--ingest", "http://evil.example/ingest"], self.ctx(fake_bundle(self.downloads)))
        self.assertEqual(rc, 2)
        self.assertEqual(self.run.calls, [])


if __name__ == "__main__":
    unittest.main()
