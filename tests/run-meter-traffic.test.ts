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
