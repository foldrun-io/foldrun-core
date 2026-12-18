// A team hook cannot be replaced by a project hook of the same name
// (settings-and-skills plan, row 4): every resolver refuses the clash.
//
//   node --test tests/team-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-teamhooks-"));
process.env.FOLDRUN_DATA = ROOT;
delete process.env.FOLDRUN_WORKSPACE;
const { resolveHooks } = await import("../src/hooks.ts");
const { stepHookOpts } = await import("../src/runner.ts");
const { resolveRunHooks } = await import("../src/start-hooks.ts");

function hookDir(root: string, name: string, on: string) {
  const dir = path.join(root, "hooks", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\non: ${on}\n---\n`);
  fs.writeFileSync(path.join(dir, "run.mjs"), "export default () => ({})");
}

test("resolveHooks: a team name the project also defines is an error; everything else as before", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "th-ws-"));
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "th-lib-"));
  try {
    hookDir(lib, "guard", "tool.before");
    hookDir(ws, "guard", "tool.before");
    hookDir(ws, "mine", "tool.before");
    hookDir(lib, "shared", "tool.before");
    // Not turned on by the team: the project's hook of the name wins, as it always did.
    const plain = resolveHooks({ workspaceRoot: ws, libraryRoot: lib, names: ["guard"] });
    assert.equal(plain.hooks[0]?.dir, path.join(ws, "hooks", "guard"));
    // Turned on by the team: the clash is refused, nothing runs in its place.
    const r = resolveHooks({ workspaceRoot: ws, libraryRoot: lib, names: ["guard", "mine", "shared"], teamNames: ["guard", "mine", "shared"] });
    assert.deepEqual(r.hooks.map((h) => h.name), ["mine", "shared"]);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0]!, /organization's AGENTS\.md turns on its own guard hook .* rename the project's hooks\/guard/);
    // A team name only the project has still resolves to the project's.
    assert.equal(r.hooks.find((h) => h.name === "mine")?.dir, path.join(ws, "hooks", "mine"));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(lib, { recursive: true, force: true });
  }
});

test("the runner and the start door pass the team's names, so the sandbox refuses the same clash", () => {
  const acct = path.join(ROOT, "acme");
  const ws = path.join(acct, "workspaces", "desk");
  fs.mkdirSync(path.join(ws, "agents", "worker"), { recursive: true });
  fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [guard, gate]\n---\n");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nhooks: [local]\n---\n");
  hookDir(path.join(acct, "library"), "guard", "tool.before");
  hookDir(ws, "guard", "tool.before");
  hookDir(path.join(acct, "library"), "gate", "run.before");
  hookDir(ws, "gate", "run.before");
  hookDir(ws, "local", "tool.before");
  try {
    const { opts } = stepHookOpts(path.join(ws, "agents", "worker"), "acme", {}, false, { run_id: null, step: null, agent: "worker", workspace: "desk" });
    // gate cannot be read as a start hook while it is shadowed, so it stays and the step refuses it.
    assert.deepEqual(opts.hookNames, ["guard", "gate", "local"]);
    assert.deepEqual(opts.teamHookNames, ["guard", "gate"], "carried to the executor, which resolves again in the sandbox");
    // What the executor does with them (step-exec resolves the same way).
    const inSandbox = resolveHooks({ workspaceRoot: ws, libraryRoot: path.join(acct, "library"), names: opts.hookNames!, teamNames: opts.teamHookNames });
    assert.equal(inSandbox.errors.length, 2);
    // The start door refuses a shadowed team start hook too.
    const start = resolveRunHooks({ tenant: "acme", workspace: "desk", on: "run.before" });
    assert.ok(start.problems.some((p) => /turns on its own gate hook/.test(p)), JSON.stringify(start.problems));
  } finally {
    fs.rmSync(acct, { recursive: true, force: true });
  }
});
