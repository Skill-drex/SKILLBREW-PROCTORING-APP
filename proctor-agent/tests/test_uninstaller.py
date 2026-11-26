import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import install_state as S  # noqa: E402
import uninstaller as U  # noqa: E402

MANAGED = {
    "managed": True,
    "install_root": "/Applications/SkillBrewProctor.app",
    "startup": {"kind": "launchd", "path": "/Users/x/Library/LaunchAgents/ai.skillbrew.proctor.plist"},
    "session_id": "enr-5",
    "installed_at": 1000.0,
    "last_active_at": 1000.0,
}


class ManagedGate(unittest.TestCase):
    def test_only_a_real_install_is_managed(self):
        self.assertTrue(S.is_managed(MANAGED))
        self.assertFalse(S.is_managed(None))
        self.assertFalse(S.is_managed({"install_root": "/x"}))  # no managed flag
        self.assertFalse(S.is_managed({"managed": True}))  # no root (a source checkout)


class StartDecision(unittest.TestCase):
    def test_removes_when_the_sitting_is_over(self):
        remove, why = U.should_uninstall_on_start(MANAGED, lambda sid: {"final": True}, now=2000)
        self.assertTrue(remove)
        self.assertEqual(why, "sitting_final")

    def test_keeps_running_while_the_sitting_is_active(self):
        remove, why = U.should_uninstall_on_start(MANAGED, lambda sid: {"final": False}, now=2000)
        self.assertFalse(remove)
        self.assertEqual(why, "sitting_active")

    def test_a_gone_sitting_counts_as_over(self):
        remove, _ = U.should_uninstall_on_start(MANAGED, lambda sid: {"state": "gone", "final": True}, now=2000)
        self.assertTrue(remove)

    def test_server_unreachable_keeps_running_until_stale(self):
        fresh = {**MANAGED, "last_active_at": 2000.0}
        self.assertEqual(U.should_uninstall_on_start(fresh, lambda sid: None, now=2000 + 60)[0], False)
        self.assertEqual(U.should_uninstall_on_start(fresh, lambda sid: None, now=2000 + U.STALE_INSTALL_S + 1),
                         (True, "stale_unreachable"))

    def test_installed_but_never_bound_removes_only_once_stale(self):
        rec = {**MANAGED, "installed_at": 500.0}
        del rec["session_id"]
        self.assertEqual(U.should_uninstall_on_start(rec, lambda sid: self.fail("no query"), now=600)[1], "no_session_fresh")
        self.assertTrue(U.should_uninstall_on_start(rec, lambda sid: self.fail("no query"), now=500 + U.STALE_INSTALL_S + 1)[0])


HOME = "/Users/x"


def ours(root):
    """A marker that names `root`, as the installer writes it."""
    return {"app": S.MARKER_APP, "root": root}


def trusted(root, exe="Contents/MacOS/agent", home=HOME):
    """perform() keyword arguments for an install at `root` with the agent running inside it."""
    sep = "\\" if ":" in root[:3] else "/"
    return {"self_path": root.rstrip("\\/") + sep + exe.replace("/", sep), "home": home, "read_marker": ours}


class Perform(unittest.TestCase):
    def test_refuses_a_non_managed_or_unsafe_record(self):
        self.assertEqual(U.perform(None)["reason"], "not_managed")
        self.assertEqual(U.perform({"managed": True, "install_root": "/"})["reason"], "unsafe_root")
        self.assertEqual(U.perform({"managed": True, "install_root": "relative/path"})["reason"], "unsafe_root")

    def test_macos_clears_launchd_and_deletes_the_app(self):
        calls, removed = [], []
        with mock.patch.object(U.probes, "SYSTEM", "Darwin"), \
                mock.patch.object(U.install_state, "record_path", return_value="/tmp/none"), \
                mock.patch.object(U.os, "remove"), mock.patch.object(U.os, "getuid", return_value=501, create=True):
            r = U.perform(MANAGED, run=lambda cmd, check=False, detach=False, env=None: calls.append(cmd),
                          rmtree=lambda root, **k: removed.append(root), pid=999, **trusted(MANAGED["install_root"]))
        self.assertEqual(r["ok"], True)
        self.assertEqual(r["disposition"], "deleted")
        self.assertEqual(removed, ["/Applications/SkillBrewProctor.app"])
        self.assertIn(["launchctl", "bootout", "gui/501", MANAGED["startup"]["path"]], calls)

    def test_windows_schedules_a_detached_delete_after_this_process_exits(self):
        root = r"C:\Program Files\SkillBrewProctor"
        rec = {"managed": True, "install_root": root,
               "startup": {"kind": "windows_run", "name": "SkillBrewProctor"}, "session_id": "enr-9"}
        calls, removed = [], []
        with mock.patch.object(U.probes, "SYSTEM", "Windows"), \
                mock.patch.object(U.install_state, "record_path", return_value="/tmp/none"), mock.patch.object(U.os, "remove"):
            r = U.perform(rec, run=lambda cmd, check=False, detach=False, env=None: calls.append((cmd, detach, env)),
                          rmtree=lambda *a, **k: removed.append(a), pid=4242,
                          **trusted(root, "agent.exe", home=r"C:\Users\x"))
        self.assertEqual(r["disposition"], "scheduled (windows helper)")
        self.assertEqual(removed, [], "a running .exe is not deleted in-process on Windows")
        run_key = [c for c, _, _ in calls if c[0] == "reg"][0]
        self.assertEqual(run_key[:3], ["reg", "delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run"])
        helper = [(c, d, e) for c, d, e in calls if c[0] == "powershell"][0]
        self.assertTrue(helper[1], "the folder-deleting helper is detached")
        self.assertIn("Wait-Process -Id 4242", helper[0][-1])
        self.assertEqual(helper[2], {U.ROOT_ENV: root})

    def test_linux_disables_the_systemd_unit(self):
        rec = {"managed": True, "install_root": "/opt/skillbrew-proctor",
               "startup": {"kind": "systemd", "name": "skillbrew-proctor.service", "path": "/home/u/.config/systemd/user/skillbrew-proctor.service"},
               "session_id": "enr-1"}
        calls, removed = [], []
        with mock.patch.object(U.probes, "SYSTEM", "Linux"), \
                mock.patch.object(U.install_state, "record_path", return_value="/tmp/none"), mock.patch.object(U.os, "remove"):
            r = U.perform(rec, run=lambda cmd, check=False, detach=False, env=None: calls.append(cmd),
                          rmtree=lambda root, **k: removed.append(root), pid=1,
                          **trusted("/opt/skillbrew-proctor", "agent", home="/home/u"))
        self.assertEqual(r["ok"], True)
        self.assertEqual(removed, ["/opt/skillbrew-proctor"])
        # disable + remove the unit first; the stop that may end this very process comes last
        self.assertEqual(calls, [["systemctl", "--user", "disable", "skillbrew-proctor.service"],
                                 ["systemctl", "--user", "daemon-reload"],
                                 ["systemctl", "--user", "stop", "skillbrew-proctor.service"]])


class UnsafeRoots(unittest.TestCase):
    """install.json is user-writable and removal is triggered by a server response: a record naming anything but this
    install must be refused before any side effect (no startup change, no record removal, no delete)."""

    def attempt(self, root, system="Darwin", home=HOME, self_path=None, read_marker=ours):
        calls, removed, files = [], [], []
        with mock.patch.object(U.probes, "SYSTEM", system), \
                mock.patch.object(U.install_state, "record_path", return_value="/tmp/none"), \
                mock.patch.object(U.os, "remove", side_effect=files.append):
            r = U.perform({**MANAGED, "install_root": root}, run=lambda *a, **k: calls.append(a),
                          rmtree=lambda *a, **k: removed.append(a), pid=1,
                          self_path=self_path if self_path is not None else root + "/SkillBrewProctor.app/Contents/MacOS/agent",
                          home=home, read_marker=read_marker)
        self.assertEqual((calls, removed, files), ([], [], []), f"side effect for {root!r}")
        return r

    def test_posix_bad_roots_are_refused(self):
        for root in ["", "/", "~", "~/", "relative/path", HOME, HOME + "/", "/Users", "/Applications", HOME + "/Documents",
                     HOME + "/Library/Application Support", "//", "/tmp/../", "/usr", "/usr/local", "/opt", "/private/tmp",
                     HOME + "/Desktop/..", "/Users/x/../x"]:
            with self.subTest(root=root):
                r = self.attempt(root)
                self.assertFalse(r["ok"])
                self.assertIn(r["reason"], ("unsafe_root", "not_managed") if root == "" else ("unsafe_root",))

    def test_linux_bad_roots_are_refused(self):
        for root in ["/home", "/home/u", "/home/u/.local/share", "/tmp/../", "/", "/etc"]:
            with self.subTest(root=root):
                self.assertEqual(self.attempt(root, "Linux", home="/home/u")["reason"], "unsafe_root")

    def test_windows_bad_roots_are_refused(self):
        home = r"C:\Users\D'Souza"
        for root in ["C:\\", "C:", "c:\\", r"\SkillBrewProctor", r"C:\Users", home, home + "\\", r"c:\users\d'souza",
                     home + r"\Documents", home + r"\AppData\Local", r"C:\Program Files", r"C:\Windows", r"C:\ProgramData",
                     r"\\server\share", r"\\server\share\\"]:
            with self.subTest(root=root):
                self.assertEqual(self.attempt(root, "Windows", home=home, self_path=root + r"\x\agent.exe")["reason"],
                                 "unsafe_root")

    def test_a_root_that_does_not_contain_the_running_agent_is_refused(self):
        r = self.attempt("/Applications/Other.app", self_path="/Applications/SkillBrewProctor.app/Contents/MacOS/agent")
        self.assertEqual(r["why"], "agent_not_inside")
        r = self.attempt("/Applications/SkillBrewProctor.app/Contents/MacOS/agent",
                         self_path="/Applications/SkillBrewProctor.app/Contents/MacOS/agent")
        self.assertEqual(r["why"], "agent_not_inside")

    def test_a_root_without_our_marker_is_refused(self):
        root = "/Applications/SkillBrewProctor.app"
        self.assertEqual(self.attempt(root, read_marker=lambda r: None)["why"], "no_install_marker")
        # a marker copied from (or naming) another directory does not vouch for this one
        self.assertEqual(self.attempt(root, read_marker=lambda r: ours("/Applications/Elsewhere"))["why"], "no_install_marker")

    def test_a_symlinked_root_is_judged_by_its_target(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            link = os.path.join(d, "SkillBrewProctor")
            os.symlink(os.path.realpath(os.path.expanduser("~")), link)
            r = self.attempt(link, home=os.path.expanduser("~"), self_path=os.path.join(link, "agent"))
        self.assertEqual(r["why"], "home_or_ancestor")


class RealInstallDirectory(unittest.TestCase):
    """A real directory with the installer's marker and the agent inside it is accepted (deletion itself injected)."""

    def test_marker_round_trip_and_accepted_root(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            root = os.path.join(d, "SkillBrewProctor")
            os.makedirs(os.path.join(root, "bin"))
            agent = os.path.join(root, "bin", "agent")
            open(agent, "w").close()
            self.assertIsNone(S.read_marker(root))
            S.write_marker(root)
            self.assertEqual(S.read_marker(root)["root"], os.path.realpath(root))
            removed = []
            with mock.patch.object(U.probes, "SYSTEM", "Linux"), \
                    mock.patch.object(U.install_state, "record_path", return_value=os.path.join(d, "install.json")):
                r = U.perform({"managed": True, "install_root": root}, run=lambda *a, **k: None,
                              rmtree=lambda p, **k: removed.append(p), pid=1, self_path=agent)
            self.assertEqual(r["ok"], True, r)
            self.assertEqual(removed, [os.path.realpath(root)])
            self.assertTrue(os.path.isdir(root), "the injected rmtree removed nothing")
            with open(os.path.join(root, S.MARKER_NAME), "w") as f:
                f.write('{"app": "SomethingElse", "root": "%s"}' % os.path.realpath(root))
            self.assertIsNone(S.read_marker(root))

    def test_delete_errors_are_reported_not_ignored(self):
        def failing_rmtree(path, onexc=None, onerror=None):
            handler = onexc or onerror
            exc = PermissionError("denied")
            handler(os.unlink, path + "/locked", exc if onexc else (PermissionError, exc, None))

        with mock.patch.object(U.probes, "SYSTEM", "Darwin"), self.assertLogs("proctor-agent", "WARNING"):
            disposition, errors = U._delete_root("/Applications/SkillBrewProctor.app", None, failing_rmtree, 1)
        self.assertEqual(disposition, "deleted with errors")
        self.assertEqual(errors, ["/Applications/SkillBrewProctor.app/locked: PermissionError"])


class WindowsHelperQuoting(unittest.TestCase):
    """The install path reaches PowerShell out of band ($env:SB_PROCTOR_ROOT): it never appears in the script."""

    def helper(self, root):
        calls = []
        with mock.patch.object(U.probes, "SYSTEM", "Windows"):
            U._delete_root(root, lambda cmd, check=False, detach=False, env=None: calls.append((cmd, env)), None, 77)
        (cmd, env), = calls
        return cmd, env

    def test_quotes_and_injection_attempts_stay_data(self):
        base_cmd, _ = self.helper(r"C:\Program Files\SkillBrewProctor")
        for root in [r"C:\Users\D'Souza\AppData\Local\Programs\SkillBrewProctor",
                     "C:\\Users\\x\\AppData\\Local\\Programs\\SkillBrewProctor'; Remove-Item C:\\ -Recurse; '"]:
            with self.subTest(root=root):
                cmd, env = self.helper(root)
                self.assertEqual(cmd, base_cmd, "the script text does not depend on the path")
                self.assertNotIn("Souza", cmd[-1])
                self.assertNotIn("Remove-Item C:", cmd[-1])
                self.assertEqual(env, {U.ROOT_ENV: root})
        self.assertIn("-LiteralPath $r", base_cmd[-1])
        self.assertIn("$env:SB_PROCTOR_ROOT", base_cmd[-1])

    def test_run_passes_the_env_to_the_detached_helper(self):
        with mock.patch.object(U.probes, "SYSTEM", "Linux"), mock.patch.object(U.subprocess, "Popen") as popen:
            U._run(["true"], True, {U.ROOT_ENV: "/x"})
        self.assertEqual(popen.call_args.kwargs["env"][U.ROOT_ENV], "/x")


class RecordIO(unittest.TestCase):
    def test_save_load_touch_round_trip(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "install.json")
            S.save({"managed": True, "install_root": "/x", "installed_at": 1.0}, p)
            self.assertEqual(S.load(p)["install_root"], "/x")
            S.touch_active(S.load(p), "enr-7", now=50.0, path=p)
            back = S.load(p)
            self.assertEqual((back["session_id"], back["last_active_at"]), ("enr-7", 50.0))
            self.assertIsNone(S.load(os.path.join(d, "missing.json")))

    def test_touch_is_a_noop_for_a_source_checkout(self):
        S.touch_active(None, "enr-7", path="/does/not/matter")  # must not raise


if __name__ == "__main__":
    unittest.main()
