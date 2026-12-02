// Removing the app after a sitting the server confirmed as over (the engine's teardown decides, src/engine/lib/teardown.js;
// finish.mjs waits for the last uploads and closes the app).
//   macOS    the .app bundle, then the data folder, once this process has ended
//   Windows  the installer's own silent uninstaller (it also deletes the data folder)
//   Linux    the AppImage file and its launcher entry, then the data folder, once this process has ended
//   Linux    a .deb belongs to the system: the system asks for the administrator password, then the data folder goes
// Nothing is removed unless the path is recognisably this app's own install. A wish to be removed is saved first
// (removalDecision) and kept until it worked: an interrupted removal is finished the next time the app opens.
import path from "node:path";

export const DEB_PACKAGE = "skillbrew-proctor";
export const MAX_ATTEMPTS = 3;
const ADMIN_TIMEOUT_MS = 3 * 60 * 1000;

// Waits for process $1, then deletes the other arguments in order. Stops at the first that cannot be deleted: the data
// folder comes last, and it holds the note that the removal still has to be done.
export const REMOVE_SCRIPT = 'pid=$1; shift; while kill -0 "$pid" 2>/dev/null; do sleep 1; done; for p in "$@"; do rm -rf -- "$p" || exit 1; done';

/**
 * -> {kind: "spawn", cmd, args}                  start it detached, then end
 *  | {kind: "admin", cmd, args, after}           ask and wait; on success do `after` (a "spawn" plan or null)
 *  | {kind: "none", reason}                      nothing to remove
 * `data`: only the data folder goes (the app ran without being installed).
 */
export function removalPlan({ platform, execPath, pid, userData, appImage, launcher, productName }) {
  const P = platform === "win32" ? path.win32 : path.posix;
  const dataOk = P.isAbsolute(userData) && P.basename(userData) === productName;
  const deleteAfterExit = (paths) => (paths.length ? { kind: "spawn", cmd: "/bin/sh", args: ["-c", REMOVE_SCRIPT, "sh", String(pid), ...paths] } : null);
  const data = dataOk ? [userData] : [];
  const none = (reason) => ({ kind: "none", reason });

  if (platform === "darwin") {
    const suffix = `/${productName}.app/Contents/MacOS/${productName}`;
    if (!execPath.endsWith(suffix)) return none("not_an_install");
    const bundle = execPath.slice(0, -"/Contents/MacOS/".length - productName.length);
    // Run straight from the disk image or a quarantine copy: only its data is on this computer.
    const copied = !bundle.startsWith("/Volumes/") && !bundle.includes("/AppTranslocation/");
    return deleteAfterExit([...(copied ? [bundle] : []), ...data]) ?? none("not_an_install");
  }
  if (platform === "win32") {
    if (P.basename(execPath).toLowerCase() !== `${productName}.exe`.toLowerCase()) return none("not_an_install");
    return { kind: "spawn", cmd: P.join(P.dirname(execPath), `Uninstall ${productName}.exe`), args: ["/S"] };
  }
  if (platform === "linux") {
    if (appImage) {
      if (!P.isAbsolute(appImage) || !/\.AppImage$/i.test(appImage)) return none("not_an_install");
      return deleteAfterExit([appImage, ...(launcher ? [launcher] : []), ...data]);
    }
    if (execPath === `/opt/${productName}/skillbrew-proctor`) return { kind: "admin", cmd: "pkexec", args: ["dpkg", "--remove", DEB_PACKAGE], after: deleteAfterExit(data) };
  }
  return none("unsupported");
}

/** Carries a plan out. -> true when the removal is under way (spawn) or done (admin). */
export async function remove(plan, { spawn, log = () => {}, adminTimeoutMs = ADMIN_TIMEOUT_MS }) {
  const launch = ({ cmd, args }) =>
    new Promise((resolve) => {
      const p = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
      p.once("error", (err) => (log("could not remove the app:", err.message), resolve(false)));
      p.once("spawn", () => (p.unref(), resolve(true)));
    });
  const ask = ({ cmd, args }) =>
    new Promise((resolve) => {
      const p = spawn(cmd, args, { stdio: "ignore" });
      const timer = setTimeout(() => {
        log("removal: the password was not entered");
        p.kill();
        resolve(false);
      }, adminTimeoutMs);
      const end = (ok) => {
        clearTimeout(timer);
        resolve(ok);
      };
      p.once("error", (err) => (log("could not remove the app:", err.message), end(false)));
      p.once("exit", (code) => end(code === 0));
    });
  try {
    if (plan.kind === "spawn") return await launch(plan);
    if (plan.kind === "admin") return (await ask(plan)) && (!plan.after || (await launch(plan.after)));
  } catch (err) {
    log("could not remove the app:", err.message);
  }
  return false;
}

/** Tells this copy of the app from a later reinstall: the file's identity, not its path or version. */
export function installId(file, statSync) {
  try {
    const s = statSync(file);
    return `${s.dev}:${s.ino}:${Math.round(s.birthtimeMs)}`;
  } catch {
    return null;
  }
}

/**
 * At start, what to do with a removal saved earlier ({url, install, attempts}):
 *   "remove"  it was interrupted: finish it now
 *   "forget"  none, a fresh reinstall, or a newer test is running (its own end removes the app)
 *   "manual"  it failed MAX_ATTEMPTS times: ask the candidate to remove the app
 */
export function removalDecision(saved, { install, locked }) {
  if (!saved || locked) return "forget";
  if (!install || saved.install !== install) return "forget";
  return (saved.attempts ?? 0) >= MAX_ATTEMPTS ? "manual" : "remove";
}
