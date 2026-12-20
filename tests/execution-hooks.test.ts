// FOL-713 B3b: every launch of a step is one execution a platform funds
// before it starts (stepAdmit) and closes once it is over (stepClosed), with
// each attempt's try row tagged with it, so the platform bills an execution
// by its own rows (executionMeter).
//
//   node --test tests/execution-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createFlowRun, driveRun, recordAttempt, startFlowRun, waitForRun } from "../src/runner.ts";
import { loadCatalog } from "../src/catalog.ts";
import { executionMeter, executionTries, meteredSteps, accountDir, workspaceDir, readRun, runExecutions, runFailure, runListMeter, writeRun, type FlowStep, type RunRecord } from "../src/store.ts";
import { resolveModel } from "../src/model-names.ts";
import { matchesRunFilter } from "../src/runs-filter.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";

type Fake = (args: RunInContainerArgs) => Promise<ContainerStepOutcome>;
type Calls = { admit: { step: number; id: string; resume: boolean; model?: string; wireModel?: string; modelChange?: boolean; agent: string }[]; attempted: { step: number; id: string }[]; closed: { step: number; id: string; status: string }[] };

async function withHooks(fake: Fake, refuse: (step: number, admits: number, model?: string) => string | null, body: (calls: Calls) => Promise<void>, hooks = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-exec-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, base: process.env.FOLDRUN_RETRY_BASE_MS };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  process.env.FOLDRUN_RETRY_BASE_MS = "20";
  const before = { isolation: platform.isolation, stepAdmit: platform.stepAdmit, stepAttempted: platform.stepAttempted, stepClosed: platform.stepClosed };
  const calls: Calls = { admit: [], attempted: [], closed: [] };
  registerPlatform(
    hooks
      ? {
          isolation: { fake },
          stepAdmit: async (a) => {
            calls.admit.push({ step: a.step, id: a.executionId, resume: a.resume, model: a.model, wireModel: a.wireModel, modelChange: a.modelChange, agent: a.agent });
            return a.resume && !a.modelChange ? null : refuse(a.step, calls.admit.filter((c) => !c.resume || c.modelChange).length, a.model);
          },
          stepAttempted: async (a) => void calls.attempted.push({ step: a.step, id: a.executionId }),
          stepClosed: async (a) => void calls.closed.push({ step: a.step, id: a.executionId, status: a.run.steps[a.step].status }),
        }
      : { isolation: { fake }, stepAdmit: undefined, stepAttempted: undefined, stepClosed: undefined },
  );
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    for (const a of ["worker", "fixer", "pricey"]) {
      fs.mkdirSync(path.join(ws, "agents", a), { recursive: true });
      fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: works\n${a === "pricey" ? "model: opus\n" : ""}---\n\nWork.\n`);
    }
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    await body(calls);
  } finally {
    registerPlatform(before);
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["FOLDRUN_RETRY_BASE_MS", prev.base]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A billed record: some hook registered while recordAttempt runs. */
function billingOn(fn: () => void): void {
  const before = platform.stepClosed;
  registerPlatform({ stepClosed: async () => undefined });
  try {
    fn();
  } finally {
    registerPlatform({ stepClosed: before });
  }
}

const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ agent: "worker", instruction: "work", group: 1, optional: false, ...extra });
const ok = (cost = 0.02): ContainerStepOutcome => ({ status: "completed", result: "done", costUsd: cost, usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 2000 } });
const bad = (cost = 0.01): ContainerStepOutcome => ({ status: "failed", result: "no", costUsd: cost, usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, reason: "boom", timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 1000 } });

test("a retried step is ONE execution: admitted once, each attempt reported, closed once, every try row tagged", async () => {
  let n = 0;
  await withHooks(async () => (++n === 1 ? bad() : ok()), () => null, async (calls) => {
    const run = startFlowRun("acme", "desk", [step({ retry: 2 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    const s = done!.steps[0];
    assert.equal(calls.admit.filter((c) => !c.resume).length, 1);
    assert.equal(calls.attempted.length, 2, "both attempts reported");
    assert.equal(calls.closed.length, 1);
    assert.equal(calls.closed[0].status, "completed", "closed once it is over");
    const id = calls.admit[0].id;
    assert.match(id, /^x-[0-9a-f]{16}$/);
    assert.equal(s.executionId, id);
    assert.equal(s.executionClosed, id);
    assert.deepEqual(s.tries!.map((t) => t.execution), [id, id]);
    // The execution's meter is its rows: both attempts' tokens.
    // One execution holding every try: its meter is the run's own.
    const whole = runListMeter(done!);
    const mine = executionMeter(done!, id);
    assert.equal(mine.tokenCostUsd, whole.tokenCostUsd);
    assert.equal(mine.computeSecs, whole.computeSecs);
    assert.equal(mine.compute.flatSecs + mine.compute.coreSecs, whole.compute.flatSecs + whole.compute.coreSecs);
    assert.equal(mine.netInBytes, whole.netInBytes);
    assert.deepEqual(runExecutions(done!), [id]);
  });
});

test("two steps are two executions; a refusal fails the step not started and the run starts nothing after it", async () => {
  await withHooks(async () => ok(), (stepIndex) => (stepIndex === 1 ? "your plan's credit renews on 1 Jan · turn on pay as you go or top up" : null), async (calls) => {
    const run = startFlowRun("acme", "desk", [step(), step({ group: 2 }), step({ group: 3 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.equal(done!.steps[0].status, "completed");
    assert.equal(done!.steps[1].status, "failed");
    assert.match(done!.steps[1].events.at(-1)?.text ?? "", /not started — your plan's credit renews/);
    assert.equal(done!.steps[1].tries?.length ?? 0, 0, "nothing ran");
    assert.equal(done!.steps[2].status === "completed", false, "no later group");
    assert.equal(calls.admit.filter((c) => !c.resume).length, 2, "the third step was never admitted");
    assert.deepEqual(calls.closed.map((c) => c.step), [0], "a refused execution has nothing to close");
    assert.match(done!.billingRefused ?? "", /plan's credit/);
    const firsts = calls.admit.filter((c) => !c.resume);
    assert.notEqual(firsts[0].id, firsts[1].id);
  });
});

test("an on-fail rescue is its own execution with its own try row; a refusal also stops the rescue", async () => {
  let n = 0;
  await withHooks(async () => (++n === 1 ? bad() : ok()), () => null, async (calls) => {
    const run = startFlowRun("acme", "desk", [step({ onFail: "fixer" })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed", "rescued");
    const rescue = done!.steps.find((s) => s.rescueOf === "worker")!;
    assert.ok(rescue.executionId && rescue.executionId !== done!.steps[0].executionId);
    assert.equal(rescue.tries?.length, 1);
    assert.equal(rescue.tries![0].execution, rescue.executionId);
    assert.equal(calls.closed.length, 2);
  });
  await withHooks(async () => bad(), (_s, admits) => (admits === 2 ? "refused" : null), async (calls) => {
    const run = startFlowRun("acme", "desk", [step({ onFail: "fixer" })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    const rescue = done!.steps.find((s) => s.rescueOf === "worker");
    assert.ok(!rescue || !rescue.tries?.length, "the rescue did not run");
    assert.equal(calls.admit.filter((c) => !c.resume).length, 2);
  });
});

test("an on-fail rescue keeps comparison settings after the failed step used retry settings", async () => {
  const settings: unknown[][] = [];
  await withHooks(async ({ input }) => {
    settings.push([input.model, input.effort]);
    return settings.length < 3 ? bad() : ok();
  }, () => null, async () => {
    const run = startFlowRun("acme", "desk", [
      step({ model: "sonnet", effort: "medium", retry: 1, retryModels: ["haiku"], retryEffort: "low", onFail: "pricey" }),
    ], "eval:compare", "opus", [], "high");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.deepEqual(settings, [
      [resolveModel("sonnet"), "medium"], [resolveModel("haiku"), "low"], [resolveModel("sonnet"), "medium"],
    ]);
    const rescue = done.steps.find((s) => s.rescueOf === "worker")!;
    assert.deepEqual(rescue.tries?.map((t) => [t.modelSource, t.effortSource]), [["request", "request"]]);
  });
});

test("a billed rescue whose provider refuses it does not contribute a model", async () => {
  let launches = 0;
  await withHooks(async () => {
    launches++;
    return bad();
  }, () => null, async (calls) => {
    const prev = platform.ownModelKeys;
    registerPlatform({ ownModelKeys: () => false });
    try {
      const file = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/agents/pricey/agent.md");
      fs.writeFileSync(file, "---\nname: pricey\nmodel: opus\nprovider: { base_url: 'https://example.invalid' }\n---\nWork.\n");
      const run = startFlowRun("acme", "desk", [step({ onFail: "pricey" })], "f", "sonnet");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.status, "failed");
      assert.equal(launches, 1);
      assert.ok(calls.admit.some((call) => call.agent === "pricey"));
      const rescue = done.steps.find((s) => s.rescueOf === "worker")!;
      assert.equal(rescue.status, "failed");
      assert.equal(rescue.model, undefined);
      assert.deepEqual(rescue.tries?.map((t) => t.model), [undefined]);
      assert.equal(matchesRunFilter(done, { model: "opus" }), false);
    } finally {
      registerPlatform({ ownModelKeys: prev });
    }
  });
});

test("an execution's meter bills each try at the size it ran at, and its own bytes", () => {
  const run = {
    steps: [
      {
        agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0, attempts: 2,
        traffic: { rxBytes: 300, txBytes: 30 },
        tries: [
          { n: 1, status: "failed", costUsd: 0, tokens: null, computeSecs: 10, startedAt: "", finishedAt: "", execution: "x-1", reserved: { cpus: 1, memGiB: 2 }, rxBytes: 100, txBytes: 10 },
          { n: 2, status: "completed", costUsd: 0, tokens: null, computeSecs: 5, startedAt: "", finishedAt: "", execution: "x-1", reserved: { cpus: 2, memGiB: 4 }, rxBytes: 200, txBytes: 20 },
        ],
      },
    ],
  } as unknown as RunRecord;
  const m = executionMeter(run, "x-1");
  assert.equal(m.compute.coreSecs, 10 * 1 + 5 * 2);
  assert.equal(m.compute.gibSecs, 10 * 2 + 5 * 4);
  assert.equal(m.netInBytes, 300);
  assert.equal(m.netOutBytes, 30);
  const untagged = executionMeter(run, undefined);
  assert.equal(untagged.netInBytes, 0, "no bytes left for untagged rows");
  assert.equal(untagged.steps, 0);
});

// Codex on B3b-1: each test below fails on 6eb52f7.

test("without billing hooks a rescue's record is exactly as before: no try row of its own", async () => {
  let n = 0;
  await withHooks(async () => (++n === 1 ? bad() : ok(0.05)), () => null, async () => {
    const run = startFlowRun("acme", "desk", [step({ onFail: "fixer" })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    const rescue = done!.steps.find((s) => s.rescueOf === "worker")!;
    assert.equal(rescue.tries?.length ?? 0, 0, "no row added when nothing bills by rows");
  }, false);
});

test("admission is asked for the model the step will run on: the agent's own before the flow default", async () => {
  await withHooks(async () => ok(), () => null, async (calls) => {
    const run = startFlowRun("acme", "desk", [step({ agent: "pricey" })], "f", "haiku");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(calls.admit[0].model, resolveModel("opus"));
  });
});

test("admission checks inherited models and a refusal prevents launch", async () => {
  let launched = 0;
  await withHooks(async () => {
    launched++;
    return ok();
  }, (_step, _admits, model) => model === resolveModel("opus") ? "model disabled in console" : null, async (calls) => {
    fs.writeFileSync(path.join(accountDir("acme"), "AGENTS.md"), "---\nmodel: opus\neffort: high\n---\n");
    const project = path.join(workspaceDir("acme", "desk"), "AGENTS.md");
    fs.writeFileSync(project, "---\nmodel: haiku\n---\n");

    const first = startFlowRun("acme", "desk", [step()], "f");
    const { run: completed } = await waitForRun("acme", "desk", first.id, 20_000);
    assert.equal(completed?.status, "completed");
    assert.equal(calls.admit[0]?.model, resolveModel("haiku"));
    assert.equal(completed.steps[0]?.modelSource, "project");
    assert.equal(completed.steps[0]?.effortSource, "team");

    fs.unlinkSync(project);
    const second = startFlowRun("acme", "desk", [step()], "f");
    const { run: refused } = await waitForRun("acme", "desk", second.id, 20_000);
    assert.equal(refused?.status, "failed");
    assert.equal(calls.admit.at(-1)?.model, resolveModel("opus"));
    assert.match(refused.billingRefused ?? "", /model disabled in console/);
    assert.equal(launched, 1);
  });
});

test("admission reads only the target agent's model, and skips that read for an explicit model", async (t) => {
  const readFileSync = fs.readFileSync;
  const reads: string[] = [];
  let atAdmission: string[] = [];
  await withHooks(async () => ok(), () => {
    atAdmission = [...reads];
    return "stop at admission";
  }, async (calls) => {
    const read = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
      const [file] = args;
      if (typeof file === "string" && file.endsWith("/agent.md")) reads.push(path.basename(path.dirname(file)));
      return readFileSync(...args);
    });
    try {
      for (const model of [undefined, "haiku"]) {
        const run = createFlowRun("acme", "desk", [step({ agent: "pricey", model })], "f");
        reads.length = 0;
        await driveRun("acme", "desk", run);
        assert.equal(calls.admit.at(-1)?.model, resolveModel(model ?? "opus"));
        // The driver reads the whole team once for budgets before admission.
        const teamReads = ["fixer", "pricey", "worker"];
        assert.deepEqual(atAdmission, model ? teamReads : [...teamReads, "pricey"]);
      }
    } finally {
      read.mock.restore();
    }
  });
});

test("retry names the same funded model and overrides effort without changing payer", async () => {
  let n = 0;
  await withHooks(async () => (++n === 1 ? bad() : ok()), () => null, async (calls) => {
    const run = startFlowRun("acme", "desk", [step({ agent: "pricey", retry: 1, retryModels: ["opus"], retryEffort: "high" })], "f", "haiku");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(calls.admit.some(c => c.modelChange), false);
    assert.deepEqual(done.steps[0].tries?.map(t => [t.modelSource, t.effortSource]), [["agent", "default"], ["retry", "retry"]]);
    assert.equal(done.steps[0].effort, "high");
  });
});

test("a retry on another model is admitted again; refused, the run ends refused, said as the reason", async () => {
  await withHooks(async () => bad(), (_s, admits, model) => (admits === 2 && model === resolveModel("opus") ? "Max models are paid from bought credit only" : null), async (calls) => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1, retryModels: ["opus"] }), step({ group: 2 })], "f", "haiku");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    const change = calls.admit.find((c) => c.modelChange);
    assert.ok(change, "re-admitted for the second model");
    assert.equal(change!.model, resolveModel("opus"));
    assert.equal(done!.steps[0].tries?.length, 1, "the second attempt never ran");
    assert.match(done!.billingRefused ?? "", /bought credit only/);
    assert.equal(done!.steps[1].status === "completed", false);
    assert.match(runFailure(done!)?.reason ?? "", /not started — Max models/);
  });
});

test("a refused sibling in a parallel group ends the run; the other finishes and is closed", async () => {
  await withHooks(async () => ok(), (stepIndex) => (stepIndex === 1 ? "no credit" : null), async (calls) => {
    const run = startFlowRun("acme", "desk", [step(), step(), step({ group: 2 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.equal(done!.steps[0].status, "completed");
    assert.equal(done!.steps[1].status, "failed");
    assert.notEqual(done!.steps[2].status, "completed");
    assert.deepEqual(calls.closed.map((c) => c.step), [0]);
    assert.match(runFailure(done!)?.reason ?? "", /not started — no credit/);
  });
});

test("the untagged meter bills a step with no rows at all from its own figures, as runListMeter does", () => {
  const run = {
    steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0.4, computeSecs: 30, attempts: 1, traffic: { rxBytes: 50, txBytes: 5 } }],
  } as unknown as RunRecord;
  const whole = runListMeter(run);
  const m = executionMeter(run, undefined);
  assert.equal(m.tokenCostUsd, whole.tokenCostUsd);
  assert.ok(m.tokenCostUsd > 0);
  assert.equal(m.computeSecs, whole.computeSecs);
  assert.equal(m.compute.flatSecs + m.compute.coreSecs, whole.compute.flatSecs + whole.compute.coreSecs);
  assert.equal(m.netInBytes, 50);
  assert.equal(m.steps, 1);
});

// Codex round 2 on B3b-1: each test below fails on 5cf1f42.

test("admission names the model as sent on the wire: a family the gateway maps is asked under the mapped id", async () => {
  const before = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL;
  process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = "claude-fable-5-2";
  try {
    await withHooks(async () => ok(), () => null, async (calls) => {
      const run = startFlowRun("acme", "desk", [step({ model: "opus" })], "f");
      await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(calls.admit[0].wireModel, "claude-fable-5-2");
      assert.equal(calls.admit[0].model, "opus", "the resolved family too, for a supply's own table");
    });
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL;
    else process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = before;
  }
});

test("a step still stored on a retired tier word runs on its family, saying the family to write (FOL-753 M1c)", async () => {
  let ran = 0;
  await withHooks(async () => (ran++, ok()), () => null, async () => {
    const run = startFlowRun("acme", "desk", [step({ model: "max" })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(ran, 1);
    const said = done!.steps[0].events.map((e) => e.text).join("\n");
    assert.match(said, /model: "max" is no longer a model name.*`opus`.*runs on opus/);
  });
});

test("the untagged meter bills a legacy row with no seconds at its step's seconds and size, as runListMeter does", () => {
  const run = {
    steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0, computeSecs: 30, attempts: 1, reserved: { cpus: 2, memGiB: 4 },
      tries: [{ n: 1, status: "completed", costUsd: 0, tokens: null, computeSecs: null, startedAt: "", finishedAt: "" }] }],
  } as unknown as RunRecord;
  const whole = runListMeter(run);
  const m = executionMeter(run, undefined);
  assert.ok(whole.compute.coreSecs > 0);
  assert.equal(m.compute.coreSecs, whole.compute.coreSecs);
  assert.equal(m.compute.gibSecs, whole.compute.gibSecs);
});

test("a try's bytes are what came after its attempt began, never an older row's that counted none", () => {
  const s = {
    agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0, attempts: 2, executionId: "x-new",
    traffic: { rxBytes: 120, txBytes: 0 },
    trafficMark: { rxBytes: 100, txBytes: 0 },
    tries: [{ n: 1, status: "failed", costUsd: 0, tokens: null, computeSecs: 1, startedAt: "", finishedAt: "" }],
  } as unknown as Parameters<typeof recordAttempt>[0];
  billingOn(() => recordAttempt(s, 2, "completed", new Date().toISOString(), 0, false, undefined, false));
  assert.equal(s.tries!.at(-1)!.rxBytes, 20);
});

test("a carried step that ran again in this run is metered under its new execution", () => {
  const run = {
    steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0.1, attempts: 1, carriedFrom: "run-old", executionId: "x-2",
      tries: [{ n: 1, status: "completed", costUsd: 0.1, tokens: null, computeSecs: 4, startedAt: "", finishedAt: "", execution: "x-2", rxBytes: 7, txBytes: 0 }] }],
  } as unknown as RunRecord;
  const m = executionMeter(run, "x-2");
  assert.equal(m.steps, 1);
  assert.equal(m.computeSecs, 4);
  assert.equal(m.netInBytes, 7);
  assert.equal(executionMeter(run, undefined).steps, 0, "never also as untagged");
});

// Codex round 3 on B3b-1: each test below fails on fde5124.

test("without billing hooks no execution is made: no id, no tags, nothing admitted or closed on the record", async () => {
  let n = 0;
  await withHooks(async () => (++n === 1 ? bad() : ok()), () => null, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    const s = done!.steps[0];
    assert.equal(s.executionId, undefined);
    assert.equal(s.executionAdmitted, undefined);
    assert.equal(s.executionClosed, undefined);
    assert.ok(s.tries!.every((t) => t.execution === undefined));
  }, false);
});

test("a re-attach never pops an untagged row of an earlier loop cycle", () => {
  const s = {
    agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0.2, attempts: 1, executionId: "x-2",
    tries: [{ n: 1, status: "completed", costUsd: 0.1, tokens: null, computeSecs: 1, startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "" }],
  } as unknown as Parameters<typeof recordAttempt>[0];
  billingOn(() => recordAttempt(s, 1, "completed", "2026-12-02T00:00:00.000Z", 0, true));
  assert.equal(s.tries!.length, 2, "cycle 1's row kept");
  assert.equal(s.tries![1].execution, "x-2");
});

// Codex round 4 on B3b-1: each test below fails on f148a23.

test("a family change the host maps to one id is still a model change: admitted again", async () => {
  const before = { h: process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, o: process.env.ANTHROPIC_DEFAULT_OPUS_MODEL };
  process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "same-model";
  process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = "same-model";
  try {
    await withHooks(async () => bad(), () => null, async (calls) => {
      const run = startFlowRun("acme", "desk", [step({ retry: 1, models: ["haiku", "opus"] })], "f");
      await waitForRun("acme", "desk", run.id, 20_000);
      const change = calls.admit.find((c) => c.modelChange);
      assert.ok(change, "the max attempt was admitted");
      assert.equal(change!.model, "opus");
    });
  } finally {
    for (const [k, v] of [["ANTHROPIC_DEFAULT_HAIKU_MODEL", before.h], ["ANTHROPIC_DEFAULT_OPUS_MODEL", before.o]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("admission reads the agent's model as it is when the step starts, not when the run began", async () => {
  let n = 0;
  const fake: Fake = async () => {
    if (++n === 1) {
      const file = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/agents/pricey/agent.md");
      fs.writeFileSync(file, "---\nname: pricey\ndescription: works\nmodel: haiku\n---\n\nWork.\n");
    }
    return ok();
  };
  await withHooks(fake, () => null, async (calls) => {
    const run = startFlowRun("acme", "desk", [step(), step({ agent: "pricey", group: 2 })], "f");
    await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(calls.admit.find((c) => c.step === 1)?.model, "haiku");
  });
});

// Codex r4/r5: two different agents, so no prompt-cache gate holds the second before admission.
test("a step whose admission was out when a sibling's check ended the run does not start", async () => {
  let ran = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fake: Fake = async () => {
    ran += 1;
    return { ...bad(), failRun: "the check said stop" };
  };
  const root = { calls: 0 };
  await withHooks(fake, () => null, async () => {
    const before = platform.stepAdmit;
    const after = platform.stepAttempted;
    registerPlatform({
      stepAdmit: async (a) => {
        root.calls += 1;
        if (a.step === 1 && !a.resume) await gate;
        return null;
      },
      stepAttempted: async () => release(),
    });
    try {
      const run = startFlowRun("acme", "desk", [step(), step({ agent: "fixer" })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(ran, 1, "only the first step ran");
      assert.equal(done!.steps[1].status, "skipped");
    } finally {
      registerPlatform({ stepAdmit: before, stepAttempted: after });
    }
  });
});

test("without an execution a try row carries no billing fields: no size, no bytes", () => {
  const s = {
    agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0, attempts: 1,
    reserved: { cpus: 2, memGiB: 4 }, traffic: { rxBytes: 10, txBytes: 1 },
  } as unknown as Parameters<typeof recordAttempt>[0];
  recordAttempt(s, 1, "completed", new Date().toISOString(), 0);
  const row = s.tries![0];
  assert.equal(row.reserved, undefined);
  assert.equal(row.rxBytes, undefined);
  assert.equal(row.txBytes, undefined);
});

// Codex round 5 on B3b-1: each test below fails on 751033d.

test("a retry whose agent's model changed since the last try is admitted again, with no model list", async () => {
  let n = 0;
  const fake: Fake = async () => {
    if (++n === 1) {
      const file = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/agents/worker/agent.md");
      fs.writeFileSync(file, "---\nname: worker\ndescription: works\nmodel: opus\n---\n\nWork.\n");
      return bad();
    }
    return ok();
  };
  await withHooks(fake, (_s, _a, model) => (model === "opus" ? "bought credit only" : null), async (calls) => {
    const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.ok(calls.admit.some((c) => c.modelChange && c.model === "opus"));
    assert.equal(n, 1, "the opus try never ran");
    assert.equal(done?.status, "failed");
  });
});

test("a launch-refused retry without a model list keeps the last model that ran", async () => {
  const model = "haiku";
  let launches = 0;
  await withHooks(async () => {
    launches++;
    const file = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/agents/worker/agent.md");
    fs.writeFileSync(file, "---\nname: worker\nmodel: opus\n---\nWork.\n");
    return bad();
  }, () => null, async () => {
    const file = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/agents/worker/agent.md");
    fs.writeFileSync(file, `---\nname: worker\nmodel: ${model}\n---\nWork.\n`);
    const stepAdmit = platform.stepAdmit;
    registerPlatform({ stepAdmit: async (ask) => ask.supply && ask.model === "opus" ? "no credit at launch" : null });
    try {
      const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.billingRefused, "no credit at launch");
      assert.equal(launches, 1);
      assert.equal(done.steps[0].models, undefined);
      assert.deepEqual([done.steps[0].model, done.steps[0].modelSource], [model, "agent"]);
      assert.deepEqual(done.steps[0].tries?.map(attempt => attempt.model), [model, undefined]);
    } finally {
      registerPlatform({ stepAdmit });
    }
  });
});

test("a record redriven with no hooks registered gains no billing fields, whatever id it kept", () => {
  const s = {
    agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0, attempts: 1, executionId: "x-old",
    reserved: { cpus: 2, memGiB: 4 }, traffic: { rxBytes: 10, txBytes: 1 },
  } as unknown as Parameters<typeof recordAttempt>[0];
  recordAttempt(s, 1, "completed", new Date().toISOString(), 0);
  const row = s.tries![0];
  assert.equal(row.execution, undefined);
  assert.equal(row.reserved, undefined);
  assert.equal(row.rxBytes, undefined);
});

test("the untagged meter keeps a legacy step's busy CPU seconds, as runListMeter does", () => {
  const run = { steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0, computeSecs: 10, actual: { busyCpuSecs: 7 } }] } as unknown as RunRecord;
  assert.equal(executionMeter(run, undefined).compute.busyCpuSecs, runListMeter(run).compute.busyCpuSecs);
  assert.equal(runListMeter(run).compute.busyCpuSecs, 7);
});

// Codex round 6 on B3b-1: each test below fails on d64218a.

// Regression only: passes on d64218a too (the attempt loop re-asks after an edit).
test("the step runs the agent model its admission funded, even when the file changed while it was asked", async () => {
  const models: string[] = [];
  const fake: Fake = async (a) => {
    models.push(a.input.model);
    return ok();
  };
  await withHooks(fake, () => null, async () => {
    const before = platform.stepAdmit;
    registerPlatform({
      stepAdmit: async (a) => {
        if (!a.resume) fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/agents/worker/agent.md"), "---\nname: worker\ndescription: works\nmodel: opus\n---\n\nWork.\n");
        // Sonnet is funded; Opus is refused.
        return a.model === "opus" ? "opus is bought credit only" : null;
      },
    });
    try {
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.ok(!models.includes("opus"), `no unfunded opus ran (ran: ${models.join(", ")})`);
      assert.ok(models.length === 0 || models.every((m) => m === "sonnet"));
      if (!models.length) assert.match(done!.billingRefused ?? "", /bought credit only/);
    } finally {
      registerPlatform({ stepAdmit: before });
    }
  });
});

test("a changed-model retry whose admission was out when a sibling's check ended the run does not run", async () => {
  const ran: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let fixerGo!: () => void;
  const fixerMay = new Promise<void>((r) => (fixerGo = r));
  const fake: Fake = async (a) => {
    ran.push(`${a.input.model}`);
    // fixer (sonnet) waits until worker's max retry is being asked for, then ends the run.
    if (a.input.model === "sonnet") {
      await fixerMay;
      return { ...bad(), failRun: "the check said stop" };
    }
    return bad();
  };
  await withHooks(fake, () => null, async () => {
    const before = { admit: platform.stepAdmit, attempted: platform.stepAttempted };
    registerPlatform({
      stepAdmit: async (a) => {
        if (a.modelChange) {
          fixerGo();
          await gate;
        }
        return null;
      },
      stepAttempted: async (a) => {
        if (a.step === 1) release();
      },
    });
    try {
      // worker fails on fast and retries on max; fixer, started after, ends the run while max is asked for.
      const run = startFlowRun("acme", "desk", [step({ retry: 1, models: ["haiku", "opus"] }), step({ agent: "fixer", group: 1 })], "f");
      await waitForRun("acme", "desk", run.id, 20_000);
      assert.ok(!ran.includes("opus"), `the max retry never ran (ran: ${ran.join(", ")})`);
    } finally {
      registerPlatform({ stepAdmit: before.admit, stepAttempted: before.attempted });
    }
  });
});

test("two parallel refusals: the run's reason is said with the step it belongs to", async () => {
  await withHooks(async () => ok(), (stepIndex) => (stepIndex === 0 ? "worker denied" : "fixer denied"), async () => {
    const run = startFlowRun("acme", "desk", [step(), step({ agent: "fixer" })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const f = runFailure(done!)!;
    assert.equal(f.reason, `not started — ${f.agent} denied`);
  });
});

test("a carried step's source rows are not this run's executions", () => {
  const run = {
    id: "run-new",
    steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0.42, attempts: 1, carriedFrom: "run-old", executionId: "x-old", executionRun: "run-old",
      tries: [{ n: 1, status: "completed", costUsd: 0.42, tokens: null, computeSecs: 3, startedAt: "", finishedAt: "", execution: "x-old" }] }],
  } as unknown as RunRecord;
  assert.deepEqual(runExecutions(run), []);
  assert.equal(executionMeter(run, "x-old").steps, 0);
});

test("a model-change admission records and runs the model it asked for, not one the file changed to meanwhile", async () => {
  const models: string[] = [];
  const file = () => path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/agents/worker/agent.md");
  const write = (m: string) => fs.writeFileSync(file(), `---\nname: worker\ndescription: works\nmodel: ${m}\n---\n\nWork.\n`);
  const fake: Fake = async (a) => {
    models.push(a.input.model);
    if (models.length === 1) {
      write("haiku");
      return bad();
    }
    return ok();
  };
  await withHooks(fake, () => null, async () => {
    const before = platform.stepAdmit;
    registerPlatform({
      stepAdmit: async (a) => {
        if (a.modelChange) write("opus");
        return a.model === "opus" ? "opus is bought credit only" : null;
      },
    });
    try {
      const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
      await waitForRun("acme", "desk", run.id, 20_000);
      assert.deepEqual(models, ["sonnet", "haiku"], "the retry ran the haiku it was funded for");
    } finally {
      registerPlatform({ stepAdmit: before });
    }
  });
});

// Codex round 7 on B3b-1: fails on 8e890ab.
test("a carried step that ran twice in this run keeps both executions' rows, never its source's", () => {
  const row = (execution: string, cost: number) => ({ n: 1, status: "completed", costUsd: cost, tokens: null, computeSecs: 1, startedAt: "", finishedAt: "", execution });
  const run = {
    id: "run-new",
    steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0.5, attempts: 1, carriedFrom: "run-old",
      executionId: "x2", executionRun: "run-new", executionsHere: ["x1", "x2"],
      tries: [row("x-old", 0.3), row("x1", 0.42), row("x2", 0.08)] }],
  } as unknown as RunRecord;
  assert.deepEqual(runExecutions(run), ["x1", "x2"]);
  assert.equal(executionMeter(run, "x1").steps, 1);
  assert.equal(executionMeter(run, "x-old").steps, 0);
});

// Codex round 8 on B3b-1: fails on 9724207.
test("a fallback on another supply is funded like a model change; refused, it never runs", async () => {
  const env = { b: process.env.FOLDRUN_FALLBACK_BASE_URL, t: process.env.FOLDRUN_FALLBACK_TOKEN, m: process.env.FOLDRUN_FALLBACK_SONNET_MODEL };
  process.env.FOLDRUN_FALLBACK_BASE_URL = "http://fallback.invalid";
  process.env.FOLDRUN_FALLBACK_TOKEN = "t";
  process.env.FOLDRUN_FALLBACK_SONNET_MODEL = "bought-only-model";
  const seen: string[] = [];
  const fake: Fake = async (a) => {
    seen.push(a.env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? "primary");
    a.emit("error", "API Error: 402 credit balance is too low");
    return bad();
  };
  try {
    await withHooks(fake, (_s, _n, model) => null, async (calls) => {
      const before = platform.stepAdmit;
      registerPlatform({
        stepAdmit: async (a) => {
          calls.admit.push({ step: a.step, id: a.executionId, resume: a.resume, model: a.model, wireModel: a.wireModel, modelChange: a.modelChange, agent: a.agent });
          return a.wireModel === "bought-only-model" ? "bought credit only" : null;
        },
      });
      try {
        const run = startFlowRun("acme", "desk", [step()], "f");
        const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
        assert.ok(calls.admit.some((c) => c.modelChange && c.wireModel === "bought-only-model"), "the fallback was asked for");
        assert.ok(!seen.includes("bought-only-model"), `the refused fallback never ran (ran: ${seen.join(", ")})`);
        assert.match(done!.billingRefused ?? "", /bought credit only/);
      } finally {
        registerPlatform({ stepAdmit: before });
      }
    });
  } finally {
    for (const [k, v] of [["FOLDRUN_FALLBACK_BASE_URL", env.b], ["FOLDRUN_FALLBACK_TOKEN", env.t], ["FOLDRUN_FALLBACK_SONNET_MODEL", env.m]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// Codex round 11 on B3b-1: fails on a75e4be.
test("a fresh go whose worker maps the tier to another model is asked for first; refused, it never starts", async () => {
  const prev = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "covered-model";
  const sent: string[] = [];
  const fake: Fake = async (a) => {
    sent.push(a.env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? "?");
    // The worker's map changes under the step (a replacement worker's config).
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "bought-only-model";
    a.emit("error", "API Error: 529 Overloaded");
    return bad();
  };
  try {
    await withHooks(fake, () => null, async () => {
      const before = platform.stepAdmit;
      registerPlatform({ stepAdmit: async (a) => (a.wireModel === "bought-only-model" ? "no bought credit" : null) });
      try {
        const run = startFlowRun("acme", "desk", [step()], "f");
        const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
        assert.ok(!sent.includes("bought-only-model"), `never sent unfunded (sent: ${sent.join(", ")})`);
        assert.match(done!.billingRefused ?? "", /no bought credit/);
      } finally {
        registerPlatform({ stepAdmit: before });
      }
    });
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = prev;
  }
});

// Codex round 17 on B3b-1: fails on 2c6821e.
test("an execution's first go says whose key it rides; refused, the go never starts", async () => {
  let ran = 0;
  await withHooks(async () => {
    ran += 1;
    return ok();
  }, () => null, async () => {
    const before = platform.stepAdmit;
    const asked: { firstGo?: boolean; supply?: string }[] = [];
    registerPlatform({
      stepAdmit: async (a) => {
        asked.push({ firstGo: a.firstGo, supply: a.supply });
        return a.firstGo && a.supply === "operator" ? "the operator's key is not funded for this account" : null;
      },
    });
    try {
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.ok(asked.some((x) => x.firstGo && x.supply === "operator"), "the first go said its supply");
      assert.equal(ran, 0, "refused before it ran");
      assert.match(done!.billingRefused ?? "", /not funded/);
    } finally {
      registerPlatform({ stepAdmit: before });
    }
  });
});

// Codex round 18 on B3b-1: fails on 53d4a26.
test("a retry approved for another model without a payer still says whose key it rides before it runs", async () => {
  const sent: string[] = [];
  await withHooks(async (a) => {
    sent.push(a.input.model);
    return bad();
  }, () => null, async () => {
    const before = platform.stepAdmit;
    registerPlatform({
      // max is fine in principle, but not on the operator's key.
      stepAdmit: async (a) => (a.firstGo && a.model === "opus" && a.supply === "operator" ? "max is not funded on the operator's key" : null),
    });
    try {
      const run = startFlowRun("acme", "desk", [step({ retry: 1, models: ["haiku", "opus"] })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.deepEqual(sent, ["haiku"], "the max retry never ran");
      assert.match(done!.billingRefused ?? "", /operator's key/);
    } finally {
      registerPlatform({ stepAdmit: before });
    }
  });
});

// FOL-713 B3b-2 (Codex r6): a billed try row says the model id its go was funded for, as sent.
test("a billed try row carries the wire id its go was funded for, not only the tier word", async () => {
  const prev = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "sent-as-this";
  try {
    await withHooks(async () => ok(), () => null, async () => {
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done!.steps[0].tries?.[0]?.wire, "sent-as-this");
    });
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = prev;
  }
});

// FOL-713 B3b-2 (Codex r8): what may pay a go can change between attempts (a plan changed in a backoff).
test("every attempt's first go is asked, even on the same model and key", async () => {
  let n = 0;
  await withHooks(async () => (++n === 1 ? bad() : ok()), () => null, async () => {
    const before = platform.stepAdmit;
    let asked = 0;
    registerPlatform({
      stepAdmit: async (a) => {
        if (a.firstGo) asked += 1;
        return null;
      },
    });
    try {
      const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
      await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(asked, 2, "one per attempt");
    } finally {
      registerPlatform({ stepAdmit: before });
    }
  });
});

// FOL-713 B3b-2 (Codex r9): a retry inside one attempt (a busy provider) is a fresh go: asked too.
test("a busy provider's retry inside one attempt is asked before it starts", async () => {
  let n = 0;
  const fake: Fake = async (a) => {
    if (++n === 1) {
      a.emit("error", "API Error: 529 Overloaded");
      return bad(0);
    }
    return ok();
  };
  await withHooks(fake, () => null, async () => {
    const before = platform.stepAdmit;
    let asked = 0;
    registerPlatform({
      stepAdmit: async (a) => {
        if (a.firstGo || a.modelChange) asked += 1;
        return null;
      },
    });
    try {
      const run = startFlowRun("acme", "desk", [step()], "f");
      await waitForRun("acme", "desk", run.id, 30_000);
      assert.equal(n, 2, "two goes in one attempt");
      assert.equal(asked, 2, "each asked");
    } finally {
      registerPlatform({ stepAdmit: before });
    }
  });
});

// FOL-713 B3b-2 (Codex r13): a lost slim go's row keeps whose key and which model it rode.
test("a lost slim go's row keeps its own supply and wire, not the full go's after it", () => {
  const s = {
    agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0.05, attempts: 1,
    executionId: "x-1", supply: "operator", executionModel: "sonnet|op-model",
    podLostTry: { status: "lost", costUsd: 0.25, tokens: null, computeSecs: 1, finishedAt: "", supply: "own", wire: "own-model" },
  } as unknown as Parameters<typeof recordAttempt>[0];
  billingOn(() => recordAttempt(s, 1, "completed", new Date().toISOString(), 0));
  const [lost, full] = s.tries!;
  assert.deepEqual([lost.supply, lost.wire], ["own", "own-model"]);
  assert.deepEqual([full.supply, full.wire], ["operator", "op-model"]);
});

// FOL-713 B3b-2 (Codex r14): a lost slim go not yet written as a row is metered with its execution.
test("an execution's meter counts a lost slim go still waiting for the full go's row", () => {
  const run = {
    steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "running", events: [], result: null, costUsd: 0, attempts: 1, executionId: "x-1",
      tries: [], podLostTry: { status: "lost", costUsd: 1, tokens: null, computeSecs: 2, finishedAt: "", supply: "operator" } }],
  } as unknown as RunRecord;
  const m = executionMeter(run, "x-1");
  assert.equal(m.tokenCostUsd, 1);
  assert.equal(m.computeSecs, 2);
});

// FOL-713 B3b-2 (Codex r15): a lost slim go carries its size and bytes; the full go's row counts only the rest.
test("a lost slim go's bytes and size are its own; the full go's row counts what came after", () => {
  const s = {
    agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0, attempts: 1,
    executionId: "x-1", supply: "operator", reserved: { cpus: 4, memGiB: 8 }, traffic: { rxBytes: 150, txBytes: 0 }, trafficMark: { rxBytes: 0, txBytes: 0 },
    podLostTry: { status: "lost", costUsd: 0, tokens: null, computeSecs: 10, finishedAt: "", supply: "operator", reserved: { cpus: 2, memGiB: 2 }, rxBytes: 100, txBytes: 0 },
  } as unknown as Parameters<typeof recordAttempt>[0];
  billingOn(() => recordAttempt(s, 1, "completed", new Date().toISOString(), 0));
  const [lost, full] = s.tries!;
  assert.deepEqual([lost.rxBytes, lost.reserved?.cpus], [100, 2]);
  assert.equal(full.rxBytes, 50);
});

// ---------------------------------------------------------------- B3b-4
// Amendments 17–17d: every go that ran is its own billed row, written at its
// start (key, wire, size), so a retry, a fallback or a re-attach after a
// config change is billed by its own supply and wire — never lost, never
// repriced.

/** A gateway catalogue on disk for `base`, fresh: two models at prices far apart. */
function catalogAt(base: string, models: Record<string, number>, efforts: Record<string, string[]> = {}): void {
  const u = new URL(base);
  const own = u.port || (u.pathname && u.pathname !== "/") ? `-${crypto.createHash("sha256").update(base.replace(/\/+$/, "")).digest("hex").slice(0, 12)}` : "";
  const file = path.join(process.env.FOLDRUN_DATA!, "catalog", `${u.hostname}${own}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = Object.entries(models).map(([id, per]) => ({ id, name: id, contextLength: null, promptPrice: per, completionPrice: per, tools: true, reasoning: null, efforts: efforts[id] ?? null }));
  fs.writeFileSync(file, JSON.stringify({ baseUrl: base, fetchedAt: new Date().toISOString(), models: rows }));
}

function withEnv(vars: Record<string, string | undefined>): () => void {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

const usage = (n: number) => ({ inputTokens: n, outputTokens: n, cacheReadTokens: 0, cacheWriteTokens: 0 });

// 17b: fails before B3b-4 (one row holding only the second go's cost).
test("a busy provider's retry inside one attempt: each go is its own row, billed by what it spent", async () => {
  let n = 0;
  const fake: Fake = async (a) => {
    if (++n === 1) {
      a.emit("error", "API Error: 529 Overloaded");
      return bad(0.01);
    }
    return ok(0.02);
  };
  await withHooks(fake, () => null, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
    const s = done!.steps[0];
    assert.equal(n, 2);
    assert.equal(s.tries?.length, 2, "two goes, two rows");
    assert.deepEqual(s.tries!.map((t) => t.costUsd), [0.01, 0.02]);
    assert.deepEqual(s.tries!.map((t) => t.computeSecs), [1, 2], "each go's own seconds, never the sum on one");
    assert.deepEqual(s.tries!.map((t) => t.status), ["failed", "completed"]);
    assert.ok(s.tries![0].go && s.tries![1].go && s.tries![0].go !== s.tries![1].go, "each row names its go");
    assert.ok(Math.abs((s.costUsd ?? 0) - 0.03) < 1e-9, "the step's cost is both goes'");
    assert.equal(s.computeSecs, 3);
    assert.ok(Math.abs(executionMeter(done!, s.executionId!).tokenCostUsd - 0.03) < 1e-9, "the execution is billed both goes");
    assert.equal(s.goes, undefined, "nothing left waiting");
  });
});

// 17, 17d: fails before B3b-4 (the primary's go dropped; the fallback priced at the primary's wire).
test("a primary go and its fallback each record their own wire, price and fitted effort", async () => {
  const restore = withEnv({
    ANTHROPIC_BASE_URL: "http://cat.invalid",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "prim-model",
    FOLDRUN_FALLBACK_BASE_URL: "http://fallback.invalid",
    FOLDRUN_FALLBACK_TOKEN: "t",
    FOLDRUN_FALLBACK_SONNET_MODEL: "fb-model",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "prim-child",
    FOLDRUN_FALLBACK_HAIKU_MODEL: "fb-child",
  });
  try {
    const sentEfforts: unknown[] = [];
    const childEfforts: unknown[] = [];
    const consultEfforts: unknown[] = [];
    const fake: Fake = async (a) => {
      sentEfforts.push(a.input.effort);
      childEfforts.push(a.input.subagents?.[0]?.effort);
      consultEfforts.push(a.input.consults[0]?.effort);
      if (a.env.ANTHROPIC_DEFAULT_SONNET_MODEL === "fb-model") return { ...ok(0), usage: usage(1000) };
      a.emit("error", "API Error: 402 credit balance is too low");
      return { ...bad(0), usage: usage(100) };
    };
    await withHooks(fake, () => null, async () => {
      // The primary's list names fb-model too, at another price: the fallback's own gateway decides (Codex r1).
      const ws = workspaceDir("acme", "desk");
      fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nsubagents: [pricey]\nagents: [pricey]\ntools: [read]\n---\nWork.\n");
      fs.writeFileSync(path.join(ws, "agents/pricey/agent.md"), "---\ndescription: Reads sources\nmodel: haiku\neffort: max\ntools: [read]\n---\nRead.\n");
      catalogAt("http://cat.invalid", { "prim-model": 0.000001, "fb-model": 0.5, "prim-child": 0 }, { "prim-model": ["low"], "prim-child": ["max"] });
      catalogAt("http://fallback.invalid", { "fb-model": 0.001, "fb-child": 0 }, { "fb-model": ["high"], "fb-child": ["high"] });
      const run = startFlowRun("acme", "desk", [step({ effort: "max" })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
      const s = done!.steps[0];
      assert.equal(done!.status, "completed");
      assert.equal(s.tries?.length, 2, "the primary's go is a row of its own");
      const [prim, fb] = s.tries!;
      assert.deepEqual(sentEfforts, ["low", "high"]);
      assert.deepEqual(childEfforts, ["max", "high"]);
      assert.deepEqual(consultEfforts, ["max", "high"]);
      assert.deepEqual(s.tries!.map((t) => [t.effort, t.requestedEffort]), [["low", "max"], ["high", "max"]]);
      assert.equal(prim.wire, "prim-model");
      assert.equal(fb.wire, "fb-model");
      assert.equal(prim.supply, "operator");
      assert.equal(fb.supply, "operator", "the platform's fallback: the operator's key");
      assert.ok(Math.abs((prim.costUsd ?? 0) - 200 * 0.000001) < 1e-12, `primary at its own price (${prim.costUsd})`);
      assert.ok(Math.abs((fb.costUsd ?? 0) - 2000 * 0.001) < 1e-9, `fallback at the fallback's price, not the primary's (${fb.costUsd})`);
      assert.ok(Math.abs(executionMeter(done!, s.executionId!).tokenCostUsd - (prim.costUsd! + fb.costUsd!)) < 1e-12);
    });
  } finally {
    restore();
  }
});

test("live sandbox admission uses the funded model and wire ID after an agent edit", async () => {
  const attached: string[] = [];
  await withHooks(async ({ resume, input }) => {
    assert.equal(input.model, "haiku");
    if (resume) attached.push(resume.ref);
    return ok();
  }, () => null, async (calls) => {
    const before = platform.sandboxResumable;
    registerPlatform({ sandboxResumable: (kind) => kind === "fake" });
    try {
      const run = createFlowRun("acme", "desk", [step({ agent: "pricey", flowModel: "haiku" })], "f", "running");
      const id = "x-00000000000000aa";
      Object.assign(run.steps[0], {
        status: "running",
        attempts: 1,
        sandbox: { kind: "fake", ref: "pod-haiku", consumed: 1, since: new Date().toISOString() },
        model: "haiku",
        modelSource: "flow",
        executionId: id,
        executionRun: run.id,
        executionAdmitted: id,
        executionAgentModel: "haiku",
        executionModelSource: "flow",
        executionModel: "haiku|launch-haiku",
      });
      writeRun("acme", "desk", run);

      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      assert.equal(readRun("acme", "desk", run.id)?.status, "completed");
      assert.deepEqual(attached, ["pod-haiku"]);
      assert.deepEqual(calls.admit, [{ step: 0, id, resume: true, model: "haiku", wireModel: "launch-haiku", modelChange: undefined, agent: "pricey" }]);
    } finally {
      registerPlatform({ sandboxResumable: before });
    }
  });
});

test("a recovered terminal attempt records its model only with evidence that a go ran", async () => {
  await withHooks(async () => assert.fail("a terminal attempt must not run again"), () => null, async () => {
    for (const launch of ["refused", "waiting", "launched"]) {
      const run = createFlowRun("acme", "desk", [step({ agent: "pricey" })], "f", "running");
      const s = run.steps[0];
      const at = new Date().toISOString();
      const execution = "x-00000000000000ab";
      Object.assign(s, {
        status: "failed", attempts: 1, tryStartedAt: at, tryEventsFrom: 0, finishedAt: at,
        executionId: execution, executionRun: run.id, executionAdmitted: execution, executionModel: "opus|opus",
        attemptPending: 1, model: "opus", modelSource: "agent", requestedEffort: "high", effortSource: "agent",
      });
      if (launch !== "refused") s.goes = [{
        go: "att_00000000000000000a", open: true, status: "failed", execution,
        startedAt: at, finishedAt: at, costUsd: null, tokens: null, computeSecs: null,
        ...(launch === "launched" ? { rentFrom: at } : {}),
      }];
      writeRun("acme", "desk", run);

      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const done = readRun("acme", "desk", run.id)!;
      const recovered = done.steps[0];
      const model = launch === "launched" ? "opus" : undefined;
      assert.equal(recovered.attemptPending, undefined);
      assert.equal(recovered.model, model, launch);
      assert.deepEqual(recovered.tries?.map((row) => row.model), [model], launch);
      assert.equal(matchesRunFilter(done, { model: "opus" }), launch === "launched", launch);
    }
  });
});

// 17c: fails before B3b-4 (a re-attached go priced at the new map and sized at the new settings).
test("a re-attached go keeps its launch price, size and effective effort", async () => {
  const restore = withEnv({ ANTHROPIC_BASE_URL: "http://cat.invalid", ANTHROPIC_DEFAULT_SONNET_MODEL: "new-model", FOLDRUN_RUNNER_CPUS: "4", FOLDRUN_RUNNER_MEMORY: "8Gi" });
  try {
    let resumed = false;
    const fake: Fake = async (a) => {
      resumed = !!a.resume;
      return { ...ok(0), usage: usage(1000), timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 10_000 } };
    };
    await withHooks(fake, () => null, async () => {
      const prevRes = platform.sandboxResumable;
      registerPlatform({ sandboxResumable: (k) => k === "fake" });
      try {
        // The list changed since the go started: its row's rates stand (Codex on B3b-4a, r3).
        catalogAt("http://cat.invalid", { "old-model": 0.5, "new-model": 0.000001 });
        const run = createFlowRun("acme", "desk", [step()], "f", "running");
        const at = new Date().toISOString();
        Object.assign(run.steps[0], {
          status: "running",
          attempts: 1,
          attemptId: "att_00000000000000000a",
          sandbox: { kind: "fake", ref: "pod-old", consumed: 1, since: at },
          executionId: "x-00000000000000aa",
          executionRun: run.id,
          executionAdmitted: "x-00000000000000aa",
          executionModel: "sonnet|old-model",
          effort: "low",
          requestedEffort: "max",
          effortSource: "agent",
          executionSupply: "operator",
          supply: "operator",
          attemptPending: 1,
          tryStartedAt: at,
          tryEventsFrom: 0,
          trafficMark: { rxBytes: 0, txBytes: 0 },
          goes: [{ go: "att_00000000000000000a", open: true, status: "failed", costUsd: null, tokens: null, computeSecs: null, startedAt: at, finishedAt: at, rentFrom: at, execution: "x-00000000000000aa", supply: "operator", wire: "old-model", priceWire: "old-model", priceAt: "primary", rate: { promptPrice: 0.001, completionPrice: 0.001 }, reserved: { cpus: 1, memGiB: 2, diskGiB: 10 } }],
        });
        writeRun("acme", "desk", run);
        await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
        const done = readRun("acme", "desk", run.id)!;
        const s = done.steps[0];
        assert.ok(resumed, "re-attached");
        assert.equal(s.tries?.length, 1, "one go, one row");
        const [row] = s.tries!;
        assert.equal(row.go, "att_00000000000000000a");
        assert.equal(row.wire, "old-model");
        assert.deepEqual([row.effort, row.requestedEffort, row.effortSource], ["low", "max", "agent"]);
        assert.deepEqual(row.reserved, { cpus: 1, memGiB: 2, diskGiB: 10 }, "the size it held, not today's settings");
        assert.ok(Math.abs((row.costUsd ?? 0) - 2000 * 0.001) < 1e-9, `priced at the wire it started on (${row.costUsd})`);
        assert.equal(executionMeter(done, s.executionId!).compute.coreSecs, 10, "10 s × 1 core");
        // The run's own meter (a wallet run's settlement, the list price) too (Codex on B3b-4a, r1).
        assert.equal(runListMeter(done).compute.coreSecs, 10, "never at today's size");
      } finally {
        registerPlatform({ sandboxResumable: prevRes });
      }
    });
  } finally {
    restore();
  }
});

// 17: a go's row is written when it starts — the meters see it before it returns.
test("a go is on the record, with its key, wire and size, before its sandbox returns", async () => {
  let seen: ReturnType<typeof executionTries> = [];
  const fake: Fake = async (a) => {
    const rec = readRun("acme", "desk", a.runId!)!;
    seen = executionTries(rec.steps[0]);
    return ok();
  };
  await withHooks(fake, () => null, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(seen.length, 1, "the running go counts");
    assert.equal(seen[0].execution, done!.steps[0].executionId);
    assert.equal(seen[0].supply, "operator");
    assert.ok(seen[0].reserved && seen[0].reserved.cpus > 0, "with the size it holds");
    assert.equal(seen[0].costUsd, null, "its figures come when it returns");
    assert.equal(done!.steps[0].tries?.[0]?.go, seen[0].go);
  });
});

// 16: no hooks, nothing new on the record.
test("without billing hooks a retried go leaves no go rows: the record is as before", async () => {
  let n = 0;
  const fake: Fake = async (a) => {
    if (++n === 1) {
      a.emit("error", "API Error: 529 Overloaded");
      return bad(0.01);
    }
    return ok(0.02);
  };
  await withHooks(fake, () => null, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
    const s = done!.steps[0];
    assert.equal(s.tries?.length, 1, "one row, as before");
    assert.equal(s.tries![0].go, undefined);
    assert.equal(s.goes, undefined);
    assert.equal(s.costUsd, 0.02, "today's figure: the last go's");
  }, false);
});

// 17 with the slim re-run: the lost slim go is a row of its own, marked lost, written when it started.
test("a billed slim go the browser pod was lost under is its own row, then the full go's", async () => {
  let n = 0;
  const fake: Fake = async () => {
    if (++n === 1) return { ...bad(0.05), image: { variant: "slim" }, browserPod: { reconnects: 3, reconnected: 0, lost: { cause: "lost", detail: "ECONNREFUSED" }, writes: [] } } as ContainerStepOutcome;
    return { ...ok(0.07), image: { variant: "full" } } as ContainerStepOutcome;
  };
  await withHooks(fake, () => null, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const s = done!.steps[0];
    assert.equal(n, 2);
    assert.deepEqual(s.tries!.map((t) => t.status), ["lost", "completed"]);
    assert.deepEqual(s.tries!.map((t) => t.costUsd), [0.05, 0.07]);
    assert.deepEqual(s.tries!.map((t) => t.image), ["slim", "full"]);
    assert.match(s.tries![0].error ?? "", /full image/);
    assert.equal(s.podLostTry, undefined);
    assert.ok(Math.abs(executionMeter(done!, s.executionId!).tokenCostUsd - 0.12) < 1e-9);
  });
});

// Codex on B3b-4a r1 (P1-1): a go that returned before its worker died is a receipt.
test("a re-attach to a go that had already returned keeps its row: a poorer read of the same go never writes over it", async () => {
  const fake: Fake = async () => ({ status: "failed", result: null, costUsd: null, reason: "pod gone" });
  await withHooks(fake, () => null, async () => {
    const prevRes = platform.sandboxResumable;
    registerPlatform({ sandboxResumable: (k) => k === "fake" });
    try {
      const run = createFlowRun("acme", "desk", [step()], "f", "running");
      const at = new Date().toISOString();
      Object.assign(run.steps[0], {
        status: "running", attempts: 1, attemptId: "att_00000000000000000b",
        sandbox: { kind: "fake", ref: "pod-b", consumed: 9, since: at },
        executionId: "x-00000000000000bb", executionRun: run.id, executionAdmitted: "x-00000000000000bb", executionModel: "sonnet|sonnet", executionSupply: "operator", supply: "operator",
        attemptPending: 1, tryStartedAt: at, tryEventsFrom: 0, trafficMark: { rxBytes: 0, txBytes: 0 },
        goes: [{ go: "att_00000000000000000b", status: "completed", costUsd: 2, tokens: null, computeSecs: 65, startedAt: at, finishedAt: at, rentFrom: at, execution: "x-00000000000000bb", supply: "operator", wire: "sonnet", priceWire: "sonnet", reserved: { cpus: 1, memGiB: 2 } }],
      });
      writeRun("acme", "desk", run);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const row = readRun("acme", "desk", run.id)!.steps[0].tries![0];
      assert.equal(row.go, "att_00000000000000000b");
      assert.equal(row.costUsd, 2, "its cost stands");
      assert.equal(row.computeSecs, 65, "its seconds stand");
    } finally {
      registerPlatform({ sandboxResumable: prevRes });
    }
  });
});

// Codex on B3b-4a r1 (P2-6): asked for is not started.
test("a go only asked for (no sandbox yet) is no try; once its sandbox began, it is", () => {
  const s = { tries: [], executionId: "x-1", goes: [{ go: "g", open: true, status: "failed", costUsd: null, tokens: null, computeSecs: null, startedAt: "", finishedAt: "", execution: "x-1" }] } as unknown as Parameters<typeof executionTries>[0];
  assert.equal(executionTries(s).length, 0);
  (s as unknown as { goes: { rentFrom?: string }[] }).goes[0].rentFrom = new Date().toISOString();
  assert.equal(executionTries(s).length, 1);
});

// Codex on B3b-4a r1 (P2-8): a delegated job's or rescue's own figures are every go of its attempt.
test("a job recorded without re-totalling still says every go it ran, not its last alone", () => {
  billingOn(() => {
    const s = {
      agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 2, attempts: 1, executionId: "x-1",
      goes: [
        { go: "g1", status: "failed", costUsd: 1, tokens: null, computeSecs: 1, startedAt: "", finishedAt: "", execution: "x-1" },
        { go: "g2", status: "completed", costUsd: 2, tokens: null, computeSecs: 2, startedAt: "", finishedAt: "", execution: "x-1" },
      ],
    } as unknown as Parameters<typeof recordAttempt>[0];
    recordAttempt(s, 1, "completed", new Date().toISOString(), 0, false, "sonnet", false);
    assert.equal(s.tries?.length, 2);
    assert.equal(s.costUsd, 3);
    assert.equal(s.computeSecs, 3);
  });
});

// Codex on B3b-4a r2: no gateway address on a record its members read; a go
// refused before its sandbox began is no row; the cache is the gateway's own.
test("a billed try row carries no gateway or bookkeeping of its go; a go refused before its sandbox began is no row", async () => {
  let n = 0;
  const fake: Fake = async (a) => {
    // The first: refused before any pod (no checkpoint, nothing reported).
    if (++n === 1) {
      a.emit("error", "API Error: 529 Overloaded");
      return { status: "failed", result: null, costUsd: null, reason: "no room" };
    }
    a.checkpoint?.("pod-2", 0);
    return ok(0.02);
  };
  await withHooks(fake, () => null, async () => {
    const prevRes = platform.sandboxResumable;
    registerPlatform({ sandboxResumable: (k) => k === "fake" });
    try {
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
      const s = done!.steps[0];
      assert.equal(n, 2);
      assert.equal(s.tries?.length, 1, "the go that never began is no row");
      for (const k of ["priceWire", "priceAt", "rentFrom", "open"]) assert.ok(!(k in s.tries![0]), `no ${k} on the row`);
    } finally {
      registerPlatform({ sandboxResumable: prevRes });
    }
  });
});

test("a gateway's cached price list is never another's on the same host", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cat-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    catalogAt("http://127.0.0.1:9/primary", { m: 1 });
    catalogAt("http://127.0.0.1:9/fallback", { m: 2 });
    assert.equal((await loadCatalog("http://127.0.0.1:9/primary"))?.models[0].promptPrice, 1, "its own list");
    assert.equal((await loadCatalog("http://127.0.0.1:9/fallback"))?.models[0].promptPrice, 2, "each its own, neither evicted");
    assert.equal(await loadCatalog("http://127.0.0.1:9/other"), null, "none of theirs");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("each row that says its size is billed at it; a row from before the field at the step's", () => {
  const row = (secs: number, reserved?: { cpus: number; memGiB: number }) => ({ n: 1, status: "completed", costUsd: 0, tokens: null, computeSecs: secs, startedAt: "", finishedAt: "", ...(reserved ? { reserved } : {}) });
  const run = { steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 0, computeSecs: 30, attempts: 3, reserved: { cpus: 4, memGiB: 8 },
    tries: [row(10), row(10, { cpus: 1, memGiB: 2 }), row(10, { cpus: 4, memGiB: 8 })] }] } as unknown as RunRecord;
  assert.equal(runListMeter(run).compute.coreSecs, 90);
});

// Codex on B3b-4a r3 (P1-1): a retry refused before its pod is not the go the step stands on.
test("a retry refused before its sandbox began leaves the go that ran as the attempt's row, its spend intact", async () => {
  let n = 0;
  const fake: Fake = async (a) => {
    if (++n === 1) {
      a.checkpoint?.("pod-1", 0);
      a.emit("error", "API Error: 529 Overloaded");
      return bad(2);
    }
    return { status: "failed", result: null, costUsd: null, reason: "no room" };
  };
  await withHooks(fake, () => null, async () => {
    const prevRes = platform.sandboxResumable;
    registerPlatform({ sandboxResumable: (k) => k === "fake" });
    try {
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
      const s = done!.steps[0];
      assert.equal(n, 2);
      assert.deepEqual(s.tries!.map((t) => t.costUsd), [2], "one row, the go that ran, its $2 kept");
      assert.equal(executionMeter(done!, s.executionId!).tokenCostUsd, 2);
    } finally {
      registerPlatform({ sandboxResumable: prevRes });
    }
  });
});

// Codex on B3b-4a r4 (P2-4): a full re-run refused before its sandbox keeps the slim go's receipt as slim.
test("a full re-run refused before its sandbox began leaves the slim go the attempt's, labelled slim", async () => {
  let n = 0;
  const fake: Fake = async (a) => {
    if (++n === 1) {
      a.checkpoint?.("pod-1", 0);
      return { ...bad(2), image: { variant: "slim" }, browserPod: { reconnects: 3, reconnected: 0, lost: { cause: "lost", detail: "ECONNREFUSED" }, writes: [] } } as ContainerStepOutcome;
    }
    return { status: "failed", result: null, costUsd: null, reason: "no room" };
  };
  await withHooks(fake, () => null, async () => {
    const prevRes = platform.sandboxResumable;
    registerPlatform({ sandboxResumable: (k) => k === "fake" });
    try {
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
      const s = done!.steps[0];
      assert.equal(n, 2);
      assert.deepEqual(s.tries!.map((t) => [t.image, t.costUsd]), [["slim", 2]]);
    } finally {
      registerPlatform({ sandboxResumable: prevRes });
    }
  });
});

// Codex on B3b-4a r5 (P1-1): a run ended with an attempt's goes saved but never folded is metered by them.
test("the run's own meter counts an attempt's saved goes its worker never wrote as rows", () => {
  const run = { steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "failed", events: [], result: null, costUsd: 0, computeSecs: 0, attempts: 1, executionId: "x-1", tries: [],
    goes: [{ go: "g1", status: "failed", costUsd: 2, tokens: null, computeSecs: 10, startedAt: "", finishedAt: "", rentFrom: "t", execution: "x-1", supply: "operator", reserved: { cpus: 2, memGiB: 4 } }] }] } as unknown as RunRecord;
  const m = runListMeter(run);
  assert.equal(m.tokenCostUsd, 2);
  assert.equal(m.compute.coreSecs, 20);
});

// Codex on B3b-4a r5 (P2): a full go whose sandbox could not be made (a throw) leaves the slim receipt slim.
test("a full re-run whose sandbox could not be made leaves the slim go labelled slim", async () => {
  let n = 0;
  const fake: Fake = async (a) => {
    if (++n === 1) {
      a.checkpoint?.("pod-1", 0);
      return { ...bad(2), image: { variant: "slim" }, browserPod: { reconnects: 3, reconnected: 0, lost: { cause: "lost", detail: "ECONNREFUSED" }, writes: [] } } as ContainerStepOutcome;
    }
    throw new Error("pod create failed");
  };
  await withHooks(fake, () => null, async () => {
    const prevRes = platform.sandboxResumable;
    registerPlatform({ sandboxResumable: (k) => k === "fake" });
    try {
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
      assert.deepEqual(done!.steps[0].tries!.map((t) => [t.image, t.costUsd]), [["slim", 2]]);
    } finally {
      registerPlatform({ sandboxResumable: prevRes });
    }
  });
});

// Codex on B3b-4a r6: a rewound carried step, and a step skipped by a stop while it waited for room, with this run's saved goes.
test("the run's meter counts this run's saved goes on a carried step that ran again and on a step a stop skipped; never a source run's", () => {
  const go = (execution: string) => ({ go: `g-${execution}`, status: "failed", costUsd: 2, tokens: null, computeSecs: 10, startedAt: "", finishedAt: "", rentFrom: "t", execution, supply: "operator", reserved: { cpus: 2, memGiB: 4 } });
  const step = (extra: Record<string, unknown>) => ({ agent: "a", instruction: "", group: 1, optional: false, events: [], result: null, costUsd: 0, computeSecs: 0, attempts: 1, tries: [], ...extra });
  const run = { id: "r1", steps: [
    step({ status: "failed", carriedFrom: "src", executionRun: "r1", executionId: "x-1", executionsHere: ["x-1"], tries: [{ n: 1, status: "completed", costUsd: 9, tokens: null, computeSecs: 0, startedAt: "", finishedAt: "", execution: "x-src", supply: "operator" }], goes: [go("x-1")] }),
    step({ status: "skipped", executionRun: "r1", executionId: "x-2", executionsHere: ["x-2"], goes: [go("x-2")] }),
    step({ status: "completed", carriedFrom: "src", executionRun: "src", executionId: "x-s", executionsHere: ["x-s"], goes: [go("x-s")] }),
  ] } as unknown as RunRecord;
  const m = runListMeter(run);
  assert.equal(m.tokenCostUsd, 4, "this run's two saved goes; never the source's $9 or its go");
  assert.equal(m.compute.coreSecs, 40);
});

// Codex on B3b-4a r7: a rewound carried step's fresh go is this run's whether folded or saved; an untouched carried step weighs nothing.
test("a carried step that ran again here meters the same folded or saved; one untouched here is no one's work in this run", () => {
  billingOn(() => {
    const src = { n: 1, status: "completed", costUsd: 9, tokens: null, computeSecs: 0, startedAt: "", finishedAt: "", execution: "x-src", supply: "operator" };
    const go = { go: "g", status: "completed", costUsd: 2, tokens: null, computeSecs: 10, startedAt: "", finishedAt: "", rentFrom: "t", execution: "x-1", supply: "operator", reserved: { cpus: 2, memGiB: 4 } };
    const s = { agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 9, computeSecs: 0, attempts: 1, carriedFrom: "src", executionRun: "r1", executionId: "x-1", executionsHere: ["x-1"], tries: [src], goes: [go] } as unknown as RunRecord["steps"][number];
    const untouched = { agent: "b", instruction: "", group: 1, optional: false, status: "completed", events: [], result: null, costUsd: 9, computeSecs: 0, attempts: 1, carriedFrom: "src", executionRun: "src", executionId: "x-s", executionsHere: ["x-s"], tries: [{ ...src, execution: "x-s" }] } as unknown as RunRecord["steps"][number];
    const run = { id: "r1", steps: [s, untouched] } as unknown as RunRecord;
    const saved = runListMeter(run);
    recordAttempt(s, 1, "completed", new Date().toISOString(), 0, false, "sonnet");
    const folded = runListMeter(run);
    assert.deepEqual([saved.tokenCostUsd, saved.compute.coreSecs], [2, 20]);
    assert.deepEqual([folded.tokenCostUsd, folded.compute.coreSecs], [2, 20], "the same once folded");
    assert.equal(meteredSteps(run)[1].status, "skipped", "the untouched carried step ran elsewhere");
  });
});

// Codex on B3b-4a r8: a step that ran on one loop cycle and was skipped on the next is still metered.
test("a step skipped on a later loop cycle keeps the work its earlier cycle did on the run's meter", () => {
  const row = { n: 1, status: "completed", costUsd: 2, tokens: null, computeSecs: 10, startedAt: "", finishedAt: "", supply: "operator", reserved: { cpus: 2, memGiB: 4 } };
  const run = { id: "r1", steps: [{ agent: "a", instruction: "", group: 1, optional: false, status: "skipped", events: [], result: null, costUsd: 2, computeSecs: 10, attempts: 1, tries: [row] }] } as unknown as RunRecord;
  const m = runListMeter(run);
  assert.deepEqual([m.tokenCostUsd, m.compute.coreSecs], [2, 20]);
});

test("retry models are used with metering hooks alone", async () => {
  const models: string[] = [];
  await withHooks(async ({ input }) => {
    models.push(input.model);
    return models.length === 1 ? bad() : ok();
  }, () => null, async (calls) => {
    registerPlatform({ stepAdmit: undefined });
    const run = startFlowRun("acme", "desk", [step({ retry: 1, retryModels: ["opus"] })], "f", "haiku");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.deepEqual(models, [resolveModel("haiku"), resolveModel("opus")]);
    assert.deepEqual(done.steps[0].tries?.map(t => t.modelSource), ["flow", "retry"]);
    assert.equal(calls.attempted.length, 2);
    assert.equal(calls.closed.length, 1);
  });
});

test("explicit model and effort return on attempt one after a retry and loop", async () => {
  let workerCalls = 0;
  let fixerCalls = 0;
  const settings: unknown[][] = [];
  await withHooks(async ({ input }) => {
    if (input.model === resolveModel("haiku")) {
      return { ...ok(), result: ++fixerCalls === 1 ? "again" : "DONE" };
    }
    const n = ++workerCalls;
    return n % 2 === 1 ? bad() : ok();
  }, () => null, async () => {
    registerPlatform({
      stepAttempted: async ({ run, step: i }) => {
        const s = run.steps[i];
        if (s.agent === "worker") settings.push([s.model, s.effort, s.modelSource, s.effortSource]);
      },
    });
    const steps = [
      step({ model: "sonnet", effort: "low", retry: 1, retryModels: ["opus"], retryEffort: "high" }),
      step({ agent: "fixer", group: 2, loop: 1, until: "DONE" }),
    ];
    const run = startFlowRun("acme", "desk", steps, "f", "haiku");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.deepEqual(settings, [
      ["sonnet", "low", "request", "request"], ["opus", "high", "retry", "retry"],
      ["sonnet", "low", "request", "request"], ["opus", "high", "retry", "retry"],
    ]);
  });
});

for (const retry of [false, true]) test(`funding refused during live registration prevents the ${retry ? "retry" : "first launch"} and clears the attempt`, async () => {
  let ran = 0;
  const registrations: (string | null)[] = [];
  const registering = Promise.withResolvers<void>();
  const refused = Promise.withResolvers<void>();
  await withHooks(async a => {
    ran++;
    a.emit("error", "API Error: 529 Overloaded");
    return bad(2);
  }, () => null, async () => {
    const before = { egress: platform.egress, stepAdmit: platform.stepAdmit };
    const ws = workspaceDir("acme", "desk");
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ndescription: browses\ntools: [web]\n---\nWork.");
    fs.mkdirSync(path.join(ws, "tools/web"), { recursive: true });
    fs.writeFileSync(path.join(ws, "tools/web/tool.md"), "---\ntransport: script\nname: web\nrun: run.mjs\ndescription: web\nargs:\n  action: which\n---\n");
    fs.writeFileSync(path.join(ws, "tools/web/run.mjs"), "");
    registerPlatform({
      egress: { lease: async () => ({
        url: "http://egress.test/e/tok", commit: async () => {}, drainLog: async () => [], release: async () => {},
        liveAttempt: async id => {
          registrations.push(id);
          if (id && ran === Number(retry)) {
            registering.resolve();
            await refused.promise;
          }
        },
      }) },
      stepAdmit: async a => {
        if (a.step !== 1 || a.resume) return null;
        await registering.promise;
        setImmediate(refused.resolve);
        return "no credit";
      },
    });
    try {
      const run = startFlowRun("acme", "desk", [step(), step({ agent: "fixer" })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 10_000);
      assert.equal(done?.billingRefused, "no credit");
      assert.equal(ran, Number(retry));
      assert.deepEqual(registrations.map(Boolean), retry ? [true, false, true, false] : [true, false]);
      if (retry) assert.equal(executionMeter(done!, done!.steps[0].executionId!).tokenCostUsd, 2);
    } finally {
      registerPlatform(before);
    }
  });
});
