// FOL-445 (owner, 30 Dec 2026): when an organization's credits run out, the step under way finishes and no new one
// starts. The platform is asked before each new step (stepMayStart), never about one already running.
//
//   node --test tests/step-may-start.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import { readRun, runFailure, writeRun, type FlowStep, type RunRecord } from "../src/store.ts";
import { registerPlatform, platform, type PlatformHooks } from "../src/platform.ts";
import type { ContainerStepOutcome } from "../src/run-container.ts";

const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ agent: "worker", instruction: "work", group: 1, optional: false, ...extra });
const over = (status: "completed" | "failed"): ContainerStepOutcome =>
  ({ status, result: "done", costUsd: 0.01, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, ...(status === "failed" ? { reason: "boom" } : {}) }) as unknown as ContainerStepOutcome;

/** Runs `steps`; `say` answers the n-th question. Returns the record, who was asked, and how many sandboxes ran. */
async function drive(steps: FlowStep[], say: PlatformHooks["stepMayStart"], outcome: (n: number) => ContainerStepOutcome | Promise<ContainerStepOutcome> = () => over("completed")) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-may-start-"));
  const env = { FOLDRUN_DATA: root, FOLDRUN_RUN_ISOLATION: "fake", FOLDRUN_RETRY_BASE_MS: "20" };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const before = { isolation: platform.isolation, stepMayStart: platform.stepMayStart };
  const asked: number[] = [];
  let ran = 0;
  registerPlatform({
    isolation: { fake: async () => outcome(++ran) },
    stepMayStart: say && (async (a) => (asked.push(a.step), say(a))),
  });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    for (const a of ["worker", "fixer"]) {
      fs.mkdirSync(path.join(ws, "agents", a), { recursive: true });
      fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: works\n---\n\nWork.\n`);
    }
    for (const d of ["runs", "flows"]) fs.mkdirSync(path.join(ws, d), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    const { run } = await waitForRun("acme", "desk", startFlowRun("acme", "desk", steps, "f").id, 20_000);
    return { run: run as RunRecord, asked, ran };
  } finally {
    registerPlatform(before);
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const at = (n: number) => async (a: { step: number }) => (a.step >= n ? "the credits ran out. Top up." : null);

test("the finished step stays finished; the next one is not started and says why", async () => {
  const { run, asked, ran } = await drive([step(), step({ group: 2 }), step({ group: 3 })], at(1));
  assert.equal(run.status, "failed");
  assert.deepEqual(run.steps.map((s) => s.status), ["completed", "failed", "skipped"]);
  assert.equal(ran, 1);
  assert.deepEqual(asked, [0, 1], "nothing is asked once the run has stopped");
  assert.equal(runFailure(run)?.reason, "not started — the credits ran out. Top up.");
});

test("a step's later attempts are the same step: not asked again", async () => {
  let gone = false;
  const { run, asked, ran } = await drive([step({ retry: 2 })], async () => (gone ? "gone" : null), (n) => ((gone = true), over(n === 1 ? "failed" : "completed")));
  assert.equal(run.status, "completed");
  assert.equal(ran, 2);
  assert.deepEqual(asked, [0]);
});

test("steps side by side: those running finish, the group's refusal ends the run, an optional step too", async () => {
  const { run, ran } = await drive([step(), step({ optional: true }), step({ group: 2 })], at(1));
  assert.deepEqual(run.steps.map((s) => s.status), ["completed", "failed", "skipped"]);
  assert.equal(run.status, "failed");
  assert.equal(ran, 1);
});

test("a rescue is a new step", async () => {
  let gone = false;
  const { run, ran } = await drive([step({ onFail: "fixer" })], async () => (gone ? "gone" : null), () => ((gone = true), over("failed")));
  assert.equal(run.status, "failed");
  assert.equal(ran, 1, "the rescuer never ran");
});

test("each item of an each: is a step", async () => {
  const { run, ran } = await drive([step(), step({ group: 2, each: "lines", max: 5 } as Partial<FlowStep>)], at(1), () => ({ ...over("completed"), result: "a\nb\nc" }));
  assert.equal(run.status, "failed");
  assert.equal(ran, 1);
});

test("a question that could not be answered ends nobody's run, and the record gains nothing", async () => {
  const { run } = await drive([step(), step({ group: 2 })], async () => { throw new Error("database"); });
  assert.equal(run.status, "completed");
  assert.equal(run.steps.some((s) => s.executionId || s.tries?.some((t) => t.execution)), false);
});

test("a step under way keeps its retries when one beside it is refused", async () => {
  let refused!: () => void;
  const said = new Promise<void>((r) => (refused = r));
  const { run, ran } = await drive([step({ retry: 1 }), step({ agent: "fixer" })], async (a) => (a.step === 1 ? (refused(), "gone") : null), async (n) => {
    if (n === 1) await said.then(() => new Promise((r) => setTimeout(r, 100)));
    return over(n === 1 ? "failed" : "completed");
  });
  assert.equal(ran, 2);
  assert.deepEqual(run.steps.map((s) => s.status), ["completed", "failed"]);
  assert.equal(run.status, "failed");
});

test("a stop pressed while the platform is asked is a stop, whatever it answers", async () => {
  for (const answer of [null, "gone"]) {
    const { run, ran } = await drive([step(), step({ group: 2 })], async (a) => {
      if (a.step === 0) return null;
      writeRun("acme", "desk", { ...readRun("acme", "desk", a.run.id)!, stopRequested: true, stoppedBy: "ana@example.com" });
      return answer;
    });
    assert.equal(ran, 1, String(answer));
    assert.equal(run.steps[1]!.status, "skipped");
    assert.equal(run.billingRefused, undefined);
  }
});
