// Which servers an installer is built for (scripts/package.mjs). Release: src/main/config.json. --local: this computer.
// --config FILE: another environment (dev), with its own name and id, and the same https rules as a release.
import assert from "node:assert/strict";
import test from "node:test";
import { packageConfig } from "../scripts/package-config.mjs";

const RELEASE = { sites: [{ id: "ai", domains: ["skillbrew.ai"], appUrl: "https://app.skillbrew.ai", apiUrl: "https://skillbrew.ai/api/", ingestUrl: "https://skillbrew.ai/api/v1/cheating-detector/proctor/ingest/", uninstallUrl: "https://skillbrew.ai/proctoring/sitting-complete" }] };
const DEV = { sites: [{ id: "dev", domains: ["dev.skillbrew.ai"], appUrl: "https://dev-app.dev.skillbrew.ai", apiUrl: "https://dev.skillbrew.ai/api/", ingestUrl: "https://dev.skillbrew.ai/api/v1/cheating-detector/proctor/ingest/", uninstallUrl: "https://dev.skillbrew.ai/proctoring/sitting-complete" }] };
const files = { "src/main/config.json": RELEASE, "dev.json": DEV };
const read = (p) => structuredClone(files[p] ?? (() => { throw new Error("no file " + p); })());

test("a release build: config.json, the real name and id", () => {
  const r = packageConfig([], {}, read);
  assert.equal(r.config.sites[0].id, "ai");
  assert.equal(r.config.local, undefined);
  assert.deepEqual(r.builderArgs, []);
});

test("--config: that environment only, with its own name and id, still a release-type build (https, removes itself)", () => {
  const r = packageConfig(["--config", "dev.json", "--name", "Dev"], {}, read);
  assert.deepEqual(r.config.sites.map((s) => s.id), ["dev"]);
  assert.equal(r.config.local, undefined, "not a local build: plain http stays refused");
  assert.deepEqual(r.builderArgs, ["-c.appId=ai.skillbrew.proctor.dev", "-c.productName=SkillBrew Proctor Dev"]);
});

test("--config needs --name, and refuses addresses that are not https on the site's own domain", () => {
  assert.throws(() => packageConfig(["--config", "dev.json"], {}, read), /--name/);
  const bad = (change) => { files["bad.json"] = { sites: [{ ...DEV.sites[0], ...change }] }; return () => packageConfig(["--config", "bad.json", "--name", "Dev"], {}, read); };
  assert.throws(bad({ apiUrl: "http://dev.skillbrew.ai/api/" }), /apiUrl/);
  assert.throws(bad({ ingestUrl: "https://skillbrew.ai/api/v1/cheating-detector/proctor/ingest/" }), /ingestUrl/, "another site's (production) server");
  assert.throws(() => packageConfig(["--config", "dev.json", "--name", "Dev", "--local"], {}, read), /not both/);
});

test("--local is unchanged", () => {
  const r = packageConfig(["--local"], { SB_APP_URL: "http://localhost:3333" }, read);
  assert.equal(r.config.local, true);
  assert.equal(r.config.sites[0].appUrl, "http://localhost:3333");
  assert.deepEqual(r.builderArgs, ["-c.appId=ai.skillbrew.proctor.local", "-c.productName=SkillBrew Proctor Local"]);
});
