// FOL-703: a worker refuses a run feature it does not know. A record built
// with allowedHosts says it needs "run-hosts"; a run that needs a feature the
// worker's release does not hold (RunRecord.needs) fails before any step
// starts — no sandbox, no lease — instead of running as if the field were
// not there.
//
//   node --test tests/run-needs.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFlowRun, driveRun, waitForRun, unknownRunNeeds, runNeedsOf, RUN_FEATURES } from "../src/runner.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import { readRun, writeRun, type FlowStep } from "../src/store.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";

test("unknownRunNeeds: none, known, unknown, unreadable", () => {
  assert.deepEqual(unknownRunNeeds({}), []);
  assert.deepEqual(unknownRunNeeds({ needs: [] }), []);
  assert.deepEqual(unknownRunNeeds({ needs: ["run-hosts"] }), []);
  assert.ok(RUN_FEATURES.has("run-hosts"));
  assert.deepEqual(unknownRunNeeds({ needs: ["run-hosts", "hosts-v2"] }), ["hosts-v2"]);
  assert.deepEqual(unknownRunNeeds({ needs: "run-hosts" as unknown as string[] }), ["(unreadable)"], "not a list is not 'none'");
  assert.deepEqual(unknownRunNeeds({ needs: [7 as unknown as string] }), ["(unreadable)"]);
  assert.deepEqual(unknownRunNeeds({ needs: ["run-hosts"] }, new Set()), ["run-hosts"], "a worker that does not know run-hosts refuses a held run");
});

async function drive(opts: { allowedHosts?: string[]; needs?: unknown; running?: boolean; reattach?: boolean; driven?: boolean; outputs?: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-needs-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, key: process.env.ANTHROPIC_API_KEY };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  process.env.ANTHROPIC_API_KEY ??= "sk-ant-api03-test-key-0000000000";
  const before = { isolation: platform.isolation, holds: platform.holdsRunHosts, egress: platform.egress, walls: platform.wallsRestricted };
  let started = 0;
  const killed: string[] = [];
  const beforeKill = platform.killRunSandboxes;
  registerPlatform({
    isolation: { fake: async (_args: RunInContainerArgs): Promise<ContainerStepOutcome> => { started++; return { status: "completed", result: "ok", costUsd: 0 }; } },
    killRunSandboxes: (id: string) => { killed.push(id); },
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
    const run = createFlowRun("acme", "desk", steps, "f", "queued", [], null, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, opts.allowedHosts);
    if (opts.needs !== undefined) (run as { needs?: unknown }).needs = opts.needs;
    if (opts.running) {
      run.status = "running";
      run.steps[0]!.status = "running";
    }
    if (opts.reattach) {
      // A driver that died after it set a step back to pending to re-attach.
      run.status = "running";
      run.steps[0]!.sandbox = { kind: "k8s", ref: "pod-x", consumed: 3, since: new Date().toISOString() };
    }
    if (opts.driven) run.drivenAt = new Date().toISOString();
    if (opts.needs !== undefined || opts.running || opts.reattach || opts.driven) writeRun("acme", "desk", run);
    // Another run's work in the agent's shared outputs/ folder.
    if (opts.outputs) {
      fs.mkdirSync(path.join(ws, "agents", "a", "outputs"), { recursive: true });
      fs.writeFileSync(path.join(ws, "agents", "a", "outputs", "other.txt"), "not this run's");
    }
    const stored = readRun("acme", "desk", run.id)!;
    void driveRun("acme", "desk", run, null, []);
    const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
    const events = done!.steps.flatMap((s) => s.events.map((e) => `${e.type}: ${e.text}`));
    await new Promise((r) => setTimeout(r, 200)); // the end's bookkeeping
    const archived = fs.existsSync(path.join(ws, "runs", run.id, "outputs", "a", "other.txt"));
    return { stored, done: done!, events, started, killed, archived };
  } finally {
    registerPlatform({ isolation: before.isolation, holdsRunHosts: before.holds, egress: before.egress, wallsRestricted: before.walls, killRunSandboxes: beforeKill });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["ANTHROPIC_API_KEY", prev.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a run started with allowedHosts says it needs run-hosts; [] too; none without a list", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-needs-b-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk/runs"), { recursive: true });
    const step: FlowStep = { agent: "a", instruction: "go", group: 1, optional: false };
    const mk = (hosts?: string[]) => createFlowRun("acme", "desk", [step], "f", "queued", [], null, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, hosts);
    const held = mk(["preview-42.example.com"]);
    assert.deepEqual(held.needs, ["run-hosts"]);
    assert.deepEqual(readRun("acme", "desk", held.id)!.needs, ["run-hosts"], "on the record from its first write");
    assert.deepEqual(mk([]).needs, ["run-hosts"], "[] is a list: held to no host");
    assert.equal(mk(undefined).needs, undefined);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("each new model setting requires worker support on the first write", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-model-needs-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const step: FlowStep = { agent: "a", instruction: "go", group: 1, optional: false };
    const check = (run: ReturnType<typeof createFlowRun>) => {
      const stored = readRun("acme", "desk", run.id)!;
      assert.deepEqual(stored.needs, ["model-settings"]);
      assert.deepEqual(unknownRunNeeds(stored, new Set(["run-hosts"])), ["model-settings"]);
      assert.deepEqual(unknownRunNeeds(stored), []);
      assert.deepEqual(runNeedsOf({ ...stored, needs: undefined, allowedHosts: [] }), ["model-settings", "run-hosts"]);
    };
    for (const settings of [
      { model: "haiku" }, { effort: "low" }, { retryModels: ["opus"] },
      { retryEffort: "high" }, { flowModel: "haiku" }, { flowEffort: "low" },
    ]) {
      check(createFlowRun("acme", "desk", [step, { ...step, ...settings }], "f", "queued"));
    }
    check(createFlowRun("acme", "desk", [step], "f", "queued", [], null, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "haiku"));
    check(createFlowRun("acme", "desk", [step], "f", "queued", [], null, { effortOverride: "low" }));

    const flows = path.join(root, "acme/workspaces/desk/flows");
    fs.mkdirSync(flows, { recursive: true });
    for (const setting of ["model: haiku", "effort: low"]) {
      fs.writeFileSync(path.join(flows, "f.md"), `---\n${setting}\n---\n1. [[a]] — go\n`);
      check(createFlowRun("acme", "desk", [step], "f", "queued"));
    }

    // A rerun can carry new settings from the current flow.
    const rerun = createFlowRun("acme", "desk", [step], "ad-hoc", "queued");
    writeRun("acme", "desk", { ...rerun, id: `${rerun.id}-rerun`, modelOverride: "haiku", needs: ["run-hosts"] });
    assert.deepEqual(readRun("acme", "desk", `${rerun.id}-rerun`)?.needs, ["model-settings", "run-hosts"]);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a run that needs a feature this worker does not know fails before any step starts", async () => {
  const r = await drive({ needs: ["hosts-v2"] });
  assert.equal(r.done.status, "failed");
  assert.equal(r.started, 0, "no sandbox was started");
  assert.equal(r.done.steps[0]!.status, "failed");
  assert.equal(r.done.steps[1]!.status, "skipped");
  assert.ok(r.events.some((e) => /^error: run refused before it started: it needs hosts-v2/.test(e)), r.events.join("\n"));
  assert.ok(r.done.finishedAt, "the run ended");
  assert.deepEqual(r.killed, [], "no sandbox to end: none was running");
  assert.equal(r.done.memoryWrites, undefined);
});

test("a refused run whose step a newer driver left running ends that step's sandbox (Codex r1)", async () => {
  const r = await drive({ needs: ["hosts-v2"], running: true });
  assert.equal(r.done.status, "failed");
  assert.equal(r.started, 0, "not resumed or started again");
  assert.equal(r.done.steps[0]!.status, "failed");
  assert.deepEqual(r.killed, [r.done.id]);
});

test("a refused run whose step was left pending to re-attach to its sandbox ends that sandbox too (Codex r2)", async () => {
  const r = await drive({ needs: ["hosts-v2"], reattach: true });
  assert.equal(r.done.status, "failed");
  assert.equal(r.started, 0);
  assert.equal(r.done.steps[0]!.status, "failed");
  assert.deepEqual(r.killed, [r.done.id]);
});

test("a refused run that was never driven archives nothing; one a newer driver took part way keeps the normal end (Codex r2, r3)", async () => {
  const fresh = await drive({ needs: ["hosts-v2"], outputs: true });
  assert.equal(fresh.done.status, "failed");
  assert.equal(fresh.archived, false, "another run's outputs are not claimed by a run that ran nothing");
  const taken = await drive({ needs: ["hosts-v2"], outputs: true, driven: true });
  assert.equal(taken.done.status, "failed");
  assert.equal(taken.archived, true);
});

test("runNeedsOf: a rerun keeps what its source needed and adds what it carries", () => {
  assert.deepEqual(runNeedsOf({}), []);
  assert.deepEqual(runNeedsOf({ allowedHosts: [] }), ["run-hosts"]);
  assert.deepEqual(runNeedsOf({ allowedHosts: ["a.example.com"], needs: ["run-hosts"] }), ["run-hosts"]);
  assert.deepEqual(runNeedsOf({ needs: ["zeta"] }), ["zeta"]);
});

test("an unreadable needs is refused, not read as none", async () => {
  const r = await drive({ needs: "hosts-v2" });
  assert.equal(r.done.status, "failed");
  assert.equal(r.started, 0);
});

test("a run that needs only what the worker knows runs; one with no needs runs as before", async () => {
  const plain = await drive({});
  assert.equal(plain.done.status, "completed", plain.events.join("\n"));
  assert.equal(plain.started, 2);
  const known = await drive({ needs: [] });
  assert.equal(known.done.status, "completed", known.events.join("\n"));
});

test("a file-only cap is required on the first queued record", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-file-cap-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  t.after(() => {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ws = path.join(root, "acme/workspaces/desk");
  const agentDir = path.join(ws, "agents/a");
  fs.mkdirSync(agentDir, { recursive: true });
  const step = { agent: "a", instruction: "go", group: 1, optional: false };
  for (const file of ["acme/AGENTS.md", "acme/workspaces/desk/project.md", "acme/workspaces/desk/agents/a/agent.md"]) {
    const capFile = path.join(root, file);
    fs.writeFileSync(capFile, "---\ntimeout: 20s\n---\n");
    const run = createFlowRun("acme", "desk", [step], "adhoc:a", "queued");
    const stored = readRun("acme", "desk", run.id)!;
    assert.equal(stored.runCaps, undefined);
    assert.deepEqual(unknownRunNeeds(stored, new Set(["run-hosts"])), ["tightened-caps"], file);
    fs.unlinkSync(capFile);
  }
});

test("the local runner rejects a compute override before making a record", () => {
  const step = { agent: "a", instruction: "go", group: 1, optional: false };
  assert.throws(() => createFlowRun("acme", "desk", [step], "adhoc:a", "running",
    [], null, { caps: { compute: { vcpu: 2 } } }), { code: "cap_override", cap: "compute" });
});
