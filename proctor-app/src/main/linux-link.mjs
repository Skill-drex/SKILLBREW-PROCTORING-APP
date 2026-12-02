// An AppImage is a single file that nothing installs, so the desktop does not know which program opens
// skillbrew-proctor:// links. This writes the per-user launcher entry that says so (a .deb brings its own).
import path from "node:path";

const FILE = "skillbrew-proctor-appimage.desktop";

export function launcherPath({ env, home }) {
  const data = env.XDG_DATA_HOME && path.posix.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.posix.join(home, ".local/share");
  return path.posix.join(data, "applications", FILE);
}

/** The launcher entry, or null for a path that cannot be written in one. Quoting: Desktop Entry specification, "Exec". */
export function launcherEntry({ appImage, scheme, name }) {
  if (!path.posix.isAbsolute(appImage) || /[\x00-\x1f]/.test(appImage)) return null;
  // Quoted argument first, then the general string escape (each backslash doubled), then literal percent signs.
  const exec = `"${appImage.replace(/["`$\\]/g, "\\$&")}"`.replace(/\\/g, "\\\\").replace(/%/g, "%%");
  return ["[Desktop Entry]", "Type=Application", `Name=${name}`, `Exec=${exec} %u`, "Terminal=false", "NoDisplay=true", `MimeType=x-scheme-handler/${scheme};`, ""].join("\n");
}

export function registerAppImage({ appImage, env, home, scheme, name, mkdirSync, writeFileSync, spawn, log = () => {} }) {
  const entry = launcherEntry({ appImage, scheme, name });
  if (!entry) return false;
  try {
    const file = launcherPath({ env, home });
    mkdirSync(path.posix.dirname(file), { recursive: true });
    writeFileSync(file, entry, { mode: 0o644 });
    const p = spawn("xdg-mime", ["default", FILE, `x-scheme-handler/${scheme}`], { stdio: "ignore" });
    p.on("error", (err) => log("xdg-mime:", err.message));
    return true;
  } catch (err) {
    log("could not register the link:", err.message);
    return false;
  }
}
