// The memory a step is recorded as having used is its high-water mark. gVisor
// keeps none (only memory.usage_in_bytes), so the driver samples it; read at
// the end alone, a render that held gigabytes was recorded as 0.23 GiB
// (2 Jan 2027).
//
//   node --test tests/memory-peak.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { DRIVER } from "../src/run-container.ts";

/** The driver's own sampler and readActuals, over a made-up /sys. */
function driverOver(files: Record<string, string>) {
  const code = DRIVER.slice(DRIVER.indexOf("let sampledPeak = 0;"), DRIVER.indexOf("\n}\n", DRIVER.indexOf("function readActuals()")) + 3);
  const fs = { readFileSync: (p: string) => { if (!(p in files)) throw new Error("ENOENT " + p); return files[p]; } };
  let tick: (() => void) | null = null;
  const every = (fn: () => void) => { tick = fn; return { unref() {} }; };
  const readActuals = new Function("fs", "setInterval", code + "\nreturn readActuals;")(fs, every) as () => { peakMemBytes: number | null };
  return { readActuals, tick: () => tick?.() };
}

test("gVisor: the largest usage seen while the step ran, not what was left at the end", () => {
  const usage = "/sys/fs/cgroup/memory/memory.usage_in_bytes";
  const files: Record<string, string> = { [usage]: "0\n" };
  const d = driverOver(files);
  files[usage] = "5000\n"; d.tick();
  files[usage] = "300\n"; d.tick();
  assert.equal(d.readActuals().peakMemBytes, 5000);
});

test("cgroup v2: the kernel's own peak", () => {
  const d = driverOver({ "/sys/fs/cgroup/memory.peak": "7000\n" });
  assert.equal(d.readActuals().peakMemBytes, 7000);
});

test("neither file: unknown, never zero", () => {
  assert.equal(driverOver({}).readActuals().peakMemBytes, null);
});
