// FOL-399: a run's outputs are what the run made. The record is made on one pod
// and driven on another, each with its own disk: the files an earlier run's
// copy-back left on the driving pod's disk must not be archived as this run's.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFlowRun, driveRun, waitForRun, resetAgentOutputs } from "../src/runner.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";
import type { FlowStep } from "../src/store.ts";

type Fake = (args: RunInContainerArgs) => Promise<ContainerStepOutcome>;

async function withFake(fake: Fake, body: (ws: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fresh-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  const prevIso = platform.isolation;
  registerPlatform({ isolation: { fake } });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/worker"), { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), "---\nname: worker\ndescription: works\n---\n\nWork.\n");
    await body(ws);
  } finally {
    registerPlatform({ isolation: prevIso });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const step = (): FlowStep => ({ agent: "worker", instruction: "work", group: 1, optional: false });

test("a run that wrote nothing archives nothing: a file left in outputs/ on the driving disk after its record was made is cleared when it is driven", async () => {
  await withFake(async () => ({ status: "completed", result: "done", costUsd: 0 }), async (ws) => {
    const run = createFlowRun("acme", "desk", [step()], "f", "queued");
    // The earlier run's copy-back landing on THIS disk after the record was made elsewhere.
    fs.mkdirSync(path.join(ws, "agents/worker/outputs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents/worker/outputs/FOL-349.diff"), "an earlier run's patch");
    void driveRun("acme", "desk", run);
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(fs.existsSync(path.join(ws, "agents/worker/outputs/FOL-349.diff")), false, "cleared before the first step");
    assert.equal(fs.existsSync(path.join(ws, "runs", run.id, "outputs/worker/FOL-349.diff")), false, "and not archived as this run's");
  });
});

test("a run that has started is left alone, and so is a snapshot run (the files are the work)", async () => {
  await withFake(async () => ({ status: "completed", result: "done", costUsd: 0 }), async (ws) => {
    const file = path.join(ws, "agents/worker/outputs/kept.txt");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "step one wrote this");
    const started = createFlowRun("acme", "desk", [step(), { ...step(), group: 2 }], "f", "running");
    fs.writeFileSync(file, "step one wrote this");
    started.steps[0]!.status = "completed";
    resetAgentOutputs(ws, started);
    assert.equal(fs.readFileSync(file, "utf8"), "step one wrote this", "a resumed run");
    const fresh = createFlowRun("acme", "desk", [step()], "f", "queued");
    fs.writeFileSync(file, "x");
    resetAgentOutputs(ws, { ...fresh, snapshot: { id: "s" } } as never);
    assert.equal(fs.readFileSync(file, "utf8"), "x", "a snapshot run");
    resetAgentOutputs(ws, fresh);
    assert.equal(fs.existsSync(file), false, "a fresh run");
  });
});
