// FOL-792: which of an agent's step hooks may hold a call for a person.
// The flow canvas marks those steps and `flow show` prints it; both read
// askingStepHooks, which resolves the hooks a step would run.
//
//   node --test tests/asking-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askingStepHooks } from "../src/runner.ts";
import { accountDir, workspaceDir } from "../src/store.ts";

function hook(root: string, name: string, front: string) {
  const dir = path.join(root, "hooks", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\n${front}\n---\n`);
  fs.writeFileSync(path.join(dir, "run.mjs"), `console.log("{}")`);
}

function withData<T>(fn: () => T): T {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-asking-hooks-")));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the step hooks that may ask: the agent's, the project's and the account's, and only tool.call ones granted ask", () => {
  withData(() => {
    const ws = workspaceDir("t1", "desk");
    const acct = accountDir("t1");
    fs.mkdirSync(path.join(ws, "agents", "writer"), { recursive: true });
    fs.mkdirSync(path.join(ws, "agents", "reader"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "writer", "agent.md"), "---\nname: writer\nhooks: [deletes, notes, gate]\n---\nWrites.\n");
    fs.writeFileSync(path.join(ws, "agents", "reader", "agent.md"), "---\nname: reader\n---\nReads.\n");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nhooks: [project-ask]\n---\n");
    fs.mkdirSync(acct, { recursive: true });
    fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [door]\n---\n");
    hook(ws, "deletes", "on: tool.call\ntool: Bash\ncan: [ask]");
    hook(ws, "notes", "on: tool.result");
    hook(ws, "gate", "on: tool.call");
    hook(ws, "project-ask", "on: tool.call\ncan: [ask]");
    hook(ws, "door", "on: start");

    assert.deepEqual(askingStepHooks("t1", "desk", "writer").sort(), ["deletes", "project-ask"]);
    assert.deepEqual(askingStepHooks("t1", "desk", "reader"), ["project-ask"], "AGENTS.md hooks reach every agent of the project");
    assert.deepEqual(askingStepHooks("t1", "desk", "nobody"), ["project-ask"], "an agent with no file still gets the project's");
  });
});

test("an agent file that does not parse asks nothing here (check reports it)", () => {
  withData(() => {
    const ws = workspaceDir("t1", "desk");
    fs.mkdirSync(path.join(ws, "agents", "broken"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "broken", "agent.md"), "---\nhooks: [a\n  - : :\n---\n");
    hook(ws, "a", "on: tool.call\ncan: [ask]");
    assert.deepEqual(askingStepHooks("t1", "desk", "broken"), []);
  });
});
