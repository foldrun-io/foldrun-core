// A snapshot run (Part B3): the folder rides on the run record, only an
// executor that says it can hold one runs it, and what comes back from the
// sandbox is the agent's outputs/ alone.
//
//   node --test tests/snapshot-run.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyContainerChanges, type RunInContainerArgs, type ContainerStepOutcome } from "../src/run-container.ts";
import { createFlowRun, driveRun } from "../src/runner.ts";
import { readRun, writeRun } from "../src/store.ts";
import { localRunOutputStore, setRunOutputsBackend } from "../src/run-outputs.ts";
import { fsBlobStore } from "../src/blob-store.ts";
import { registerPlatform, platform, type IsolatedStepRunner } from "../src/platform.ts";

const SNAP = "a".repeat(64);

test("keepOnly: only that folder comes back — the snapshot and anything copied elsewhere stay in the sandbox", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-keeponly-"));
  const host = path.join(base, "host");
  const out = path.join(base, "out");
  const handed = path.join(base, "in");
  for (const d of [host, out, handed]) fs.mkdirSync(d, { recursive: true });
  const put = (root: string, rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  put(out, "agents/coder/outputs/notes.md", "kept");
  put(out, "agents/coder/snapshot/src/x.ts", "the user's code, changed");
  put(out, "state/copied.ts", "the user's code, copied out");
  put(out, "agents/coder/memory/m.md", "what it learned about the code");
  put(out, "agents/other/outputs/y.md", "another agent's folder");
  const applied = applyContainerChanges(host, out, handed, undefined, undefined, { keepOnly: "agents/coder/outputs/" });
  assert.deepEqual(applied.map((p) => p.replaceAll("\\", "/")), ["agents/coder/outputs/notes.md"]);
  assert.equal(fs.existsSync(path.join(host, "state/copied.ts")), false);
  assert.equal(fs.existsSync(path.join(host, "agents/coder/snapshot")), false);
  fs.rmSync(base, { recursive: true, force: true });
});

async function withWorkspace(iso: string | undefined, runners: Record<string, IsolatedStepRunner>, fn: (ws: string) => Promise<void>, holds: string[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-snaprun-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  const prevIso = platform.isolation;
  const prevHolds = platform.holdsSnapshot;
  process.env.FOLDRUN_DATA = root;
  if (iso) process.env.FOLDRUN_RUN_ISOLATION = iso;
  else delete process.env.FOLDRUN_RUN_ISOLATION;
  registerPlatform({ isolation: runners, holdsSnapshot: (i) => holds.includes(i) });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/coder"), { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/coder/agent.md"), "---\nname: coder\ndescription: codes\n---\n\nCode.\n");
    await fn(ws);
  } finally {
    registerPlatform({ isolation: prevIso, holdsSnapshot: prevHolds });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const go = async () => {
  const run = createFlowRun("acme", "desk", [{ agent: "coder", instruction: "fix it", group: 1, optional: false }], "adhoc:coder", "running", [], null, {}, undefined, SNAP);
  assert.deepEqual(run.snapshot, { id: SNAP }, "on the record from the start");
  await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
  return readRun("acme", "desk", run.id)!;
};

test("a supporting executor gets the snapshot id, and the step is told where the folder is", async () => {
  let seen: RunInContainerArgs | null = null;
  const able: IsolatedStepRunner = async (args: RunInContainerArgs): Promise<ContainerStepOutcome> => {
    seen = args;
    return { status: "completed", result: "done", costUsd: 0, applied: [] };
  };
  await withWorkspace("able", { able }, async () => {
    const done = await go();
    assert.equal(done.status, "completed", JSON.stringify(done.steps[0]));
    assert.deepEqual(seen!.snapshot, { id: SNAP });
    assert.match(seen!.input.prompt, /snapshot\//);
  }, ["able"]);
});

test("an executor that cannot hold one, and a step with no sandbox, fail before anything runs", async () => {
  let ran = false;
  const unable: IsolatedStepRunner = async () => {
    ran = true;
    return { status: "completed", result: "done", costUsd: 0, applied: [] };
  };
  await withWorkspace("unable", { unable }, async () => {
    const done = await go();
    assert.equal(done.status, "failed");
    assert.equal(ran, false, "the sandbox was never started");
    assert.match(JSON.stringify(done.steps[0]), /cannot hold one/);
  });
  await withWorkspace(undefined, {}, async () => {
    const done = await go();
    assert.equal(done.status, "failed", "in-process: the step would work in the real workspace folder");
    assert.match(JSON.stringify(done.steps[0]), /cannot hold one/);
  });
});

test("FOL-496: a snapshot run never clears, reads or archives the project's shared agents/<agent>/outputs/", async () => {
  // A decoy in the shared folder stands for another run of the same agent:
  // it must survive this run's start, and never become this run's outputs.
  const able: IsolatedStepRunner = async (args: RunInContainerArgs): Promise<ContainerStepOutcome> => {
    fs.writeFileSync(path.join(args.workspaceRoot, "agents/coder/outputs/snapshot.patch"), "another job's patch\n");
    return { status: "completed", result: "done", costUsd: 0, applied: [] };
  };
  await withWorkspace("able", { able }, async (ws) => {
    const shared = path.join(ws, "agents/coder/outputs");
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, "theirs.md"), "an ordinary run's, not archived yet\n");
    const done = await go();
    assert.equal(done.status, "completed", JSON.stringify(done.steps[0]));
    assert.equal(fs.readFileSync(path.join(shared, "theirs.md"), "utf8"), "an ordinary run's, not archived yet\n", "not cleared at the start");
    assert.equal(fs.existsSync(path.join(ws, "runs", done.id, "outputs", "coder")), false, "the shared folder is not archived as this run's");
  }, ["able"]);
});

test("FOL-496: a snapshot step offers no sandbox: own sub-agent, and a snapshot run of more than one step runs nothing", async () => {
  let seen: RunInContainerArgs | null = null;
  const able: IsolatedStepRunner = async (args: RunInContainerArgs): Promise<ContainerStepOutcome> => {
    seen = args;
    return { status: "completed", result: "done", costUsd: 0, applied: [] };
  };
  await withWorkspace("able", { able }, async (ws) => {
    fs.writeFileSync(path.join(ws, "agents/coder/agent.md"), "---\nname: coder\ndescription: codes\nsubagents: [helper]\n---\n\nCode.\n");
    fs.mkdirSync(path.join(ws, "agents/helper"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents/helper/agent.md"), "---\nname: helper\ndescription: helps\nsandbox: own\n---\n\nHelp.\n");
    const done = await go();
    assert.equal(done.status, "completed", JSON.stringify(done.steps[0]));
    assert.equal((seen!.input as { delegates?: unknown }).delegates, undefined, "no job is handed out of a snapshot step");
    // Offered, the helper is named in the trail (as offered, or as not
    // offered for want of a door); cut, it is never considered.
    assert.ok(!done.steps[0].events.some((e) => /helper/.test(e.text)), JSON.stringify(done.steps[0].events.map((e) => e.text)));
    assert.ok(done.steps[0].events.some((e) => /runs alone: its sandbox: own sub-agents are not offered/.test(e.text)));
    seen = null;
    const two = createFlowRun("acme", "desk", [{ agent: "coder", instruction: "a", group: 1, optional: false }, { agent: "helper", instruction: "b", group: 2, optional: false }], "adhoc:coder", "running", [], null, {}, undefined, SNAP);
    await driveRun("acme", "desk", readRun("acme", "desk", two.id)!);
    const after = readRun("acme", "desk", two.id)!;
    assert.equal(after.status, "failed");
    assert.match(JSON.stringify(after.steps[0]), /calls one agent: this one calls more/);
    assert.equal(seen, null, "nothing was run");
  }, ["able"]);
});

test("FOL-496: a fresh attempt of a snapshot step drops what an earlier one kept, before anything can fail; a re-attach keeps it", async () => {
  await withWorkspace("able", {
    able: async (args: RunInContainerArgs): Promise<ContainerStepOutcome> => {
      const kept = path.join(args.workspaceRoot, "runs", args.runId!, "outputs", "coder");
      assert.equal(fs.existsSync(kept), false, "the earlier attempt's patch is gone when this one starts");
      return { status: "failed", result: null, costUsd: 0, reason: "the model supply refused" };
    },
  }, async (ws) => {
    const run = createFlowRun("acme", "desk", [{ agent: "coder", instruction: "fix it", group: 1, optional: false }], "adhoc:coder", "running", [], null, {}, undefined, SNAP);
    const kept = path.join(ws, "runs", run.id, "outputs", "coder");
    fs.mkdirSync(kept, { recursive: true });
    fs.writeFileSync(path.join(kept, "snapshot.patch"), "an earlier attempt's\n");
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    assert.equal(readRun("acme", "desk", run.id)!.status, "failed");
    assert.equal(fs.existsSync(kept), false, "a failed fresh attempt leaves no patch from before it");
  }, ["able"]);
});

test("FOL-496: a re-attach to a snapshot step's held sandbox is the same attempt: what it kept stays", async () => {
  let resumed: unknown = undefined;
  await withWorkspace("able", {
    able: async (args: RunInContainerArgs): Promise<ContainerStepOutcome> => {
      resumed = args.resume;
      assert.ok(fs.existsSync(path.join(args.workspaceRoot, "runs", args.runId!, "outputs", "coder", "snapshot.patch")), "not dropped on a re-attach");
      return { status: "completed", result: "done", costUsd: 0, applied: [] };
    },
  }, async (ws) => {
    const run = createFlowRun("acme", "desk", [{ agent: "coder", instruction: "fix it", group: 1, optional: false }], "adhoc:coder", "running", [], null, {}, undefined, SNAP);
    const kept = path.join(ws, "runs", run.id, "outputs", "coder");
    fs.mkdirSync(kept, { recursive: true });
    fs.writeFileSync(path.join(kept, "snapshot.patch"), "this attempt's\n");
    const rec = readRun("acme", "desk", run.id)!;
    rec.steps[0].status = "running";
    rec.steps[0].attempts = 1;
    rec.steps[0].sandbox = { kind: "able", ref: "foldrun-run-held", consumed: 0, since: new Date().toISOString() };
    writeRun("acme", "desk", rec);
    const prevResumable = platform.sandboxResumable;
    registerPlatform({ sandboxResumable: (k) => k === "able" });
    try {
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    } finally {
      registerPlatform({ sandboxResumable: prevResumable });
    }
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed", JSON.stringify(done.steps[0].events.slice(-3)));
    assert.ok(resumed, "it was a re-attach");
    assert.equal(fs.readFileSync(path.join(kept, "snapshot.patch"), "utf8"), "this attempt's\n");
  }, ["able"]);
});

test("FOL-496: what the store would not keep of a snapshot step's outputs is noted on the run", async () => {
  const refusal = { agent: "coder", path: "big.bin", bytes: 9, reason: "file-cap" as const, limit: 1 };
  await withWorkspace("able", {
    able: async (): Promise<ContainerStepOutcome> => ({ status: "completed", result: "done", costUsd: 0, applied: [], outputsRefused: [refusal] }),
  }, async () => {
    const done = await go();
    assert.deepEqual(done.outputsRefused, [refusal]);
    assert.ok(done.steps[0].events.some((e) => e.type === "error" && /^outputs: .*big\.bin/.test(e.text)), JSON.stringify(done.steps[0].events.slice(-4)));
  }, ["able"]);
});

test("FOL-496: the local store drops one agent's record of a run and leaves the rest", async () => {
  const { localRunOutputStore } = await import("../src/run-outputs.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-dropagent-"));
  try {
    const store = localRunOutputStore(root);
    const rec = (agent: string, runId = "run-1") => ({ tenant: "acme", workspace: "desk", runId, agent, manifest: "m".repeat(64) as never, files: 1, bytes: 1, at: new Date().toISOString() });
    for (const r of [rec("coder"), rec("helper"), rec("coder", "run-2")]) await store.put(r);
    const gone = await store.drop({ tenant: "acme", workspace: "desk", runId: "run-1", agent: "coder" });
    assert.deepEqual(gone.map((r) => r.agent), ["coder"]);
    assert.deepEqual((await store.list("acme", "desk", "run-1")).map((r) => r.agent), ["helper"]);
    assert.deepEqual((await store.list("acme", "desk", "run-2")).map((r) => r.agent), ["coder"], "another run's record of the agent stays");
    await assert.rejects(store.drop({ tenant: "acme", agent: "coder" }), /needs its workspace and run/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("FOL-496/FOL-552: an agent named as its folder may be (_reviewer) runs on a sent folder; its earlier attempt is cleared from the store like any agent's", async () => {
  await withWorkspace("able", {
    able: async (): Promise<ContainerStepOutcome> => ({ status: "completed", result: "done", costUsd: 0, applied: [] }),
  }, async (ws) => {
    fs.mkdirSync(path.join(ws, "agents/_reviewer"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents/_reviewer/agent.md"), "---\nname: _reviewer\ndescription: reviews\n---\n\nReview.\n");
    const asked: (string | undefined)[] = [];
    setRunOutputsBackend({ blobs: fsBlobStore(path.join(ws, "..", "objects")), store: { ...localRunOutputStore(path.join(ws, "..", "records")), drop: async (scope) => { asked.push(scope.agent); return []; } }, enabled: () => true, fileMaxBytes: () => 0, runMaxBytes: () => 0 });
    try {
      const run = createFlowRun("acme", "desk", [{ agent: "_reviewer", instruction: "look", group: 1, optional: false }], "adhoc:_reviewer", "running", [], null, {}, undefined, SNAP);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const done = readRun("acme", "desk", run.id)!;
      assert.equal(done.status, "completed", JSON.stringify(done.steps[0].events.slice(-3)));
      assert.deepEqual(asked, ["_reviewer"], "the store keeps such a name now (FOL-552), so its earlier attempt is dropped there too");
    } finally {
      setRunOutputsBackend(null);
    }
  }, ["able"]);
});

test("FOL-496: a store that cannot clear the earlier attempt fails that attempt, before the sandbox; the retry runs", async () => {
  let runs = 0;
  await withWorkspace("able", {
    able: async (): Promise<ContainerStepOutcome> => {
      runs++;
      return { status: "completed", result: "done", costUsd: 0, applied: [] };
    },
  }, async (ws) => {
    let drops = 0;
    setRunOutputsBackend({ blobs: fsBlobStore(path.join(ws, "..", "objects")), store: { ...localRunOutputStore(path.join(ws, "..", "records")), drop: async () => { if (++drops === 1) throw new Error("store down"); return []; } }, enabled: () => true, fileMaxBytes: () => 0, runMaxBytes: () => 0 });
    try {
      const run = createFlowRun("acme", "desk", [{ agent: "coder", instruction: "fix it", group: 1, optional: false, retry: 1 }], "adhoc:coder", "running", [], null, {}, undefined, SNAP);
      await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
      const done = readRun("acme", "desk", run.id)!;
      assert.equal(done.status, "completed", JSON.stringify(done.steps[0].events.slice(-4)));
      assert.equal(done.steps[0].attempts, 2);
      assert.equal(runs, 1, "the failed clear started no sandbox");
      assert.ok(done.steps[0].events.some((e) => e.type === "error" && /could not be cleared, so nothing was run: store down/.test(e.text)));
    } finally {
      setRunOutputsBackend(null);
    }
  }, ["able"]);
});

test("FOL-496: what the store would not keep is the last go's: a retry that kept everything leaves none on the run", async () => {
  let go = 0;
  await withWorkspace("able", {
    able: async (): Promise<ContainerStepOutcome> =>
      ++go === 1
        ? { status: "failed", result: null, costUsd: 0, reason: "the patch could not be kept", outputsRefused: [{ agent: "coder", path: "snapshot.patch", bytes: 9, reason: "file-cap", limit: 1 }] }
        : { status: "completed", result: "done", costUsd: 0, applied: [] },
  }, async () => {
    const run = createFlowRun("acme", "desk", [{ agent: "coder", instruction: "fix it", group: 1, optional: false, retry: 1 }], "adhoc:coder", "running", [], null, {}, undefined, SNAP);
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "completed");
    assert.equal(done.outputsRefused, undefined);
    assert.equal(done.steps[0].outputsRefused, undefined);
  }, ["able"]);
});

test("FOL-496: the run's count of what was not kept includes what the step did not name", async () => {
  const many = Array.from({ length: 150 }, (_, i) => ({ agent: "coder", path: `f${i}`, bytes: 9, reason: "file-cap" as const, limit: 1 }));
  await withWorkspace("able", {
    able: async (): Promise<ContainerStepOutcome> => ({ status: "completed", result: "done", costUsd: 0, applied: [], outputsRefused: many }),
  }, async () => {
    const done = await go();
    assert.equal(done.steps[0].outputsRefused?.length, 100);
    assert.equal(done.outputsRefusedCount, 150);
    assert.ok(done.steps[0].events.some((e) => /^outputs: 130 more files were not kept/.test(e.text)), JSON.stringify(done.steps[0].events.map((e) => e.text).slice(-3)));
  }, ["able"]);
});
