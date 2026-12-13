// run.before hooks (on: run.before, In/Out S3): customer code asked before a new run is
// made at a door. { allow: true } or { refuse: "why" }; anything else, a throw
// or a timeout refuses; one budget for the whole chain; no secrets; never a
// step's process; a start hook named among a step's hooks is not a step hook.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-start-hooks-"));
process.env.FOLDRUN_DATA = DATA;

const { runStartHooks, readStartAnswer, startTask, resolveStartHooks, START_LIMITS } = await import("../src/start-hooks.ts");
const { readHookDef, runHook } = await import("../src/hooks.ts");
const { stepHookOpts } = await import("../src/runner.ts");

const def = (code: string, name = "gate", timeoutSec = 1) => ({ name, code, timeoutSec });
const input = {
  door: "rest" as const, account: "acme", project: "desk", target: { kind: "flow" as const, name: "leads" },
  caller: { kind: "person" as const, id: "u1", email: "ana@acme.test" }, task: "find leads", taskTruncated: false, inputs: [], test: false,
};

test("allow, refuse, and what the hook reads", async () => {
  const ok = await runStartHooks([def("export default (s) => s.door === 'rest' && s.target.name === 'leads' && s.caller.email === 'ana@acme.test' ? { allow: true } : { refuse: 'no' }")], input);
  assert.equal(ok.allow, true);
  assert.equal(ok.ok, true);
  const no = await runStartHooks([def("export default (s) => ({ refuse: 'not from ' + s.door })", "policy")], { ...input, door: "a2a" });
  assert.equal(no.allow, false);
  assert.deepEqual(no.refuse, { hook: "policy", reason: "not from a2a" });
});

test("fail-closed: a throw, a wrong shape, allow: false without a reason, a loop", async () => {
  for (const code of ["export default () => { throw new Error('x') }", "export default () => ({ start: true })", "export default () => ({ allow: false })", "export default () => 'yes'", "export default () => { for (;;) {} }"]) {
    const a = await runStartHooks([def(code)], input);
    assert.equal(a.allow, false, code);
    assert.equal(a.ok, false, code);
    assert.ok(a.failure, code);
  }
});

test("every hook must allow; the first refusal ends the chain", async () => {
  const a = await runStartHooks([def("export default () => ({ allow: true })", "one"), def("export default () => ({ refuse: 'two says no' })", "two"), def("export default () => { throw new Error('never run') }", "three")], input);
  assert.deepEqual(a.refuse, { hook: "two", reason: "two says no" });
});

test("one budget for the whole chain: three slow hooks do not get three seconds each", async () => {
  const slow = (n: string) => def("export default () => { const t = Date.now(); while (Date.now() - t < 700) {} return { allow: true }; }", n, 3);
  const t = Date.now();
  const a = await runStartHooks([slow("a"), slow("b"), slow("c")], input, { budgetMs: 1500 });
  assert.equal(a.allow, false);
  assert.ok(Date.now() - t < 1500 + 900, `took ${Date.now() - t} ms`);
});

test("no Node, no network, no process in reach", async () => {
  const a = await runStartHooks([def("export default () => ({ allow: typeof process === 'undefined' && typeof require === 'undefined' && typeof fetch === 'undefined' })")], input);
  assert.equal(a.allow, true);
});

test("readStartAnswer accepts exactly allow or a sentence of refusal", () => {
  assert.deepEqual(readStartAnswer({ allow: true }), { allow: true });
  assert.deepEqual(readStartAnswer({ refuse: "  over quota " }), { refuse: "over quota" });
  assert.ok("bad" in readStartAnswer({ refuse: "" }));
  assert.ok("bad" in readStartAnswer({ refuse: 3 }));
  assert.ok("bad" in readStartAnswer(null));
  assert.equal((readStartAnswer({ refuse: "x".repeat(1000) }) as { refuse: string }).refuse.length, START_LIMITS.reasonChars);
});

test("the task is cut to a byte budget, never through a character, and says so", () => {
  const long = "é".repeat(START_LIMITS.taskBytes);
  const t = startTask(long);
  assert.equal(t.taskTruncated, true);
  assert.ok(Buffer.byteLength(t.task) <= START_LIMITS.taskBytes);
  assert.ok(!t.task.includes("�"));
  assert.deepEqual(startTask("short"), { task: "short", taskTruncated: false });
});

const hookDir = (root: string, name: string, md: string, code = "export default () => ({ allow: true })") => {
  const dir = path.join(root, "hooks", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\n${md}\n---\n`);
  fs.writeFileSync(path.join(dir, "run.mjs"), code);
  return dir;
};

test("hook.md: on: run.before takes no secrets, and 1 to 3 seconds", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "start-def-"));
  assert.match((readHookDef(hookDir(root, "a", "on: run.before\nsecrets: [KEY]"), "workspace") as { error: string }).error, /takes no secrets/);
  assert.match((readHookDef(hookDir(root, "b", "on: run.before\ntimeout: 10"), "workspace") as { error: string }).error, /1 to 3 for a run.before hook/);
  const ok = readHookDef(hookDir(root, "c", "on: run.before"), "workspace");
  assert.ok(!("error" in ok) && ok.on === "run.before" && ok.timeoutSec === 1);
});

test("a start hook never runs as a step's process", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "start-run-"));
  const d = readHookDef(hookDir(root, "s", "on: run.before"), "workspace");
  assert.ok(!("error" in d));
  const a = await runHook(d, {}, { cwd: root });
  assert.equal(a.ok, false);
  assert.match(a.failure ?? "", /run.before hook runs at a door/);
});

test("which start hooks apply: account, project, then the target — start hooks only; a missing name is a problem", () => {
  const tenant = "acme";
  const ws = path.join(DATA, tenant, "workspaces", "desk");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(DATA, tenant), { recursive: true });
  fs.writeFileSync(path.join(DATA, tenant, "AGENTS.md"), "---\nhooks: [acct-gate]\n---\n");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nhooks: [proj-gate, a-step-hook]\n---\n");
  hookDir(ws, "proj-gate", "on: run.before");
  hookDir(ws, "a-step-hook", "on: tool.before");
  hookDir(ws, "flow-gate", "on: run.before");
  hookDir(path.join(DATA, tenant, "library"), "acct-gate", "on: run.before");
  const r = resolveStartHooks({ tenant, workspace: "desk", targetHooks: ["flow-gate", "proj-gate"] });
  assert.deepEqual(r.hooks.map((h) => h.name), ["acct-gate", "proj-gate", "flow-gate"]);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(resolveStartHooks({ tenant, workspace: "desk", targetHooks: ["nope"] }).problems, ["no hook named nope in hooks/ or the library"]);
});

test("a start hook named among a step's hooks is not a step hook: it neither runs there nor stops reuse", () => {
  const tenant = "acme";
  const agentDir = path.join(DATA, tenant, "workspaces", "desk", "agents", "writer");
  fs.mkdirSync(agentDir, { recursive: true });
  const { names } = stepHookOpts(agentDir, tenant, { hooks: ["flow-gate", "a-step-hook"] }, false, { run_id: null, step: null, agent: "writer", workspace: "desk" });
  // acct-gate (account) and proj-gate, flow-gate (start) are left out; the tool.before hook stays.
  assert.deepEqual(names, ["a-step-hook"]);
});

test("an AGENTS.md or agent.md that cannot be read refuses, never reads as no policy", async () => {
  const { agentHooks, UnreadableHooks } = await import("../src/start-hooks.ts");
  const tenant = "broken";
  const ws = path.join(DATA, tenant, "workspaces", "desk");
  fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
  fs.writeFileSync(path.join(DATA, tenant, "AGENTS.md"), "---\nhooks: [acct-gate\n---\n");
  const r = resolveStartHooks({ tenant, workspace: "desk" });
  assert.deepEqual(r.hooks, []);
  assert.match(r.problems[0]!, /AGENTS\.md cannot be read/);
  fs.writeFileSync(path.join(DATA, tenant, "AGENTS.md"), "---\nhooks: []\n---\n");
  assert.deepEqual(resolveStartHooks({ tenant, workspace: "desk" }).problems, []);
  fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), "---\nname: a\nhooks: [x\n---\n");
  const h = agentHooks(tenant, "desk", "a");
  assert.ok(h instanceof UnreadableHooks);
  assert.match(resolveStartHooks({ tenant, workspace: "desk", targetHooks: h }).problems[0]!, /agent\.md cannot be read/);
  assert.equal(agentHooks(tenant, "desk", "none"), undefined, "no agent.md: no hooks, no problem");
});

test("a real U+FFFD at the byte limit is kept", () => {
  const pre = "a".repeat(START_LIMITS.taskBytes - 3);
  const t = startTask(pre + "�" + "more");
  assert.equal(t.task, pre + "�");
  assert.equal(t.taskTruncated, true);
});

test("a delivery hook's request that cannot be made into JSON is a failed answer, not a throw", async () => {
  const { runDoorHook } = await import("../src/door.ts");
  const a = await runDoorHook(def("export default () => ({ start: true })"), { json: { n: 1n } } as never);
  assert.equal(a.ok, false);
  assert.match(a.failure ?? "", /could not be handed/);
});

test("the scanner: a start hook named on an agent does not gate its tools", async () => {
  const { scanFiles } = await import("../src/scan.ts");
  const agent = (hooks: string) => ({ path: "agents/r/agent.md", content: `---\nname: r\ntools: [web]\nsecrets: [CRM_TOKEN]\nnetwork: open\nhooks: [${hooks}]\n---\n\nYou read.\n` });
  const gate = { path: "hooks/office-hours/hook.md", content: "---\non: run.before\n---\n" };
  const guard = { path: "hooks/guard/hook.md", content: "---\non: tool.before\n---\n" };
  const tri = (files: { path: string; content: string }[]) => scanFiles(files).filter((f) => f.rule === "security/lethal-trifecta").length;
  assert.equal(tri([agent("office-hours"), gate]), 1, "a start hook guards no leg");
  assert.equal(tri([agent("guard"), guard]), 0, "a tool hook gates");
});

test("an agent name is one path segment; a flow whose frontmatter does not parse has unknown hooks", async () => {
  const { agentHooks, flowStartHooks, UnreadableHooks } = await import("../src/start-hooks.ts");
  const { parseFlow } = await import("../src/store.ts");
  assert.ok(agentHooks("acme", "desk", "../../other/agents/a") instanceof UnreadableHooks);
  const broken = parseFlow("f.md", "---\nhooks: [gate\n---\n\n1. [[a]] — go\n");
  assert.equal(broken.frontUnreadable, true);
  assert.ok(flowStartHooks(broken) instanceof UnreadableHooks);
  const fine = parseFlow("f.md", "---\nhooks: [gate]\n---\n\n1. [[a]] — go\n");
  assert.deepEqual(flowStartHooks(fine), ["gate"]);
  assert.equal(fine.frontUnreadable, undefined);
});

test("the scanner: the project's hook of a name wins over the library's", async () => {
  const { scanFiles } = await import("../src/scan.ts");
  const agent = { path: "agents/r/agent.md", content: "---\nname: r\ntools: [web]\nsecrets: [CRM_TOKEN]\nnetwork: open\nhooks: [guard]\n---\n\nYou read.\n" };
  const libStart = { path: "library/hooks/guard/hook.md", content: "---\non: run.before\n---\n" };
  const projTool = { path: "hooks/guard/hook.md", content: "---\non: tool.before\n---\n" };
  const tri = (files: { path: string; content: string }[]) => scanFiles(files).filter((f) => f.rule === "security/lethal-trifecta").length;
  assert.equal(tri([agent, libStart, projTool]), 0, "the project's tool.before guard is the one that runs: gated");
  assert.equal(tri([agent, projTool, libStart]), 0, "in either order");
  assert.equal(tri([agent, libStart]), 1, "only the library's start hook: not gated");
});

test("an account's hooks: that is not a name or list refuses; an agent naming only a start hook may still reuse", async () => {
  const { reuseAgentProblem } = await import("../src/step-reuse.ts");
  const tenant = "shape";
  fs.mkdirSync(path.join(DATA, tenant, "workspaces", "desk"), { recursive: true });
  fs.writeFileSync(path.join(DATA, tenant, "AGENTS.md"), "---\nhooks: {office-hours: true}\n---\n");
  assert.match(resolveStartHooks({ tenant, workspace: "desk" }).problems[0]!, /a name or a list of names/);
  const front = { tools: ["read"], disallowedTools: ["install"], hooks: ["office-hours"] };
  assert.match(reuseAgentProblem(front) ?? "", /hooks:/, "without knowing it is a start hook: refused");
  assert.equal(reuseAgentProblem(front, (n) => n === "office-hours"), null, "a start hook does not stop reuse");
});

test("linked names in an account's hooks:, and `a, b` read as the runner reads them for reuse", async () => {
  const { reuseAgentProblem } = await import("../src/step-reuse.ts");
  const tenant = "links";
  fs.mkdirSync(path.join(DATA, tenant, "workspaces", "desk"), { recursive: true });
  fs.writeFileSync(path.join(DATA, tenant, "AGENTS.md"), "---\nhooks:\n  - [[office-hours]]\n---\n");
  const r = resolveStartHooks({ tenant, workspace: "desk" });
  assert.ok(!r.problems.some((p) => /a name or a list/.test(p)), JSON.stringify(r.problems));
  const front = { tools: ["read"], disallowedTools: ["install"], hooks: "first-gate, second-gate" };
  assert.equal(reuseAgentProblem(front, (n) => n === "first-gate" || n === "second-gate"), null);
});
