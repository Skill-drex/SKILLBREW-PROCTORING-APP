// Builds the installers for the computer this runs on: preload script -> bundled agent (PyInstaller, through uv) ->
// electron-builder. Neither can build for another OS, or another processor on a Mac; CI runs this on each.
//   node scripts/package.mjs [--out DIR] [--dir] [--local | --config FILE --name NAME]     --dir: only the unpacked app
//   Which servers and name: scripts/package-config.mjs. --local is never for candidates.
// One installer serves every site in src/main/config.json.
// Everything is built in a temporary folder: macOS adds attributes to files in iCloud-synced folders (~/Documents)
// that code signing refuses.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packageConfig } from "./package-config.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const agentDir = path.join(root, "..", "proctor-agent");
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
const out = path.resolve(arg("--out") ?? path.join(root, "release"));
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });

const { config, builderArgs } = packageConfig(process.argv.slice(2), process.env, (p) => JSON.parse(readFileSync(path.resolve(root, p), "utf8")));
const ownConfig = process.argv.includes("--local") || process.argv.includes("--config");

run(process.execPath, [path.join(root, "scripts/build-preload.mjs")]);
const tmp = mkdtempSync(path.join(tmpdir(), "sb-app-build-"));
try {
  const stage = path.join(tmp, "app");
  mkdirSync(stage);
  for (const p of ["package.json", "electron-builder.config.cjs", "src", "dist", "build"]) cpSync(path.join(root, p), path.join(stage, p), { recursive: true });
  if (ownConfig) writeFileSync(path.join(stage, "src/main/config.json"), JSON.stringify(config, null, 2));

  run("uv", ["run", "--no-project", "--with", "pyinstaller", "--with", "certifi", "python", "-m", "PyInstaller", "--noconfirm", "--clean", "--log-level", "WARN",
    "--workpath", path.join(tmp, "work"), "--distpath", path.join(tmp, "agent"), path.join(agentDir, "packaging/SkillBrewProctorAgent.spec")], {
    cwd: agentDir,
    env: { ...process.env, SB_AGENT_DIR: agentDir, SB_TARGET_ARCH: process.platform === "darwin" ? (process.arch === "arm64" ? "arm64" : "x86_64") : "" },
  });
  const agentBuild = path.join(tmp, "agent", "SkillBrewProctorAgent");
  run(path.join(agentBuild, process.platform === "win32" ? "SkillBrewProctorAgent.exe" : "SkillBrewProctorAgent"), ["--version"]);

  const require = createRequire(import.meta.url);
  const electronVersion = JSON.parse(readFileSync(require.resolve("electron/package.json"), "utf8")).version;
  const builder = path.join(path.dirname(require.resolve("electron-builder/package.json")), "cli.js");
  const built = path.join(tmp, "release");
  run(process.execPath, [builder, "--config", "electron-builder.config.cjs", `-c.electronVersion=${electronVersion}`, "--publish", "never", ...builderArgs, ...(process.platform === "darwin" ? [`--${process.arch}`] : []), ...(process.argv.includes("--dir") ? ["--dir"] : [])], {
    cwd: stage,
    env: { ...process.env, SB_OUT: built, SB_AGENT_BUILD: agentBuild },
  });
  mkdirSync(out, { recursive: true });
  for (const f of readdirSync(built, { withFileTypes: true })) {
    if (f.isFile() && /^SkillBrewProctor-.*\.(dmg|exe|AppImage|deb)$/.test(f.name)) copyFileSync(path.join(built, f.name), path.join(out, f.name));
    if (f.isDirectory() && process.argv.includes("--dir")) cpSync(path.join(built, f.name), path.join(out, f.name), { recursive: true, verbatimSymlinks: true });
  }
  console.log(`built in ${out}:`, readdirSync(out).join(", "));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
