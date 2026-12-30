// Every attempt of a step is on the record, and the step's cost is the sum.
//
// A retried step used to carry only its last attempt's cost, tokens and
// sandbox seconds — each attempt overwrote the one before — and the run's
// spend, the flow's budget: and the platform's bill all read the step's
// figure. A `retry: 2` step could spend three shares while reporting one.
// The budget ceiling was also computed once before the attempt loop, so a
// retry was handed the same share the failed attempt had already spent.
//
//   node --test tests/attempt-history.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import { sumAttempts, sumTokens, cacheHitRate, runTokens, tokensOf, measuredHitRate, type FlowStep } from "../src/store.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";

type Fake = (args: RunInContainerArgs) => Promise<ContainerStepOutcome>;

async function withFake(fake: Fake, flowFile: string | null, body: () => Promise<void>, agentBudget?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-tries-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, base: process.env.FOLDRUN_RETRY_BASE_MS };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  process.env.FOLDRUN_RETRY_BASE_MS = "20";
  const prevIso = platform.isolation;
  registerPlatform({ isolation: { fake } });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/worker"), { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ndescription: works\n---\n\nWork.\n");
    if (flowFile) fs.writeFileSync(path.join(ws, "flows/f.md"), flowFile);
    if (agentBudget) fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), `---\nname: worker\ndescription: works\nbudget: ${agentBudget}\n---\n\nWork.\n`);
    await body();
  } finally {
    registerPlatform({ isolation: prevIso });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["FOLDRUN_RETRY_BASE_MS", prev.base]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ agent: "worker", instruction: "work", group: 1, optional: false, ...extra });

test("each attempt is a row, and the step's cost, tokens and seconds are the sum of the rows", async () => {
  let calls = 0;
  const fake: Fake = async () => {
    calls += 1;
    if (calls === 1) {
      return { status: "failed", result: "half done", costUsd: 0.01, usage: { inputTokens: 100, outputTokens: 10 }, reason: "OOMKilled (exit 137)", timing: { sandboxMs: 500, firstOutputMs: null, totalMs: 4000 } };
    }
    return { status: "completed", result: "done", costUsd: 0.02, usage: { inputTokens: 200, outputTokens: 20 }, timing: { sandboxMs: 500, firstOutputMs: null, totalMs: 6000 } };
  };
  await withFake(fake, null, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 2 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    const s = done!.steps[0];
    assert.equal(s.attempts, 2);
    assert.equal(s.tries?.length, 2, "one row per attempt");
    const [first, second] = s.tries!;
    assert.equal(first.n, 1);
    assert.equal(first.status, "failed");
    assert.equal(first.costUsd, 0.01);
    assert.deepEqual(first.tokens, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
    assert.equal(first.computeSecs, 4);
    assert.match(first.error ?? "", /OOMKilled/, "the attempt's own last error is on its row");
    assert.ok(first.startedAt <= first.finishedAt);
    assert.equal(second.n, 2);
    assert.equal(second.status, "completed");
    assert.equal(second.error, undefined);
    // The totals, which the run's spend and the bill read.
    assert.ok(Math.abs((s.costUsd ?? 0) - 0.03) < 1e-9, `cost is the sum: ${s.costUsd}`);
    assert.deepEqual(s.tokens, { input: 300, output: 30, cacheRead: 0, cacheWrite: 0 });
    assert.equal(s.computeSecs, 10);
  });
});

test("sumAttempts: null where no attempt reported the figure, never a made-up zero", () => {
  assert.deepEqual(sumAttempts([]), { costUsd: null, tokens: null, computeSecs: null });
  const rows = [
    { n: 1, status: "failed" as const, costUsd: null, tokens: null, computeSecs: null, startedAt: "a", finishedAt: "b" },
    { n: 2, status: "completed" as const, costUsd: 0.5, tokens: { input: 1, output: 2 }, computeSecs: 3, startedAt: "a", finishedAt: "b" },
  ];
  assert.deepEqual(sumAttempts(rows), { costUsd: 0.5, tokens: { input: 1, output: 2 }, computeSecs: 3 });
});

test("a retry's ceiling is what is left after the failed attempt spent", async () => {
  const ceilings: (number | null | undefined)[] = [];
  let calls = 0;
  const fake: Fake = async (args) => {
    calls += 1;
    ceilings.push(args.input.budgetUsd);
    if (calls === 1) return { status: "failed", result: null, costUsd: 0.04, reason: "Evicted" };
    return { status: "completed", result: "done", costUsd: 0.005 };
  };
  // The agent's own budget: (a flow's budget: gives a step no ceiling since FOL-669).
  await withFake(fake, "---\nname: f\n---\n\n1. [[worker]] — work\n   retry: 1\n", async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(ceilings.length, 2);
    assert.ok(Math.abs(ceilings[0]! - 0.05) < 1e-9, `the first attempt had the whole share: ${ceilings[0]}`);
    assert.ok(Math.abs(ceilings[1]! - 0.01) < 1e-9, `the retry had what was left, not the share again: ${ceilings[1]}`);
  }, 0.05);
});

test("nothing left after a failed attempt means no retry, said on the record", async () => {
  let calls = 0;
  const fake: Fake = async () => {
    calls += 1;
    return { status: "failed", result: null, costUsd: 0.05, reason: "Evicted" };
  };
  await withFake(fake, "---\nname: f\n---\n\n1. [[worker]] — work\n   retry: 2\n", async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 2 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.equal(calls, 1, "the executor was not asked for a second attempt");
    const s = done!.steps[0];
    assert.equal(s.tries?.length, 1);
    assert.ok(s.events.some((e) => /over budget — nothing left to spend for attempt 2/.test(e.text)), s.events.map((e) => e.text).join(" | "));
  }, 0.05);
});

test("a person's stop mid-step is said on the step, and the step is not retried", async () => {
  const { readRun, writeRun } = await import("../src/store.ts");
  let calls = 0;
  const fake: Fake = async (args) => {
    calls += 1;
    // What stopRun does from another process while the step runs: flag the
    // record, then destroy the sandbox — which ends the attempt as a failure.
    const rec = readRun("acme", "desk", args.runId!)!;
    rec.stopRequested = true;
    rec.status = "failed";
    rec.steps[0].events.push({ t: new Date().toISOString(), type: "error", text: "stopped by a person — sandbox destroyed" });
    writeRun("acme", "desk", rec);
    return { status: "failed", result: null, costUsd: null, reason: "Error (exit 143)" };
  };
  await withFake(fake, null, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(calls, 1, "a stopped step is not retried");
    assert.equal(done?.stopRequested, true);
    const texts = done!.steps[0].events.map((e) => e.text);
    assert.ok(texts.some((t) => /stopped by a person mid-run/.test(t)), `the trail says a person stopped it: ${texts.join(" | ")}`);
  });
});

test("a stop by an A2A caller is said as theirs on the step, and stoppedBy survives the loop's save", async () => {
  const { readRun, writeRun, stoppedByText } = await import("../src/store.ts");
  const fake: Fake = async (args) => {
    // What stopRun(…, { by }) writes from another process (1 Nov 2026).
    const rec = readRun("acme", "desk", args.runId!)!;
    rec.stopRequested = true;
    rec.stoppedBy = "A2A caller partner";
    rec.status = "failed";
    writeRun("acme", "desk", rec);
    return { status: "failed", result: null, costUsd: null, reason: "Error (exit 143)" };
  };
  await withFake(fake, null, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.stopRequested, true);
    assert.equal(done?.stoppedBy, "A2A caller partner", "the loop's own save keeps who stopped it");
    const texts = done!.steps[0].events.map((e) => e.text);
    assert.ok(texts.some((t) => /stopped by A2A caller partner mid-run/.test(t)), texts.join(" | "));
    assert.ok(!texts.some((t) => /stopped by a person mid-run — its sandbox/.test(t)), texts.join(" | "));
  });
  assert.equal(stoppedByText({}), "a person");
  assert.equal(stoppedByText({ stoppedBy: "  " }), "a person");
  assert.equal(stoppedByText(null), "a person");
});

test("token counts: cache traffic summed beside fresh input, hit rate from the reads", () => {
  assert.deepEqual(
    tokensOf({ inputTokens: 1000, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0 }),
    { input: 1000, output: 20, cacheRead: 900, cacheWrite: 0 },
  );
  assert.equal(tokensOf(null), null);
  // An attempt recorded before the split has no cache fields; the sum keeps them once any row has them.
  const old = { input: 5000, output: 50 };
  const fresh = { input: 1000, output: 20, cacheRead: 900, cacheWrite: 0 };
  assert.deepEqual(sumTokens([old, fresh]), { input: 6000, output: 70, cacheRead: 900, cacheWrite: 0 });
  assert.deepEqual(sumTokens([old, old]), { input: 10000, output: 100 });
  assert.equal(cacheHitRate(fresh), 0.9);
  // An old record cannot say; nor can a step with no input.
  assert.equal(cacheHitRate(old), null);
  assert.equal(cacheHitRate({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), null);
  assert.deepEqual(
    runTokens({ steps: [{ tokens: fresh }, { tokens: null }, { tokens: fresh }] as never }),
    { input: 2000, output: 40, cacheRead: 1800, cacheWrite: 0 },
  );
  assert.equal(runTokens({ steps: [] }), null);
  // Turns sum across attempts; attempts from before they were counted add nothing.
  const t = sumAttempts([
    { n: 1, status: "failed", costUsd: 0.1, tokens: null, turns: 4, computeSecs: 1, startedAt: "", finishedAt: "" },
    { n: 2, status: "completed", costUsd: 0.1, tokens: null, turns: 6, computeSecs: 1, startedAt: "", finishedAt: "" },
    { n: 3, status: "completed", costUsd: 0.1, tokens: null, computeSecs: 1, startedAt: "", finishedAt: "" },
  ]);
  assert.equal(t.turns, 10);
  assert.equal(sumAttempts([{ n: 1, status: "completed", costUsd: 0, tokens: null, computeSecs: 0, startedAt: "", finishedAt: "" }]).turns, undefined);
  // The share over several: only counts that report the split.
  assert.equal(measuredHitRate([old, fresh, null]), 0.9);
  assert.equal(measuredHitRate([old]), null);
});

test("FOL-122: the start-up marks and the origin they count from are recorded together, attempt by attempt", async () => {
  const origin = Date.parse("2026-11-05T10:00:00.000Z");
  let calls = 0;
  const fake: Fake = async () => {
    calls += 1;
    if (calls === 1) {
      return { status: "failed", result: null, costUsd: 0, reason: "OOMKilled (exit 137)", timing: { sandboxMs: 500, firstOutputMs: null, totalMs: 4000, phases: { ready: 1200, model: 3000 }, origin } };
    }
    // A driver that reports no phases (a resumed one): neither is kept.
    return { status: "completed", result: "done", costUsd: 0, timing: { sandboxMs: 500, firstOutputMs: null, totalMs: 6000 } };
  };
  await withFake(fake, null, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const s = done!.steps[0];
    assert.equal(s.startup, null);
    assert.equal(s.startupAt, null, "no origin without the marks it is the origin of");
  });
  // A run whose only attempt reports both: both are on the step.
  const once: Fake = async () => ({ status: "completed", result: "done", costUsd: 0, timing: { sandboxMs: 500, firstOutputMs: null, totalMs: 4000, phases: { ready: 1200, model: 3000 }, origin } });
  await withFake(once, null, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const s = done!.steps[0];
    assert.deepEqual(s.startup, { ready: 1.2, model: 3 });
    assert.equal(s.startupAt, new Date(origin).toISOString());
  });
});

test("only the host outcome marks a failed try and the retry keeps its own bytes", async () => {
  let n = 0;
  await withFake(async args => {
    args.emit("error", "sandbox ended: pod gone");
    const first = ++n === 1;
    return { status: first ? "failed" : "completed", ours: "pod_gone", costUsd: 1, result: first ? null : "done",
      res: { busyCpuSecs: 1, throttledSecs: 0, peakMemBytes: 0, rxBytes: first ? 7 : 3, txBytes: 1 },
      timing: { sandboxMs: 10, firstOutputMs: null, totalMs: 1000 } };
  }, null, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const { runMeter } = await import("../src/store.ts");
    assert.deepEqual(done!.steps[0].tries!.map(t => t.ours), ["pod_gone", undefined]);
    assert.equal(runMeter(done!).netBytes, 4);
    assert.equal(runMeter(done!).computeSecs, 1);
    assert.equal(done!.steps[0].computeSecs, 2);
  });
});

test("a re-attached replacement keeps the lost worker's own row beside its own (FOL-662)", async () => {
  const { recordAttempt } = await import("../src/runner.ts");
  const lost = { n: 1, status: "failed", ours: "worker_lost", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:01:00Z", costUsd: 1, computeSecs: 5, tokens: null };
  const step = { events: [], costUsd: 2, computeSecs: 7, tries: [lost], finishedAt: "2026-01-01T00:03:00Z" } as never as Parameters<typeof recordAttempt>[0];
  recordAttempt(step, 1, "failed", "2026-01-01T00:02:00Z", 0, true);
  assert.deepEqual(step.tries!.map((t) => t.ours), ["worker_lost", undefined]);
});
