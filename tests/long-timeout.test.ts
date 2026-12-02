// A deadline past what setTimeout can wait is waited for in chunks, not fired at once (FOL-654).
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_TIMER_MS, setLongTimeout } from "../src/long-timeout.ts";

test("setLongTimeout: a short deadline fires; clear() stops it", async () => {
  let fired = 0;
  setLongTimeout(() => fired++, 5);
  const stopped = setLongTimeout(() => fired += 10, 5);
  stopped.clear();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fired, 1);
});

test("setLongTimeout: a deadline past 2^31-1 ms does not fire at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let fired = false;
  const day = 24 * 3600_000;
  setLongTimeout(() => (fired = true), 26 * day);
  t.mock.timers.tick(1);
  assert.equal(fired, false, "Node would have clamped it to 1 ms");
  t.mock.timers.tick(MAX_TIMER_MS);
  assert.equal(fired, false, "still a day and more to go");
  t.mock.timers.tick(26 * day - MAX_TIMER_MS);
  assert.equal(fired, true);
});
