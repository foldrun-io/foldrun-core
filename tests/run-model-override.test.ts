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
    assert.ok(!readRun("acme", "desk", plain.id)!.steps[0]!.events.some((e) => e.text.startsWith("stub model override")));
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
