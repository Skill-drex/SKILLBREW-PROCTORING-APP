// Extra headers (a named dev build's access token) go to their own site only, and a release build refuses them.
import test from "node:test";
import assert from "node:assert/strict";
import { agentSiteHeaders, siteHeaders } from "../src/main/config.mjs";
import { packageConfig } from "../scripts/package-config.mjs";

const io = { id: "io", domains: ["skillbrew.io"], appUrl: "https://app.skillbrew.io", apiUrl: "https://skillbrew.io/api/",
  ingestUrl: "https://skillbrew.io/api/v1/cheating-detector/proctor/ingest/", uninstallUrl: "https://skillbrew.io/proctoring/sitting-complete",
  extraHeaders: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "s" } };
const ai = { ...io, id: "ai", domains: ["skillbrew.ai"], appUrl: "https://app.skillbrew.ai", apiUrl: "https://skillbrew.ai/api/",
  ingestUrl: "https://skillbrew.ai/api/v1/cheating-detector/proctor/ingest/", uninstallUrl: "https://skillbrew.ai/proctoring/sitting-complete", extraHeaders: undefined };
const config = { dev: false, sites: [io, ai] };

test("headers only for the site that has them, never another host or plain http", () => {
  assert.deepEqual(siteHeaders(config, "https://skillbrew.io/api/v1/cheating-detector/proctor/ingest/"), io.extraHeaders);
  for (const url of ["https://skillbrew.ai/api/", "https://evil-skillbrew.io/", "http://skillbrew.io/", "http://127.0.0.1:8795/x", "nonsense"]) {
    assert.deepEqual(siteHeaders(config, url), {}, url);
  }
  assert.deepEqual(agentSiteHeaders(config), [{ domains: ["skillbrew.io"], headers: io.extraHeaders }]);
});

test("the release (no --config) refuses extra headers; a named --config build keeps them", () => {
  const read = () => ({ sites: [io] });
  assert.throws(() => packageConfig([], {}, read), /never in the release/);
  const { config: built } = packageConfig(["--config", "dev.json", "--name", "Dev"], {}, read);
  assert.deepEqual(built.sites[0].extraHeaders, io.extraHeaders);
});
