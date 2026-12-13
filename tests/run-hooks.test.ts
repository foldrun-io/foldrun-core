// The runner's own hooks (13 Dec 2026): `run.after` watches a run end, worked
// or failed, and `failure.before` is asked before a failed agent is retried or
// handed to its rescuer, and may stop that. Both run where start hooks run
// (the engine: no filesystem, network, process or secrets), never as an
// agent's process, and never change how a run ended.
//
//   FOLDRUN_DATA=$(mktemp -d) node --test tests/run-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-hooks-"));
process.env.FOLDRUN_DATA = ROOT;
process.env.FOLDRUN_RUN_ISOLATION = "fake";
process.env.FOLDRUN_RETRY_BASE_MS = "20";

const { runRunHooks, readFailureAnswer, readWatchAnswer, resolveRunHooks, runTarget } = await import("../src/start-hooks.ts");
const { runHook, readHookDef } = await import("../src/hooks.ts");
const { startFlowRun, waitForRun, stepHookOpts, runHooksFor } = await import("../src/runner.ts");
const { registerPlatform, platform } = await import("../src/platform.ts");
type Fake = (args: import("../src/run-container.ts").RunInContainerArgs) => Promise<import("../src/run-container.ts").ContainerStepOutcome>;

const def = (on: "run.after" | "failure.before", code: string, name = "h") => ({ name, code, timeoutSec: 1, on });
const failure = {
  account: "acme", project: "desk", run_id: "run-1", target: { kind: "flow" as const, name: "f" },
  agent: "worker", at: 1, attempt: 1, attempts: 3, next: "retry" as const, error: "the API said 401", test: false,
};

function hookDir(root: string, name: string, front: string, code = "export default () => ({})") {
  const dir = path.join(root, "hooks", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\n${front}\n---\n`);
  fs.writeFileSync(path.join(dir, "run.mjs"), code);
}

test("answers: a watcher takes nothing or a note; failure.before takes nothing, allow or a refusal with a reason", () => {
  assert.deepEqual(readWatchAnswer(undefined), {});
  assert.deepEqual(readWatchAnswer({}), {});
  assert.deepEqual(readWatchAnswer({ note: " sent to the log " }), { note: "sent to the log" });
  assert.ok("bad" in readWatchAnswer({ note: 3 }));
  assert.ok("bad" in readWatchAnswer("done"));
  assert.deepEqual(readFailureAnswer(undefined), { allow: true });
  assert.deepEqual(readFailureAnswer({ allow: true, note: "go" }), { allow: true, note: "go" });
  assert.deepEqual(readFailureAnswer({ refuse: "a 401 does not mend itself" }), { refuse: "a 401 does not mend itself" });
  assert.ok("bad" in readFailureAnswer({ allow: false }));
  assert.ok("bad" in readFailureAnswer({ refuse: "" }));
  assert.deepEqual(runTarget("adhoc:writer"), { kind: "agent", name: "writer" });
  assert.deepEqual(runTarget("leads"), { kind: "flow", name: "leads" });
});

test("failure.before reads what failed; the first refusal ends the chain; a throw is a failure, not a refusal", async () => {
  const r = await runRunHooks([
    def("failure.before", "export default (f) => /401/.test(f.error) && f.next === 'retry' ? { refuse: 'a 401 does not mend itself: ' + f.agent } : {}", "auth"),
    def("failure.before", "export default () => { throw new Error('never asked') }", "after"),
  ], failure);
  assert.deepEqual(r.map((x) => [x.hook, x.did, x.text]), [["auth", "refuse", "a 401 does not mend itself: worker"]]);
  const broken = await runRunHooks([def("failure.before", "export default () => { throw new Error('x') }", "broken"), def("failure.before", "export default () => ({ note: 'next' })", "next")], failure);
  assert.deepEqual(broken.map((x) => [x.hook, x.did]), [["broken", "error"], ["next", "note"]]);
});

test("run.after has no Node, no network, no process — and never runs as an agent's process", async () => {
  const r = await runRunHooks([def("run.after", "export default () => ({ note: typeof process + ' ' + typeof fetch + ' ' + typeof require })")], { ...failure, status: "completed", stopped: false, summary: null, startedAt: "", finishedAt: "", costUsd: null, agents: [] } as never);
  assert.equal(r[0].text, "undefined undefined undefined");
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-rh-"));
  hookDir(ws, "watch", "on: run.after");
  const d = readHookDef(path.join(ws, "hooks", "watch"), "workspace");
  assert.ok(!("error" in d));
  const a = await runHook(d as never, {}, { cwd: ws, env: {} });
  assert.equal(a.ok, false);
  assert.match(a.failure ?? "", /runs in the runner's engine/);
  fs.rmSync(ws, { recursive: true, force: true });
});

test("which runner hooks apply: account, project, the flow, then the failing agent's own — that event only", () => {
  const ws = path.join(ROOT, "acme", "workspaces", "desk");
  fs.mkdirSync(path.join(ws, "agents", "worker"), { recursive: true });
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "acme", "AGENTS.md"), "---\nhooks: [acct-after]\n---\n");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nhooks: [proj-fail, a-tool-hook]\n---\n");
  fs.writeFileSync(path.join(ws, "flows", "f.md"), "---\nhooks: [flow-after]\n---\n\n1. [[worker]] — work\n");
  fs.writeFileSync(path.join(ws, "agents", "worker", "agent.md"), "---\nname: worker\nhooks: [agent-fail]\n---\n\nWork.\n");
  hookDir(path.join(ROOT, "acme", "library"), "acct-after", "on: run.after");
  hookDir(ws, "proj-fail", "on: failure.before");
  hookDir(ws, "a-tool-hook", "on: tool.before", "console.log('{}')");
  hookDir(ws, "flow-after", "on: run.after");
  hookDir(ws, "agent-fail", "on: failure.before");
  assert.deepEqual(runHooksFor("acme", "desk", "f", "run.after").hooks.map((h) => h.name), ["acct-after", "flow-after"]);
  assert.deepEqual(runHooksFor("acme", "desk", "f", "failure.before", "worker").hooks.map((h) => h.name), ["proj-fail", "agent-fail"]);
  assert.deepEqual(resolveRunHooks({ tenant: "acme", workspace: "desk", targetHooks: ["nope"], on: "run.after" }).problems, ["no hook named nope in hooks/ or the library"]);
  // Named on an agent, a runner hook is not an agent hook: it never runs inside its sandbox.
  const { names } = stepHookOpts(path.join(ws, "agents", "worker"), "acme", { hooks: ["agent-fail", "a-tool-hook"] }, false, { run_id: null, step: null, agent: "worker", workspace: "desk" });
  assert.deepEqual(names, ["a-tool-hook"]);
  fs.rmSync(path.join(ROOT, "acme"), { recursive: true, force: true });
});

async function withRun(files: { agents: string; flow?: string; hooks: Record<string, [string, string]> }, fake: Fake, body: () => Promise<void>) {
  const ws = path.join(ROOT, "acme", "workspaces", "desk");
  fs.mkdirSync(path.join(ws, "agents", "worker"), { recursive: true });
  fs.mkdirSync(path.join(ws, "agents", "fixer"), { recursive: true });
  fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), files.agents);
  fs.writeFileSync(path.join(ws, "agents", "worker", "agent.md"), "---\nname: worker\ndescription: works\n---\n\nWork.\n");
  fs.writeFileSync(path.join(ws, "agents", "fixer", "agent.md"), "---\nname: fixer\ndescription: fixes\n---\n\nFix.\n");
  if (files.flow) fs.writeFileSync(path.join(ws, "flows", "f.md"), files.flow);
  for (const [name, [front, code]] of Object.entries(files.hooks)) hookDir(ws, name, front, code);
  const prev = platform.isolation;
  registerPlatform({ isolation: { fake } });
  try {
    await body();
  } finally {
    registerPlatform({ isolation: prev });
    fs.rmSync(path.join(ROOT, "acme"), { recursive: true, force: true });
  }
}

const failing: Fake = async () => ({ status: "failed", result: null, costUsd: 0.01, usage: { inputTokens: 1, outputTokens: 1 }, reason: "the API said 401 Unauthorized", timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 10 } });

test("failure.before stops a retry no attempt can mend; the trail says which hook and why", async () => {
  let calls = 0;
  const fake: Fake = async (a) => { calls++; return failing(a); };
  await withRun({
    agents: "---\nname: desk\nhooks: [no-retry-401]\n---\n",
    hooks: { "no-retry-401": ["on: failure.before", "export default (f) => /401/.test(f.error) ? { refuse: 'a 401 does not mend itself (' + f.next + ' ' + f.attempt + '/' + f.attempts + ')' } : {}"] },
  }, fake, async () => {
    const run = startFlowRun("acme", "desk", [{ agent: "worker", instruction: "work", group: 1, optional: false, retry: 2 }], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.equal(calls, 1, "not retried");
    const s = done!.steps[0];
    assert.ok(s.events.some((e) => /hook no-retry-401 stopped the retry: a 401 does not mend itself \(retry 1\/3\)/.test(e.text) && e.hook?.event === "failure.before" && e.hook?.did === "deny"), JSON.stringify(s.events.map((e) => e.text)));
    assert.ok(s.events.some((e) => /not retried — a failure.before hook stopped it \(2 left unused\)/.test(e.text)));
  });
});

test("failure.before that allows, or fails, lets the retry go ahead; it may stop the rescue too", async () => {
  let calls = 0;
  const fake: Fake = async (a) => { calls++; return failing(a); };
  await withRun({
    agents: "---\nname: desk\nhooks: [broken, no-rescue]\n---\n",
    hooks: {
      broken: ["on: failure.before", "export default () => { throw new Error('boom') }"],
      "no-rescue": ["on: failure.before", "export default (f) => f.next === 'rescue' ? { refuse: 'nobody fixes a ' + f.rescuer + ' job' } : {}"],
    },
  }, fake, async () => {
    const run = startFlowRun("acme", "desk", [{ agent: "worker", instruction: "work", group: 1, optional: false, retry: 1, onFail: "fixer" }], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.equal(calls, 2, "retried once despite the broken hook, and the fixer never ran");
    const s = done!.steps[0];
    assert.ok(s.events.some((e) => e.type === "info" && e.hook?.did === "error" && /hook broken failed on failure.before: it failed .*boom.* — the retry goes ahead/.test(e.text)), JSON.stringify(s.events.map((e) => e.text)));
    assert.ok(s.events.some((e) => /hook no-rescue stopped the rescue: nobody fixes a fixer job/.test(e.text)));
    assert.ok(!done!.steps.some((x) => x.agent === "fixer" && x.status === "completed"));
  });
});

test("run.after watches a finished run, and a failed one; a note is on the trail, a failure never changes the outcome", async () => {
  const ok: Fake = async () => ({ status: "completed", result: "done", costUsd: 0.02, usage: { inputTokens: 1, outputTokens: 1 }, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 10 } });
  await withRun({
    agents: "---\nname: desk\nhooks: [report, broken-after]\n---\n",
    flow: "---\nhooks: [flow-report]\n---\n\n1. [[worker]] — work\n",
    hooks: {
      report: ["on: run.after", "export default (r) => ({ note: r.target.kind + ':' + r.target.name + ' ' + r.status + ' ' + r.agents.map((a) => a.agent + '=' + a.status).join(',') + ' $' + r.costUsd })"],
      "broken-after": ["on: run.after", "export default () => { throw new Error('down') }"],
      "flow-report": ["on: run.after", "export default (r) => ({ note: 'flow saw ' + r.run_id.length + ' ' + (r.finishedAt >= r.startedAt) })"],
    },
  }, ok, async () => {
    const run = startFlowRun("acme", "desk", [{ agent: "worker", instruction: "work", group: 1, optional: false }], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed", "a failing run.after hook does not change the outcome");
    const texts = done!.steps[0].events.map((e) => e.text);
    assert.ok(texts.includes("hook report (run.after): flow:f completed worker=completed $0.02"), JSON.stringify(texts));
    assert.ok(texts.some((t) => /^hook flow-report \(run.after\): flow saw \d+ true$/.test(t)));
    assert.ok(texts.some((t) => /hook broken-after failed on run.after: it failed .*down/.test(t)));
  });
  await withRun({
    agents: "---\nname: desk\nhooks: [report]\n---\n",
    hooks: { report: ["on: run.after", "export default (r) => ({ note: r.status })"] },
  }, failing, async () => {
    const run = startFlowRun("acme", "desk", [{ agent: "worker", instruction: "work", group: 1, optional: false }], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.ok(done!.steps[0].events.some((e) => e.text === "hook report (run.after): failed"));
  });
});
