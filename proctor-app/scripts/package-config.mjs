// Which servers an installer is built for, and under which name (scripts/package.mjs).
//   (default)        src/main/config.json: the release, skillbrew.ai and skillbrew.io
//   --local          this computer's own servers (SB_APP_URL / SB_API_URL / SB_INGEST_URL): plain http, never removes itself
//   --config FILE    another environment (dev): that file's sites only, https on each site's own domain like a release,
//   --name NAME      with its own name and id ("SkillBrew Proctor <NAME>") so it is never mistaken for the release
import "../src/engine/lib/origins.js";
import { siteOf } from "../src/main/config.mjs";

const KEYS = ["appUrl", "apiUrl", "ingestUrl", "uninstallUrl"];

/** -> { config, builderArgs }. read(path) returns the parsed JSON of a file (relative to proctor-app). */
export function packageConfig(argv, env, read) {
  const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const local = argv.includes("--local");
  const file = arg("--config");
  if (local && file) throw new Error("--local or --config, not both");
  if (local) {
    const site = { id: "local", domains: ["localhost", "127.0.0.1"], appUrl: env.SB_APP_URL || "http://localhost:3001",
      apiUrl: env.SB_API_URL || "http://localhost:8000/api/", ingestUrl: env.SB_INGEST_URL || "http://localhost:8787/ingest", uninstallUrl: "" };
    return { config: { local: true, sites: [site] }, builderArgs: named("Local") };
  }
  const name = arg("--name");
  if (file && !name) throw new Error("--config needs --name: a build for another environment must not look like the release");
  const config = { dev: false, ...read(file ?? "src/main/config.json") };
  // Extra headers carry access tokens of internal environments: never in a release, which anyone can download.
  if (!file && config.sites.some((s) => s.extraHeaders)) throw new Error("extraHeaders are only allowed in a named --config build, never in the release");
  const prod = globalThis.SBOrigins.forBuild(false);
  for (const site of config.sites) {
    for (const key of KEYS) {
      if (!prod.isAllowedIngestUrl(site[key]) || siteOf(config, site[key]) !== site) throw new Error(`${site.id}: ${key} is not an https address of this site: ${site[key]}`);
    }
  }
  return { config, builderArgs: file ? named(name) : [] };
}

const named = (name) => [`-c.appId=ai.skillbrew.proctor.${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, `-c.productName=SkillBrew Proctor ${name}`];
