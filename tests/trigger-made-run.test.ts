// A trigger whose start failed after its run was made keeps the delivery
// handled: the rollback is told which run, so the gate does not release the
// claim for a second run (FOL-686, Codex r6).
//
//   node --test tests/trigger-made-run.test.ts

process.env.FOLDRUN_DATA ??= (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "made-run-"));
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerPlatform, resetPlatform } from "../src/platform.ts";
import { fireStorageTriggers } from "../src/triggers.ts";

const ws = path.join(process.env.FOLDRUN_DATA!, "acme", "workspaces", "desk");
fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
fs.writeFileSync(path.join(ws, "flows", "intake.md"), "---\nname: intake\ntrigger: storage\npath: inbox/\n---\n\n1. [[a]] — read it\n");

afterEach(() => resetPlatform());

for (const [label, err, runId] of [
  ["a failure after the run was made names it", Object.assign(new Error("queue write failed"), { madeRunId: "run-7" }), "run-7"],
  ["a failure before any run releases the claim", new Error("refused"), undefined],
  ["an overlap refusal's live run is not this start's", Object.assign(new Error("busy"), { runId: "run-live" }), undefined],
] as const) {
  test(label, async () => {
    const rollbacks: { runId?: string }[] = [];
    registerPlatform({
      admitTrigger: async () => ({ admit: true }),
      enqueueFlowRun: async () => {
        throw err;
      },
      rollbackTrigger: async (_t, _w, _f, opts) => {
        rollbacks.push(opts ?? {});
      },
    });
    await fireStorageTriggers("acme", "desk", ["inbox/a.txt"], "person:ana");
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].runId, runId);
  });
}
