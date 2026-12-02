import test from "node:test";
import assert from "node:assert/strict";
import { classifyUrl, classifyHost, normalizeHostList, DEFAULT_AI_HOSTS } from "../../src/engine/classify.js";

test("default AI hosts are flagged", () => {
  for (const h of DEFAULT_AI_HOSTS) assert.deepEqual(classifyHost(h), { category: "ai", flagged: true }, h);
});
test("subdomains match, lookalikes do not", () => {
  assert.equal(classifyHost("www.perplexity.ai").flagged, true);
  assert.equal(classifyHost("notyou.com").flagged, false);
  assert.equal(classifyHost("youtube.com").flagged, false);
  assert.equal(classifyHost("poe.com.evil.example").flagged, false);
});
test("leetcode solutions are reference, problem pages are not", () => {
  assert.deepEqual(classifyUrl("https://leetcode.com/problems/two-sum/solutions/123/x"), { category: "reference", flagged: true });
  assert.deepEqual(classifyUrl("https://leetcode.com/discuss/foo"), { category: "reference", flagged: true });
  assert.equal(classifyUrl("https://leetcode.com/problems/two-sum/").flagged, false);
});
test("geeksforgeeks is reference", () => {
  assert.equal(classifyUrl("https://www.geeksforgeeks.org/two-sum/").category, "reference");
});
test("custom list overrides defaults; bad URL is other", () => {
  assert.equal(classifyUrl("https://example.com/", ["example.com"]).category, "ai");
  assert.equal(classifyUrl("https://chatgpt.com/", ["example.com"]).flagged, false);
  assert.deepEqual(classifyUrl("not a url"), { category: "other", flagged: false });
});
test("normalizeHostList cleans input", () => {
  assert.deepEqual(normalizeHostList("https://www.Foo.com/path\nbar.com:8080, foo.com"), ["foo.com", "bar.com"]);
});
