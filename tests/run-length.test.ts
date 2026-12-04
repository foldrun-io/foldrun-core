// FOL-713 step 6, slice 4: how long one run may be active (RunRecord.runLength).
// Fixed when the run is first driven from the platform's answer, moved later
// by each span the run spent parked, and enforced by the driver itself: past
// it the run is stopped as a person's stop would, its sandboxes ended.
//
//   node --test tests/run-length.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFlowRun, driveRun, waitForRun, disarmRunLengthTimers, rearmRunLengthForTests } from "../src/runner.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import { readRun, writeRun, type FlowStep, type RunRecord } from "../src/store.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";

interface Opts {
  /** The platform's answer at the first drive; a function that throws, or absent (no hook). */
  hook?: { minutes: number; by: string } | null | "throws";
  /** Set on the record before the drive: an earlier drive's figure. */
  runLength?: (now: number) => RunRecord["runLength"];
  /** Already driven before (a pick-up, not a first drive). */
  driven?: boolean;
  /** Parked this many ms ago (a run picked back up after a park). */
  parkedMsAgo?: number;
  /** How long the one step works, unless its sandbox is ended first. */
  stepMs?: number;
  /** The platform ends sandboxes off the thread, taking this long. */
  asyncKillMs?: number;
  /** The record carries an answered budget stop. */
  budgetStop?: boolean;
  /** Called once the drive has started. */
  during?: () => void;
}

async function drive(opts: Opts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-length-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, key: process.env.ANTHROPIC_API_KEY };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  process.env.ANTHROPIC_API_KEY ??= "sk-ant-api03-test-key-0000000000";
  const before = { isolation: platform.isolation, kill: platform.killRunSandboxes, runLength: platform.runLength, killAsync: platform.killRunSandboxesAsync };
  let started = 0;
  const killed: string[] = [];
  const ends = new Set<() => void>();
  let asked = 0;
  registerPlatform({
    isolation: {
      fake: async (_args: RunInContainerArgs): Promise<ContainerStepOutcome> => {
        started++;
        return await new Promise<ContainerStepOutcome>((resolve) => {
          const end = () => resolve({ status: "failed", result: null, costUsd: 0, reason: "sandbox ended" });
          ends.add(end);
          setTimeout(() => {
            ends.delete(end);
            resolve({ status: "completed", result: "ok", costUsd: 0 });
          }, opts.stepMs ?? 10);
        });
      },
    },
    killRunSandboxes: (id: string) => {
      killed.push(id);
      for (const e of ends) e();
      ends.clear();
    },
    killRunSandboxesAsync:
      opts.asyncKillMs === undefined
        ? undefined
        : async (id: string) => {
            await new Promise((r) => setTimeout(r, opts.asyncKillMs));
            killed.push(id);
            for (const e of ends) e();
            ends.clear();
          },
    runLength:
      opts.hook === undefined
        ? undefined
        : async () => {
            asked++;
            if (opts.hook === "throws") throw new Error("the account's plan could not be read just now");
            return opts.hook ?? null;
          },
  });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), "---\nname: a\ndescription: x\nnetwork: trusted\n---\n\nWork.\n");
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    const steps: FlowStep[] = [
      { agent: "a", instruction: "one", group: 1, optional: false },
      { agent: "a", instruction: "two", group: 2, optional: false },
    ];
    const run = createFlowRun("acme", "desk", steps, "f", "queued", []);
    const now = Date.now();
    if (opts.driven) run.drivenAt = new Date(now - 60_000).toISOString();
    if (opts.runLength) run.runLength = opts.runLength(now);
    if (opts.budgetStop) (run as { budgetStop?: unknown }).budgetStop = { at: new Date(now).toISOString(), by: "a person" };
    if (opts.parkedMsAgo !== undefined) run.parkedAt = new Date(now - opts.parkedMsAgo).toISOString();
    writeRun("acme", "desk", run);
    const pickedAt = Date.now();
    void driveRun("acme", "desk", run, null, [], { parkOnApproval: true });
    opts.during?.();
    const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
    await new Promise((r) => setTimeout(r, 100)); // the end's bookkeeping
    const final = readRun("acme", "desk", run.id)!;
    const events = final.steps.flatMap((s) => s.events.map((e) => `${e.type}: ${e.text}`));
    return { done: done!, final, events, started, killed, asked, pickedAt };
  } finally {
    registerPlatform({ isolation: before.isolation, killRunSandboxes: before.kill, runLength: before.runLength, killRunSandboxesAsync: before.killAsync });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["ANTHROPIC_API_KEY", prev.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the first drive fixes the platform's figure on the run: until is drivenAt plus the minutes, and who set it", async () => {
  const r = await drive({ hook: { minutes: 30, by: "the Starter plan" } });
  assert.equal(r.asked, 1);
  assert.equal(r.final.status, "completed", r.events.join("\n"));
  assert.ok(r.final.runLength, "fixed on the record");
  assert.equal(r.final.runLength!.minutes, 30);
  assert.equal(r.final.runLength!.by, "the Starter plan");
  assert.equal(Date.parse(r.final.runLength!.until) - Date.parse(r.final.drivenAt!), 30 * 60_000);
});

test("no hook, no answer, or a read that fails: no limit, the run goes on", async () => {
  for (const hook of [undefined, null, "throws"] as const) {
    const r = await drive({ hook });
    assert.equal(r.final.status, "completed", `${hook}: ${r.events.join("\n")}`);
    assert.equal(r.final.runLength, undefined, String(hook));
  }
});

test("a later pick-up never asks again: a move down after the first drive does not cut the run", async () => {
  const r = await drive({ hook: { minutes: 1, by: "the Starter plan" }, driven: true, runLength: (now) => ({ minutes: 120, by: "the Pro plan", until: new Date(now + 3_600_000).toISOString() }) });
  assert.equal(r.asked, 0);
  assert.equal(r.final.status, "completed");
  assert.equal(r.final.runLength!.by, "the Pro plan");
});

test("a run picked up past its time is stopped before any step starts, and says why", async () => {
  const r = await drive({ driven: true, runLength: (now) => ({ minutes: 30, by: "the Starter plan", until: new Date(now - 1_000).toISOString() }) });
  assert.equal(r.final.status, "failed");
  assert.equal(r.final.stopRequested, true);
  assert.equal(r.started, 0, "no step started");
  assert.ok(r.killed.length >= 1, "its sandboxes ended");
  assert.ok(r.events.some((e) => /run stopped: it has been active 30 min, the most one run may be active on the Starter plan/.test(e)), r.events.join("\n"));
  assert.ok(r.final.steps.every((s) => s.status === "skipped" || s.status === "failed"), JSON.stringify(r.final.steps.map((s) => s.status)));
});

test("with the platform's kill off the thread, a run picked up past its time still starts nothing while its sandboxes go", async () => {
  const r = await drive({ asyncKillMs: 300, driven: true, runLength: (now) => ({ minutes: 30, by: "the Starter plan", until: new Date(now - 1_000).toISOString() }) });
  assert.equal(r.final.status, "failed");
  assert.equal(r.started, 0, "no step started while the kill was on its way");
  assert.ok(r.killed.length >= 1);
});

test("a step still working when the run's time comes is ended with its sandbox, not retried; the run is a stopped run", async () => {
  const r = await drive({ driven: true, stepMs: 20_000, runLength: (now) => ({ minutes: 120, by: "the Pro plan", until: new Date(now + 400).toISOString() }) });
  assert.equal(r.final.status, "failed");
  assert.equal(r.final.stopRequested, true);
  assert.equal(r.started, 1);
  assert.deepEqual([...new Set(r.killed)], [r.final.id]);
  assert.ok(r.events.some((e) => /run stopped: it has been active 2 h, the most one run may be active on the Pro plan/.test(e)), r.events.join("\n"));
  assert.ok(r.events.some((e) => /stopped by the run length limit mid-step/.test(e)), r.events.join("\n"));
  assert.equal(r.final.steps[1]!.status, "skipped");
});

test("time parked is not counted: a pick-up moves the deadline by the park and consumes it", async () => {
  // Its deadline passed a second ago, but it has been parked for ten: it has
  // nine seconds of active time left, and the park is not counted twice.
  const r = await drive({ driven: true, parkedMsAgo: 10_000, runLength: (now) => ({ minutes: 30, by: "the Starter plan", until: new Date(now - 1_000).toISOString() }) });
  assert.equal(r.final.status, "completed", r.events.join("\n"));
  assert.equal(r.started, 2);
  assert.equal(r.final.parkedAt ?? null, null);
  const moved = Date.parse(r.final.runLength!.until) - r.pickedAt;
  assert.ok(moved > 8_000 && moved < 9_500, `deadline moved by the park: ${moved} ms left at pick-up`);
});

test("a worker handing its runs back gives up their timers: the next driver holds the deadline", async () => {
  const r = await drive({ driven: true, stepMs: 900, runLength: (now) => ({ minutes: 30, by: "the Starter plan", until: new Date(now + 300).toISOString() }), during: () => disarmRunLengthTimers() });
  assert.equal(r.killed.length, 0, "this process killed nothing after it gave the run up");
  assert.ok(!r.events.some((e) => /run stopped: it has been active/.test(e)), r.events.join("\n"));
  rearmRunLengthForTests();
});

test("a budget stop already answered is not stopped again by the limit", async () => {
  const r = await drive({
    driven: true,
    runLength: (now) => ({ minutes: 30, by: "the Starter plan", until: new Date(now - 1_000).toISOString() }),
    budgetStop: true,
  });
  assert.ok(!r.events.some((e) => /run stopped: it has been active/.test(e)), r.events.join("\n"));
});
