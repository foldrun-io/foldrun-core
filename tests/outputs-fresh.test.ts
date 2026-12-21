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
import { readRun, runFilePath, writeRun, writeRunAsync, type FlowStep } from "../src/store.ts";
import { decideApproval } from "../src/approvals.ts";
import { noteOnRun } from "../src/platform-hooks.ts";
import { StaleRunWrite } from "../src/records.ts";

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

test("a late driver cannot emit, launch the next group or replace the winner's results", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let launches = 0;
  let lateEmit: RunInContainerArgs["emit"] | undefined;
  await withFake(async ({ emit }) => {
    if (++launches === 1) {
      lateEmit = emit;
      entered.resolve();
      await release.promise;
      return { status: "completed", result: "late", costUsd: 0 };
    }
    return { status: "completed", result: "winner", costUsd: 0 };
  }, async () => {
    const run = createFlowRun("acme", "desk", [step(), { ...step(), group: 2 }], "f", "queued");
    const read = () => readRun("acme", "desk", run.id)!;
    const slow = driveRun("acme", "desk", run);
    await entered.promise;
    try {
      await driveRun("acme", "desk", read());
      const finished = read();
      assert.equal(finished.status, "completed");
      assert.deepEqual(finished.steps.map(s => s.result), ["winner", "winner"]);
      // Like stdout, this callback runs outside the pending drive promise.
      assert.doesNotThrow(() => lateEmit!("text", "first event after takeover"));
      release.resolve();
      assert.equal(await slow, "stale");
      const count = run.steps[0]!.events.length;
      lateEmit!("text", "late event");
      assert.equal(run.steps[0]!.events.length, count);
      assert.equal(launches, 3);
      assert.deepEqual(read(), finished);
    } finally {
      release.resolve();
      await slow;
    }
  });
});

test("file saves upgrade legacy records and reject stale results and terminal reopens", async () => {
  await withFake(async () => assert.fail("no step should start"), async () => {
    const run = createFlowRun("acme", "desk", [step()], "f", "queued");
    const file = runFilePath("acme", "desk", run.id);
    delete run.recordVersion;
    delete run.recordVersionId;
    fs.writeFileSync(file, JSON.stringify(run));
    const current = readRun("acme", "desk", run.id)!;
    const other = readRun("acme", "desk", run.id)!;
    assert.equal(other.recordVersion, 0);
    writeRun("acme", "desk", current);
    assert.equal(current.recordVersion, 1);
    assert.throws(() => writeRun("acme", "desk", other), StaleRunWrite);
    const late = structuredClone(current);
    current.status = "failed";
    current.stopRequested = true;
    current.steps[0]!.result = "kept";
    await writeRunAsync("acme", "desk", current);
    const finished = fs.readFileSync(file, "utf8");
    late.status = "completed";
    assert.throws(() => writeRun("acme", "desk", late), StaleRunWrite);
    await assert.rejects(writeRunAsync("acme", "desk", { ...current, status: "running" }), StaleRunWrite);
    assert.equal(fs.readFileSync(file, "utf8"), finished);
  });
});

test("a stop between the driver's read and rename is merged without losing either trail", async (t) => {
  let inject = false;
  await withFake(async () => {
    inject = true;
    return { status: "failed", result: null, costUsd: 0, reason: "sandbox exited" };
  }, async () => {
    const run = createFlowRun("acme", "desk", [step()], "f", "queued");
    const lock = runFilePath("acme", "desk", run.id) + ".lock";
    const write = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      if (inject && args[0] === lock) {
        inject = false;
        const stop = readRun("acme", "desk", run.id)!;
        stop.status = "failed";
        stop.stopRequested = true;
        stop.stoppedBy = "A2A caller partner";
        stop.steps[0].events.push({ t: new Date().toISOString(), type: "info", text: "external stop" });
        writeRun("acme", "desk", stop);
      }
      return write(...args);
    });
    assert.equal(await driveRun("acme", "desk", run), undefined);
    const saved = readRun("acme", "desk", run.id)!;
    assert.equal(saved.status, "failed");
    assert.equal(saved.stoppedBy, "A2A caller partner");
    assert.equal(saved.steps[0].events.filter(e => e.text === "external stop").length, 1);
    assert.ok(saved.steps[0].events.some(e => e.text.includes("stopped by A2A caller partner mid-run")));
  });
});

test("a hook note racing the first save of a gate cannot answer it", async (t) => {
  await withFake(async () => assert.fail("approval still required"), async () => {
    const run = createFlowRun("acme", "desk", [{ ...step(), approve: true }], "f", "queued");
    const lock = runFilePath("acme", "desk", run.id) + ".lock";
    const write = fs.writeFileSync;
    let injected = false;
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      if (!injected && args[0] === lock && run.steps[0].status === "awaiting-approval") {
        injected = true;
        const disk = readRun("acme", "desk", run.id)!;
        assert.equal(disk.steps[0].status, "pending");
        disk.steps[0].events.push({ t: new Date().toISOString(), type: "info", text: "hook note" });
        writeRun("acme", "desk", disk, "note");
      }
      return write(...args);
    });
    await driveRun("acme", "desk", run, null, [], { parkOnApproval: true });
    const saved = readRun("acme", "desk", run.id)!;
    assert.ok(injected && saved.parkedAt);
    assert.equal(saved.steps[0].status, "awaiting-approval");
    assert.ok(saved.steps[0].gate?.id);
    assert.ok(saved.steps[0].events.some(e => e.text === "hook note"));
  });
});

test("a resume merges a hook note following the approval in the same chain", async () => {
  await withFake(async () => ({ status: "completed", result: "approved", costUsd: 0 }), async () => {
    const run = createFlowRun("acme", "desk", [{ ...step(), approve: true }], "f", "queued");
    await driveRun("acme", "desk", run, null, [], { parkOnApproval: true });
    await decideApproval("acme", "desk", run.id, { decision: "approve", by: "by a human" });
    const resume = readRun("acme", "desk", run.id)!;
    assert.ok(await noteOnRun("acme", "desk", run.id, [{ t: new Date().toISOString(), type: "info", text: "after approval" }]));
    assert.equal(await driveRun("acme", "desk", resume), undefined);
    const saved = readRun("acme", "desk", run.id)!;
    assert.equal(saved.status, "completed");
    assert.equal(saved.steps[0].result, "approved");
    assert.equal(saved.steps[0].events.filter(e => e.text === "after approval").length, 1);
  });
});

test("a takeover just before completion prevents output publication", async () => {
  await withFake(async () => ({ status: "completed", result: "done", costUsd: 0 }), async (ws) => {
    const run = createFlowRun("acme", "desk", [step()], "f", "queued");
    let status = run.status;
    Object.defineProperty(run, "status", {
      get: () => status,
      set(value) {
        status = value;
        if (value !== "completed") return;
        const winner = readRun("acme", "desk", run.id)!;
        assert.equal(winner.status, "running");
        writeRun("acme", "desk", winner, "driver");
        const dir = path.join(ws, "agents/worker/outputs");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "winner.txt"), "still working");
      },
    });
    assert.equal(await driveRun("acme", "desk", run), "stale");
    assert.equal(fs.existsSync(path.join(ws, "runs", run.id, "outputs/worker/winner.txt")), false);
  });
});

test("a note racing each insertion stays on the original following step", async (t) => {
  await withFake(async () => ({ status: "completed", result: "item", costUsd: 0 }), async () => {
    const run = createFlowRun("acme", "desk", [step(), { ...step(), group: 2, each: "lines" }, { ...step(), group: 3 }], "f", "queued");
    const lock = runFilePath("acme", "desk", run.id) + ".lock";
    const write = fs.writeFileSync;
    const probe = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      if (args[0] === lock && run.steps.length === 4) {
        probe.mock.restore();
        const disk = readRun("acme", "desk", run.id)!;
        disk.steps[2].events.push({ t: new Date().toISOString(), type: "info", text: "following step" });
        writeRun("acme", "desk", disk, "note");
      }
      return write(...args);
    });
    await driveRun("acme", "desk", run);
    const saved = readRun("acme", "desk", run.id)!;
    assert.deepEqual(saved.steps.map(s => s.events.filter(e => e.text === "following step").length), [0, 0, 0, 1]);
  });
});

test("an answer racing the preview save clears the last approval deadline", async (t) => {
  await withFake(async () => assert.fail("park first"), async (ws) => {
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "flows/f.md"), "---\nname: f\napprove_within: 1h\n---\n\n1! [[worker]] — work\n");
    const run = createFlowRun("acme", "desk", [{ ...step(), approve: true }], "f", "queued");
    const lock = runFilePath("acme", "desk", run.id) + ".lock";
    const write = fs.writeFileSync;
    const probe = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      if (args[0] === lock && run.approveBy) {
        const disk = readRun("acme", "desk", run.id)!;
        if (disk.approveBy) {
          probe.mock.restore();
          disk.steps[0].status = "pending";
          disk.steps[0].approvedAt = new Date().toISOString();
          disk.approveBy = null;
          writeRun("acme", "desk", disk, "decision");
        }
      }
      return write(...args);
    });
    await driveRun("acme", "desk", run, null, [], { parkOnApproval: true });
    const saved = readRun("acme", "desk", run.id)!;
    assert.ok(saved.steps[0].approvedAt);
    assert.equal(saved.approveBy, null);
  });
});
