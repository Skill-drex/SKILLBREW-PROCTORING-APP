import test from "node:test";
import assert from "node:assert/strict";
import { warmupProfile, sanitizeWarmup, warmupEnabled, WARMUP_TEXT } from "../../src/engine/lib/warmup.js";

// Steady copy-typing: a letter every 180 ms, a 2.5 s pause (reading ahead) at every 5th word boundary.
const typist = ({ n = 300, flight = 180, every = 60, pause = 2500, deletes = 0 } = {}) => {
  const keys = [];
  let t = 0;
  for (let i = 0; i < n; i++) {
    const key = i % 6 === 5 ? " " : "a";
    keys.push({ t, key });
    t += every && i % every === every - 1 && key === " " ? pause : flight;
    if (deletes && i % Math.round(n / deletes) === 0) { keys.push({ t: t - 40, key: "Backspace" }); }
  }
  return keys;
};

test("profile summarises latency, pauses, bursts and corrections as numbers only", () => {
  const p = warmupProfile(typist({ deletes: 6 }));
  assert.ok(p.chars >= 300);
  assert.equal(p.flight_median_ms, 180);
  assert.ok(p.pauses_per_100 > 0.5 && p.pauses_per_100 < 3, String(p.pauses_per_100));
  assert.equal(p.pause_boundary_share, 1);
  assert.ok(p.burst_len_median >= 40);
  assert.ok(p.deletion_ratio > 0.01 && p.deletion_ratio < 0.05);
  assert.ok(Object.values(p).every((v) => v === null || typeof v === "number"), "no text, no key names");
});

test("too little typed gives no profile; sanitize keeps only finite numbers of the fixed shape", () => {
  assert.equal(warmupProfile(typist({ n: 60 })), null);
  const p = warmupProfile(typist());
  assert.deepEqual(sanitizeWarmup({ ...p, text: "secret", extra: 1 }), p);
  assert.equal(sanitizeWarmup({ ...p, chars: 10 }), null);
  assert.equal(sanitizeWarmup({ ...p, flight_median_ms: "x" }).flight_median_ms, null);
  assert.equal(sanitizeWarmup("nope"), null);
});

test("policy flag: on unless ?warmup=0", () => {
  assert.equal(warmupEnabled(""), true);
  assert.equal(warmupEnabled("?session=enr-1&warmup=0"), false);
  assert.ok(WARMUP_TEXT.length > 300);
});
