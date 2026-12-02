import test from "node:test";
import assert from "node:assert/strict";
import { pushCapped } from "../../src/engine/lib/ringbuffer.js";

test("under cap keeps everything", () => {
  assert.deepEqual(pushCapped([1, 2], [3], 5), { buffer: [1, 2, 3], dropped: 0 });
});
test("over cap drops oldest and reports count", () => {
  assert.deepEqual(pushCapped([1, 2, 3], [4, 5], 4), { buffer: [2, 3, 4, 5], dropped: 1 });
});
test("does not mutate input", () => {
  const a = [1, 2];
  pushCapped(a, [3], 2);
  assert.deepEqual(a, [1, 2]);
});
