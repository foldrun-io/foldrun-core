// A run's traffic by direction (3 Dec 2026): in and out are priced apart, so
// the meter keeps them apart; netBytes stays their sum for older readers.
import test from "node:test";
import assert from "node:assert/strict";
import { runMeter } from "../src/store.ts";

test("the run meter keeps bytes received and sent apart, and their sum", () => {
  const s = (o: Record<string, unknown>) => ({ agent: "a", instruction: "", group: 1, optional: false, events: [], status: "completed", ...o });
  const run = {
    id: "r", flow: "f", status: "completed", startedAt: "", steps: [
      s({ actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 3_000, txBytes: 500 } }),
      s({ status: "failed", actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 1_000, txBytes: null } }),
      s({ actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 9_999, txBytes: 9_999 }, carriedFrom: "run-earlier" }),
      s({ status: "skipped", actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 7, txBytes: 7 } }),
      s({ actual: null }),
    ],
  } as never;
  const m = runMeter(run);
  assert.equal(m.netInBytes, 4_000, "received: completed and failed steps, not carried or skipped");
  assert.equal(m.netOutBytes, 500, "sent: an unreadable counter adds nothing");
  assert.equal(m.netBytes, 4_500);
});

test("a step's traffic is every sandbox's, added as each returns; a record from before reads its actual", async () => {
  const { addStepTraffic, stepTraffic, runMeter } = await import("../src/store.ts");
  const step = { agent: "a", instruction: "", group: 1, optional: false, events: [], status: "completed", costUsd: 0 } as never as Parameters<typeof stepTraffic>[0] & Record<string, unknown>;
  addStepTraffic(step, { rxBytes: 1_000_000, txBytes: 10 }); // dropped, retried in a fresh sandbox
  addStepTraffic(step, null); // a go that never reached a sandbox
  addStepTraffic(step, { rxBytes: null, txBytes: null }); // counters unreadable
  addStepTraffic(step, { rxBytes: 0, txBytes: 5 }); // the go that passed
  step.actual = { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 0, txBytes: 5 };
  assert.deepEqual(stepTraffic(step), { rxBytes: 1_000_000, txBytes: 15 }, "the first sandbox's download is still counted");
  const legacy = { ...step, traffic: undefined };
  assert.deepEqual(stepTraffic(legacy), { rxBytes: 0, txBytes: 5 }, "before 3 Dec: the last sandbox's");
  const m = runMeter({ id: "r", flow: "f", status: "completed", startedAt: "", steps: [step, legacy] } as never);
  assert.deepEqual([m.netInBytes, m.netOutBytes, m.netBytes], [1_000_000, 20, 1_000_020]);
});
