// A run driver that lost its run must not write its older copy over the
// ended record (22 Dec 2026, prod: a finished run's record overwritten by an
// older copy). Driver A drives a two-group flow; while its first step runs,
// the run is ended by someone else — another worker that re-drove it after
// A's claim went stale, or reconcile closing it as abandoned. A's later
// saves are refused (writeRun's unlessEnded), it starts no further group,
// and the record stays the other writer's. A stop is still merged as before.
//
//   node --test tests/driver-fence.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFlowRun, driveRun } from "../src/runner.ts";
import { readRun, writeRun, type FlowStep, type RunRecord } from "../src/store.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";
import { fakeRecords } from "./fake-records.ts";

type Fake = (args: RunInContainerArgs) => Promise<ContainerStepOutcome>;
/** The port the next withFake registers, when a test needs to hold claims on it. */
const ports: ReturnType<typeof fakeRecords>[] = [];

async function withFake(fake: Fake, onPort: boolean, body: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fence-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  const prevIso = platform.isolation;
  const prevRes = platform.sandboxResumable;
  const prevRecords = platform.records;
  registerPlatform({ isolation: { fake }, sandboxResumable: () => false, ...(onPort ? { records: ports.at(-1) ?? fakeRecords() } : {}) });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    for (const a of ["a", "b"]) {
      fs.mkdirSync(path.join(ws, "agents", a), { recursive: true });
      fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: ${a}\n---\n\nDo it.\n`);
    }
    await body();
  } finally {
    registerPlatform({ isolation: prevIso, sandboxResumable: prevRes, records: prevRecords });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const agentOf = (args: RunInContainerArgs) => String(args.input.agentRel).split("/").pop();
const twoGroups = (): FlowStep[] => [
  { agent: "a", instruction: "first", group: 1, optional: false },
  { agent: "b", instruction: "second", group: 2, optional: false },
];

/** What another writer leaves: the run ended, said in its own words. */
function endElsewhere(runId: string, end: (r: RunRecord) => void) {
  const other = readRun("acme", "desk", runId)!;
  end(other);
  writeRun("acme", "desk", other);
}

for (const onPort of [false, true]) {
  const where = onPort ? "records port" : "files";

  test(`[${where}] a run another worker drove to its end keeps that worker's record: the stale driver writes nothing and starts no further group`, async () => {
    const ran: string[] = [];
    let runId = "";
    const fake: Fake = async (args) => {
      ran.push(agentOf(args)!);
      if (agentOf(args) === "a") {
        // Driver B re-drove the run after A's claim went stale, and finished it.
        endElsewhere(runId, (r) => {
          r.status = "completed";
          r.finishedAt = new Date().toISOString();
          r.summary = "finished by B";
          for (const s of r.steps) {
            s.status = "completed";
            s.result = `B's ${s.agent}`;
          }
        });
      }
      return { status: "completed", result: `A's ${agentOf(args)}`, costUsd: 0 };
    };
    await withFake(fake, onPort, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      runId = run.id;
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const after = readRun("acme", "desk", run.id)!;
      assert.equal(after.status, "completed");
      assert.equal(after.summary, "finished by B", "the ended record is B's, not A's older copy");
      assert.deepEqual(after.steps.map((s) => s.result), ["B's a", "B's b"]);
      assert.deepEqual(ran, ["a"], "the superseded driver started no further group");
    });
  });

  test(`[${where}] a superseded driver starts no further attempt inside its group (retry:)`, async () => {
    let attempts = 0;
    let runId = "";
    const fake: Fake = async () => {
      attempts++;
      if (attempts === 1) {
        endElsewhere(runId, (r) => {
          r.status = "failed";
          r.finishedAt = new Date().toISOString();
          r.summary = "closed as abandoned";
        });
      }
      return { status: "failed", error: "attempt failed", costUsd: 0 };
    };
    await withFake(fake, onPort, async () => {
      const run = createFlowRun("acme", "desk", [{ agent: "a", instruction: "first", group: 1, optional: false, retry: 3 }], "f", "running");
      runId = run.id;
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      assert.equal(readRun("acme", "desk", run.id)!.summary, "closed as abandoned");
      assert.equal(attempts, 1, "no retry started for a run someone else ended");
    });
  });

  test(`[${where}] a run reconcile closed as abandoned stays closed: the driver that came back does not reopen it`, async () => {
    const ran: string[] = [];
    let runId = "";
    const fake: Fake = async (args) => {
      ran.push(agentOf(args)!);
      if (agentOf(args) === "a") {
        endElsewhere(runId, (r) => {
          r.status = "failed";
          r.finishedAt = new Date().toISOString();
          r.steps[0].status = "failed";
          r.steps[0].events.push({ t: new Date().toISOString(), type: "error", text: "interrupted — closed by reconcile" });
          r.steps[1].status = "skipped";
        });
      }
      return { status: "completed", result: "late", costUsd: 0 };
    };
    await withFake(fake, onPort, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      runId = run.id;
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const after = readRun("acme", "desk", run.id)!;
      assert.equal(after.status, "failed");
      assert.deepEqual(after.steps.map((s) => s.status), ["failed", "skipped"]);
      assert.ok(after.steps[0].events.some((e) => e.text.includes("closed by reconcile")));
      assert.deepEqual(ran, ["a"]);
    });
  });

  test(`[${where}] a stop is still merged: the driver records its running step's end on the stopped run`, async () => {
    const ran: string[] = [];
    let runId = "";
    const fake: Fake = async (args) => {
      ran.push(agentOf(args)!);
      if (agentOf(args) === "a") {
        // What stopRun writes: failed, stopRequested, the rest skipped.
        endElsewhere(runId, (r) => {
          r.status = "failed";
          r.stopRequested = true;
          r.stoppedBy = "ana@example.com";
          r.steps[1].status = "skipped";
        });
      }
      return { status: "completed", result: "a's answer", costUsd: 0 };
    };
    await withFake(fake, onPort, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      runId = run.id;
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const after = readRun("acme", "desk", run.id)!;
      assert.equal(after.status, "failed");
      assert.equal(after.stopRequested, true);
      assert.equal(after.steps[0].status, "completed", "the driver's step outcome still lands on a stopped run");
      assert.equal(after.steps[0].result, "a's answer");
      assert.equal(after.steps[1].status, "skipped");
      assert.deepEqual(ran, ["a"]);
    });
  });

  test(`[${where}] a run the driver ends itself is saved through to its last write`, async () => {
    await withFake(async (args) => ({ status: "completed", result: `ok ${agentOf(args)}`, costUsd: 0 }), onPort, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const after = readRun("acme", "desk", run.id)!;
      assert.equal(after.status, "completed");
      assert.deepEqual(after.steps.map((s) => s.result), ["ok a", "ok b"]);
      assert.ok(after.summary, "the end's bookkeeping (summary) was saved after the run was already completed");
    });
  });
}

test("[files] the fenced write refuses an ended record and writes a live one", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fence-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk/runs"), { recursive: true });
    fs.writeFileSync(path.join(root, "acme/workspaces/desk/AGENTS.md"), "---\nname: desk\n---\n");
    const r = (status: RunRecord["status"], summary: string): RunRecord =>
      ({ id: "run-x", flow: "f", status, startedAt: "2026-12-22T00:00:00.000Z", finishedAt: null, summary, steps: [] }) as RunRecord;
    assert.equal(writeRun("acme", "desk", r("running", "new"), { unlessEnded: true }), true);
    assert.equal(writeRun("acme", "desk", r("running", "mine"), { unlessEnded: true }), true);
    assert.equal(writeRun("acme", "desk", r("completed", "B's")), true);
    assert.equal(writeRun("acme", "desk", r("running", "stale"), { unlessEnded: true }), false);
    assert.equal(writeRun("acme", "desk", r("failed", "stale"), { unlessEnded: true }), false);
    assert.equal(readRun("acme", "desk", "run-x")!.summary, "B's");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Two live drivers on one run before either ends it (the claim fence, after
// #597's end fence). A holds the run's claim and is inside its first step;
// its claim goes stale, B claims the run and starts driving it. A's next
// save — the step's end — must be refused by the claim (the run has not
// ended, so the end fence lets it through), and A starts nothing more. B's
// record is the run's; B drives it to its end.
test("[records port] a driver whose claim was taken over while the run is live writes nothing more and starts no further step", async () => {
  const port = fakeRecords();
  ports.push(port);
  const calls: string[] = [];
  let runId = "";
  let driveB: Promise<void> | null = null;
  let bArrived!: () => void;
  const bHere = new Promise<void>((r) => (bArrived = r));
  let releaseB!: () => void;
  const bGo = new Promise<void>((r) => (releaseB = r));
  let bStarted = false;
  let bReleased = false;
  const told: string[] = [];
  const fake: Fake = async (args) => {
    const agent = agentOf(args)!;
    if (calls.length === 0) {
      calls.push(`A:${agent}`);
      // A's claim went stale; B claimed the run and drives it from the record.
      port.holdClaim(runId, "B/2");
      driveB = driveRun("acme", "desk", readRun("acme", "desk", runId)!, null, [], { claim: "B/2", onSuperseded: () => told.push("B") });
      await bHere;
      return { status: "completed", result: `A's ${agent}`, costUsd: 0 };
    }
    if (!bStarted) {
      bStarted = true;
      calls.push(`B:${agent}`);
      bArrived();
      await bGo;
      return { status: "completed", result: `B's ${agent}`, costUsd: 0 };
    }
    const who = bReleased ? "B" : "A";
    calls.push(`${who}:${agent}`);
    return { status: "completed", result: `${who}'s ${agent}`, costUsd: 0 };
  };
  try {
    await withFake(fake, true, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      runId = run.id;
      port.holdClaim(runId, "A/1");
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { claim: "A/1", onSuperseded: () => told.push("A") });
      // A is done; B is still inside its first step.
      assert.deepEqual(calls, ["A:a", "B:a"], "A started no further step");
      assert.deepEqual(told, ["A"], "A's caller is told it was superseded (its end-of-run work is not its own)");
      const mid = readRun("acme", "desk", run.id)!;
      assert.equal(mid.status, "running");
      assert.notEqual(mid.steps[0].result, "A's a", "A's step end was not written over B's live record");
      bReleased = true;
      releaseB();
      await driveB;
      const after = readRun("acme", "desk", run.id)!;
      assert.equal(after.status, "completed");
      assert.deepEqual(after.steps.map((s) => s.result), ["B's a", "B's b"]);
      assert.deepEqual(calls, ["A:a", "B:a", "B:b"]);
      assert.deepEqual(told, ["A"], "B, the holder, was never superseded");
    });
  } finally {
    ports.pop();
  }
});

// A stop deletes the claim's queue row, so after one every claimed save is
// refused, the holder's and a stale drive's alike (independent review,
// 23 Dec 2026). A's claim was taken by B, B drives the run, a person stops
// it; A's step then ends. Before the fix A's save fell back to an unfenced
// write on the stopped run (its step's result over B's) and A was never
// superseded, so its worker ran the after-run work (notices, chained flows)
// as B's did. Now the record's driverClaim says the run was B's: A is
// superseded and writes nothing; B, the holder, records its step's end.
test("[records port] a stop after a takeover: the stale driver is superseded, the holder records its step's end", async () => {
  const port = fakeRecords();
  ports.push(port);
  let runId = "";
  let driveB: Promise<void> | null = null;
  let bArrived!: () => void;
  const bHere = new Promise<void>((r) => (bArrived = r));
  let releaseB!: () => void;
  const bGo = new Promise<void>((r) => (releaseB = r));
  let calls = 0;
  const told: string[] = [];
  const execArgs: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    const agent = agentOf(args)!;
    calls++;
    execArgs.push(args);
    if (calls === 1) {
      port.holdClaim(runId, "B/2");
      driveB = driveRun("acme", "desk", readRun("acme", "desk", runId)!, null, [], { claim: "B/2", onSuperseded: () => told.push("B") });
      await bHere;
      // A person stops the run (stopRun's record), and the stop's settle
      // deletes the queue row: nobody holds the claim any more.
      endElsewhere(runId, (r) => {
        r.status = "failed";
        r.stopRequested = true;
        r.stoppedBy = "ana@example.com";
        r.steps[1].status = "skipped";
      });
      port.holdClaim(runId, null);
      return { status: "completed", result: `A's ${agent}`, costUsd: 0 };
    }
    bArrived();
    await bGo;
    return { status: "completed", result: `B's ${agent}`, costUsd: 0 };
  };
  try {
    await withFake(fake, true, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      runId = run.id;
      port.holdClaim(runId, "A/1");
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { claim: "A/1", onSuperseded: () => told.push("A") });
      assert.deepEqual(told, ["A"], "A, whose claim was taken, is superseded: its after-run work is not its own");
      const mid = readRun("acme", "desk", run.id)!;
      assert.equal(mid.stopRequested, true);
      assert.notEqual(mid.steps[0].result, "A's a", "A wrote nothing over the stopped run");
      // The executor is told, so it lets go of the sandbox B re-attached to (no copy-back, nothing deleted).
      assert.equal(execArgs[0].superseded?.(), true, "A's executor hears its drive was superseded");
      assert.equal(execArgs[1].superseded?.(), false, "B's does not");
      releaseB();
      await driveB;
      const after = readRun("acme", "desk", run.id)!;
      assert.equal(after.status, "failed");
      assert.equal(after.steps[0].status, "completed");
      assert.equal(after.steps[0].result, "B's a", "the holder's step end lands on the stopped run");
      assert.equal(after.steps[1].status, "skipped");
      assert.equal(calls, 2, "no further step started");
      assert.deepEqual(told, ["A"], "B was never superseded");
    });
  } finally {
    ports.pop();
  }
});

test("[records port] a stop on a run its claim's holder drives: the holder still records its step's end", async () => {
  const port = fakeRecords();
  ports.push(port);
  let runId = "";
  const told: string[] = [];
  const fake: Fake = async (args) => {
    endElsewhere(runId, (r) => {
      r.status = "failed";
      r.stopRequested = true;
      r.steps[1].status = "skipped";
    });
    port.holdClaim(runId, null);
    return { status: "completed", result: `A's ${agentOf(args)}`, costUsd: 0 };
  };
  try {
    await withFake(fake, true, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      runId = run.id;
      port.holdClaim(runId, "A/1");
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { claim: "A/1", onSuperseded: () => told.push("A") });
      const after = readRun("acme", "desk", run.id)!;
      assert.equal(after.status, "failed");
      assert.equal(after.steps[0].result, "A's a");
      assert.equal(after.steps[1].status, "skipped");
      assert.deepEqual(told, [], "the holder is not superseded by a stop");
    });
  } finally {
    ports.pop();
  }
});

// The executor's view of the fences (independent review, 23 Dec 2026). A
// drive whose claim went stale learns it only at a save, and a step can end
// with no event since: the executor asks (stillDriving, a fenced save now)
// before it copies anything back. And it is told why (supersededBy): on a
// takeover the new driver may re-attach to the sandbox, so it is let go; on
// a run ended elsewhere nobody takes the sandbox over, so it is destroyed.
test("[records port] the executor's probe finds a takeover with no event since, and is told it was a takeover", async () => {
  const port = fakeRecords();
  ports.push(port);
  const seen: unknown[] = [];
  let runId = "";
  const fake: Fake = async (args) => {
    if (agentOf(args) === "a") {
      seen.push(args.supersededBy?.() ?? null, args.stillDriving?.());
      port.holdClaim(runId, "B/2");
      seen.push(args.superseded?.(), args.stillDriving?.(), args.superseded?.(), args.supersededBy?.());
    }
    return { status: "completed", result: `A's ${agentOf(args)}`, costUsd: 0 };
  };
  try {
    await withFake(fake, true, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      runId = run.id;
      port.holdClaim(runId, "A/1");
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { claim: "A/1" });
      assert.deepEqual(seen, [null, true, false, false, true, "takeover"]);
    });
  } finally {
    ports.pop();
  }
});

for (const onPort of [false, true]) {
  test(`[${onPort ? "records port" : "files"}] the executor's probe finds a run ended elsewhere, and is told it ended`, async () => {
    const seen: unknown[] = [];
    let runId = "";
    const fake: Fake = async (args) => {
      if (agentOf(args) === "a") {
        endElsewhere(runId, (r) => {
          r.status = "failed";
          r.finishedAt = new Date().toISOString();
          r.summary = "closed as abandoned";
        });
        seen.push(args.stillDriving?.(), args.supersededBy?.());
      }
      return { status: "completed", result: `A's ${agentOf(args)}`, costUsd: 0 };
    };
    await withFake(fake, onPort, async () => {
      const run = createFlowRun("acme", "desk", twoGroups(), "f", "running");
      runId = run.id;
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      assert.deepEqual(seen, [false, "ended"]);
      assert.equal(readRun("acme", "desk", run.id)!.summary, "closed as abandoned");
    });
  });
}
