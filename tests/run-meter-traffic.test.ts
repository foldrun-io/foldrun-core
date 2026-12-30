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

test("each go counted once; a pre-3-Dec step resumed mid-run keeps its measured go; a rewound or carried step's bytes count", async () => {
  const { addStepTraffic, runMeter } = await import("../src/store.ts");
  const s = { status: "completed" } as Record<string, unknown> as Parameters<typeof addStepTraffic>[0];
  addStepTraffic(s, { rxBytes: 100, txBytes: 1 }, "go-1");
  addStepTraffic(s, { rxBytes: 100, txBytes: 1 }, "go-1"); // the next driver recovers the same go after a restart
  addStepTraffic(s, { rxBytes: 50, txBytes: 2 }, "go-2");
  assert.deepEqual([s.traffic!.rxBytes, s.traffic!.txBytes, s.traffic!.goes], [150, 3, ["go-1", "go-2"]]);

  const legacy = { status: "running", actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 70, txBytes: 7 } } as Record<string, unknown> as Parameters<typeof addStepTraffic>[0];
  addStepTraffic(legacy, { rxBytes: 30, txBytes: 3 }, "go-9");
  assert.deepEqual([legacy.traffic!.rxBytes, legacy.traffic!.txBytes], [100, 10], "the go measured before the upgrade is kept");

  const run = {
    id: "r", flow: "f", status: "failed", startedAt: "",
    steps: [
      { status: "skipped", traffic: { rxBytes: 10, txBytes: 1 } }, // a loop rewound it, then a budget skipped it
      { status: "completed", carriedFrom: "r0", traffic: null, actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 999, txBytes: 999 } }, // carried: the source's
      { status: "completed", carriedFrom: "r0", traffic: { rxBytes: 5, txBytes: 5 } }, // carried, then run again here
      { status: "completed", actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 3, txBytes: 4 } }, // a record from before
    ],
  };
  const m = runMeter(run as never);
  assert.deepEqual([m.netInBytes, m.netOutBytes], [18, 10]);
});

test("a pre-3-Dec step retried by a go that read no counters keeps its measured bytes; a carried one is never seeded", async () => {
  const { addStepTraffic } = await import("../src/store.ts");
  const legacy = { actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 70, txBytes: 7 } } as Record<string, unknown> as Parameters<typeof addStepTraffic>[0];
  addStepTraffic(legacy, { rxBytes: null, txBytes: null }, "go-1");
  assert.deepEqual([legacy.traffic?.rxBytes, legacy.traffic?.txBytes], [70, 7], "seeded before actual is overwritten");
  const carried = { carriedFrom: "r0", actual: { busyCpuSecs: 1, peakMemBytes: 1, rxBytes: 999, txBytes: 999 } } as Record<string, unknown> as Parameters<typeof addStepTraffic>[0];
  addStepTraffic(carried, { rxBytes: 5, txBytes: 6 }, "go-2");
  assert.deepEqual([carried.traffic?.rxBytes, carried.traffic?.txBytes], [5, 6], "the source run's bytes are not added");
});

// FOL-660: the run line and the run's estimate price one meter. Door-metered
// tokens are billed by the door's rows, so the meter leaves them out; an
// operator attempt the door did not meter stays in, with its reserved compute.
test("runListMeter is the run meter plus the hold+work compute meter, door tokens left to the door", async () => {
  const { runListMeter, runMeter, runComputeMeter } = await import("../src/store.ts");
  const s = (o: Record<string, unknown>) => ({ agent: "a", instruction: "", group: 1, optional: false, events: [], status: "completed", ...o });
  const run = {
    id: "r", flow: "f", status: "completed", startedAt: "", steps: [
      s({ costUsd: 5, supply: "operator", meteredAtDoor: true, computeSecs: 100, reserved: { cpus: 2, memGiB: 4 } }),
      s({ costUsd: 0.5, supply: "operator", computeSecs: 10 }),
      s({ costUsd: 9, supply: "own", computeSecs: 20, reserved: { cpus: 1, memGiB: 2 } }),
    ],
  } as never;
  const m = runListMeter(run);
  assert.deepEqual({ ...m, compute: undefined }, { ...runMeter(run), compute: undefined });
  assert.deepEqual(m.compute, runComputeMeter(run));
  assert.equal(m.tokenCostUsd, 0.5, "only the operator attempt the door did not meter");
  assert.equal(m.compute.coreSecs, 220);
});

test("host losses stay on the record but only the completed retry is billed", async () => {
  const { runListMeter, executionMeter, billedTokenCost, unchargedTry } = await import("../src/store.ts");
  const { parseDriverLine } = await import("../src/run-container.ts");
  const spoof = parseDriverLine('{"e":"done","ours":"pod_gone","status":"failed","reason":"pod gone"}');
  assert.ok(spoof && !("ours" in spoof));
  const lost = { n: 1, status: "lost", ours: "browser_lost", supply: "operator", costUsd: 2, computeSecs: 4, rxBytes: 8, txBytes: 3, execution: "x", startedAt: "2026-01-01", finishedAt: "2026-01-02" };
  const done = { ...lost, n: 2, status: "completed", costUsd: 1, computeSecs: 5, startedAt: lost.finishedAt, finishedAt: "2026-01-03" };
  const step = { status: "completed", meterId: "m", tries: [lost, done], costUsd: 3, computeSecs: 9, traffic: { rxBytes: 16, txBytes: 6 } };
  const run = { id: "r", steps: [step] } as never;
  assert.equal(billedTokenCost(step as never), 1);
  for (const m of [runListMeter(run), executionMeter(run, "x")]) {
    assert.equal(m.computeSecs, 5);
    assert.equal(m.compute.flatSecs, 5);
    assert.equal(m.tokenCostUsd, 1);
    assert.equal(m.netBytes, 11);
  }
  const at = (createdAt: string) => unchargedTry(run, { runId: "r", meter: "m", createdAt });
  assert.equal(at(lost.startedAt), lost);
  assert.equal(at(done.startedAt), undefined);
  assert.equal(at(done.finishedAt), undefined);
  assert.equal(step.computeSecs, 9);
  step.tries.pop();
  assert.equal(runMeter(run).steps, 0);
  assert.equal(runMeter(run).netBytes, 0);
});
