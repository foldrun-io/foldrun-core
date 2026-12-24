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
  // FOLDRUN_WORKSPACE pins workspaceDir and accountDir to a real folder: clear it, or this test writes there.
  const previous = { data: process.env.FOLDRUN_DATA, ws: process.env.FOLDRUN_WORKSPACE };
  process.env.FOLDRUN_DATA = root;
  delete process.env.FOLDRUN_WORKSPACE;
  try {
    return fn();
  } finally {
    if (previous.data === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous.data;
    if (previous.ws !== undefined) process.env.FOLDRUN_WORKSPACE = previous.ws;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the step hooks that may ask: the agent's, the project's and the account's, and only those granted ask", () => {
  withData(() => {
    const ws = workspaceDir("t1", "desk");
    const acct = accountDir("t1");
    fs.mkdirSync(path.join(ws, "agents", "writer"), { recursive: true });
    fs.mkdirSync(path.join(ws, "agents", "reader"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "writer", "agent.md"), "---\nname: writer\nhooks: [deletes, notes, gate, edits]\n---\nWrites.\n");
    fs.writeFileSync(path.join(ws, "agents", "reader", "agent.md"), "---\nname: reader\n---\nReads.\n");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nhooks: [project-ask]\n---\n");
    fs.mkdirSync(acct, { recursive: true });
    fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [door, acct-ask]\n---\n");
    hook(ws, "deletes", "on: tool.before\ntool: Bash\ncan: [ask]");
    hook(ws, "notes", "on: tool.after");
    hook(ws, "gate", "on: tool.before");
    hook(ws, "edits", "on: tool.before\ntool: Edit|Write\ncan: [ask]");
    hook(ws, "project-ask", "on: tool.before\ncan: [ask]");
    hook(ws, "door", "on: run.before");
    hook(ws, "acct-ask", "on: tool.before\ntool: Write\ncan: [ask]");

    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    assert.deepEqual(askingStepHooks("t1", "desk", "writer").sort(byName), [
      { name: "acct-ask", on: "tool.before", bash: false },
      { name: "deletes", on: "tool.before", bash: true },
      { name: "edits", on: "tool.before", bash: false },
      { name: "project-ask", on: "tool.before", bash: true },
    ], "bash: false for a hook whose tool: cannot match a run: command");
    const shared = [{ name: "acct-ask", on: "tool.before", bash: false }, { name: "project-ask", on: "tool.before", bash: true }];
    assert.deepEqual(askingStepHooks("t1", "desk", "reader").sort(byName), shared, "the account's and the project's AGENTS.md hooks reach every agent");
    assert.deepEqual(askingStepHooks("t1", "desk", "nobody"), [], "no agent.md: the step fails before any hook runs");
    assert.deepEqual(askingStepHooks("t1", "desk", "../other/agents/writer"), [], "a path is not an agent name");
  });
});

test("a missing or broken hook refuses the step before any hook runs: nothing asks", () => {
  withData(() => {
    const ws = workspaceDir("t1", "desk");
    fs.mkdirSync(path.join(ws, "agents", "w"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "w", "agent.md"), "---\nhooks: [asks, gone]\n---\n");
    hook(ws, "asks", "on: tool.before\ncan: [ask]");
    assert.deepEqual(askingStepHooks("t1", "desk", "w"), []);
  });
});

test("an agent file that does not parse asks nothing here (check reports it)", () => {
  withData(() => {
    const ws = workspaceDir("t1", "desk");
    fs.mkdirSync(path.join(ws, "agents", "broken"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "broken", "agent.md"), "---\nhooks: [a\n  - : :\n---\n");
    hook(ws, "a", "on: tool.before\ncan: [ask]");
    assert.deepEqual(askingStepHooks("t1", "desk", "broken"), []);
  });
});
