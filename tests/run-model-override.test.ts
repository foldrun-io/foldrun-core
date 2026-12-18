// The flow's model override is the run's, kept on its record (FOL-729): a job
// lined up again (boot recovery, a stranded start, a resume after a gate)
// carries no override of its own, and the run was then driven on each
// agent's default instead of the flow's `model:`.
//
//   node --test tests/run-model-override.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { platform } from "../src/platform.ts";
import { waitForRun } from "../src/runner.ts";

test("a run made with a model override keeps it, and a drive given none uses the record's (FOL-729)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-model-override-"));
  const prevData = process.env.FOLDRUN_DATA;
  const prevStub = process.env.FOLDRUN_STUB_STEP;
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_STUB_STEP = "1";
  try {
    const { createFlowRun, driveRun } = await import("../src/runner.ts");
    const { readRun, writeRun } = await import("../src/store.ts");
    const ws = path.join(root, "acme", "workspaces", "desk");
    fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), "---\nname: a\n---\n\nA.\n");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    const steps = [{ agent: "a", instruction: "go", group: 1, optional: false }];
    const made = createFlowRun("acme", "desk", steps, "f", "queued", [], null, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "max");
    assert.equal(readRun("acme", "desk", made.id)!.modelOverride, "max", "on the record from its first write");
    made.status = "running";
    writeRun("acme", "desk", made);
    // As a recovered job drives it: no override of its own.
    await driveRun("acme", "desk", readRun("acme", "desk", made.id)!, undefined, []);
    const said = readRun("acme", "desk", made.id)!.steps[0]!.events.map((e) => e.text);
    assert.ok(said.includes("stub model override: max"), JSON.stringify(said));
    // None asked: none recorded, none used.
    const plain = createFlowRun("acme", "desk", steps, "f", "running", [], null, {});
    assert.equal("modelOverride" in readRun("acme", "desk", plain.id)!, false);
    await driveRun("acme", "desk", plain, null, []);
    const first = readRun("acme", "desk", plain.id)!.steps[0]!;
    assert.ok(!first.events.some((e) => e.text.startsWith("stub model override")));
    assert.equal(first.modelSource, "default");
    assert.equal(first.effortSource, "default");
  } finally {
    if (prevData === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prevData;
    if (prevStub === undefined) delete process.env.FOLDRUN_STUB_STEP;
    else process.env.FOLDRUN_STUB_STEP = prevStub;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("startFlowRun keeps its model override on the record, so a resume after a restart drives with it (FOL-729, Codex r1)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-model-override-start-"));
  const prevData = process.env.FOLDRUN_DATA;
  const prevStub = process.env.FOLDRUN_STUB_STEP;
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_STUB_STEP = "1";
  try {
    const { startFlowRun } = await import("../src/runner.ts");
    const { readRun } = await import("../src/store.ts");
    const ws = path.join(root, "acme", "workspaces", "desk");
    fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), "---\nname: a\n---\n\nA.\n");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    const run = startFlowRun("acme", "desk", [{ agent: "a", instruction: "go", group: 1, optional: false }], "f", "max");
    assert.equal(readRun("acme", "desk", run.id)!.modelOverride, "max");
  } finally {
    if (prevData === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prevData;
    if (prevStub === undefined) delete process.env.FOLDRUN_STUB_STEP;
    else process.env.FOLDRUN_STUB_STEP = prevStub;
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("local enqueue inherits the flow model when the override is omitted and honors explicit null", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-local-enqueue-"));
  const prevData = process.env.FOLDRUN_DATA;
  const prevStub = process.env.FOLDRUN_STUB_STEP;
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_STUB_STEP = "1";
  t.after(() => {
    if (prevData === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prevData;
    if (prevStub === undefined) delete process.env.FOLDRUN_STUB_STEP;
    else process.env.FOLDRUN_STUB_STEP = prevStub;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ws = path.join(root, "acme/workspaces/desk");
  fs.mkdirSync(path.join(ws, "agents/a"), { recursive: true });
  fs.mkdirSync(path.join(ws, "flows"));
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/a/agent.md"), "---\nname: a\n---\n\nA.\n");
  fs.writeFileSync(path.join(ws, "flows/f.md"), "---\nname: f\nmodel: opus\n---\n\n1. [[a]] — go\n");
  const steps = [{ agent: "a", instruction: "go", group: 1, optional: false }];

  const inherited = await platform.enqueueFlowRun("acme", "desk", steps, "f");
  const explicitNull = await platform.enqueueFlowRun("acme", "desk", steps, "f", null);
  const [flowDefault, runtimeDefault] = await Promise.all([inherited, explicitNull].map(({ id }) => waitForRun("acme", "desk", id, 20_000)));
  assert.equal(flowDefault.run?.status, "completed");
  assert.equal(flowDefault.run.modelOverride, "opus");
  assert.equal(flowDefault.run.steps[0].modelSource, "flow");
  assert.equal(runtimeDefault.run?.status, "completed");
  assert.equal(runtimeDefault.run.modelOverride, null);
  assert.equal(runtimeDefault.run.steps[0].modelSource, "default");
});

test("non-string and blank agent models inherit the flow model", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-agent-model-"));
  const prevData = process.env.FOLDRUN_DATA;
  const prevStub = process.env.FOLDRUN_STUB_STEP;
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_STUB_STEP = "1";
  t.after(() => {
    if (prevData === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prevData;
    if (prevStub === undefined) delete process.env.FOLDRUN_STUB_STEP;
    else process.env.FOLDRUN_STUB_STEP = prevStub;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ws = path.join(root, "acme/workspaces/desk");
  const models = { numeric: "42", boolean: "false", blank: "' '", quoted: "'42'" };
  for (const [name, model] of Object.entries(models)) {
    fs.mkdirSync(path.join(ws, "agents", name), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", name, "agent.md"), `---\nname: ${name}\nmodel: ${model}\n---\n\nGo.\n`);
  }
  const steps = Object.keys(models).map((agent, i) => ({ agent, instruction: "go", group: i + 1, optional: false }));
  const { id } = await platform.enqueueFlowRun("acme", "desk", steps, "f", "opus");
  const { run } = await waitForRun("acme", "desk", id, 20_000);

  assert.equal(run?.status, "completed");
  assert.deepEqual(run.steps.map(({ model, modelSource }) => [model, modelSource]), [
    ["opus", "flow"], ["opus", "flow"], ["opus", "flow"], ["42", "agent"],
  ]);
});

test("model and effort use the nearest setting independently, through project and team defaults", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-model-defaults-"));
  const prevData = process.env.FOLDRUN_DATA;
  const prevStub = process.env.FOLDRUN_STUB_STEP;
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_STUB_STEP = "1";
  t.after(() => {
    if (prevData === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prevData;
    if (prevStub === undefined) delete process.env.FOLDRUN_STUB_STEP;
    else process.env.FOLDRUN_STUB_STEP = prevStub;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const team = path.join(root, "acme");
  const project = path.join(team, "workspaces/desk");
  fs.mkdirSync(path.join(project, "agents/a"), { recursive: true });
  fs.mkdirSync(path.join(project, "flows"));
  const write = (file: string, settings: string, body = "") =>
    fs.writeFileSync(file, `---\n${settings}\n---\n\n${body}\n`);
  const steps = [{ agent: "a", instruction: "go", group: 1, optional: false }];
  const runStep = async () => {
    const { id } = await platform.enqueueFlowRun("acme", "desk", steps, "f");
    const { run } = await waitForRun("acme", "desk", id, 20_000);
    assert.equal(run?.status, "completed");
    const { model, modelSource, requestedEffort, effortSource } = run.steps[0]!;
    return [model, modelSource, requestedEffort, effortSource];
  };
  const agent = path.join(project, "agents/a/agent.md");
  const flow = path.join(project, "flows/f.md");
  write(path.join(team, "AGENTS.md"), "model: fable\neffort: high");
  write(path.join(project, "AGENTS.md"), "model: haiku\neffort: medium");
  write(flow, "name: f\nmodel: sonnet\neffort: low", "1. [[a]] — go");
  write(agent, "name: a\nmodel: opus\neffort: max", "Go.");
  assert.deepEqual(await runStep(), ["opus", "agent", "max", "agent"]);

  write(agent, "name: a\neffort: max", "Go.");
  assert.deepEqual(await runStep(), ["sonnet", "flow", "max", "agent"]);
  write(agent, "name: a", "Go.");
  assert.deepEqual(await runStep(), ["sonnet", "flow", "low", "flow"]);

  write(flow, "name: f", "1. [[a]] — go");
  assert.deepEqual(await runStep(), ["haiku", "project", "medium", "project"]);

  write(path.join(project, "AGENTS.md"), "model: ' '\neffort: null");
  assert.deepEqual(await runStep(), ["fable", "team", "high", "team"]);
  fs.unlinkSync(path.join(team, "AGENTS.md"));
  assert.deepEqual(await runStep(), ["sonnet", "default", undefined, "default"]);
});
