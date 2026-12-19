// FOL-796: the automatic starts ask the run.before hooks too — each eval case
// (door eval, with the case's real `test`), a chained flow's run (door flow)
// and a storage flow's run (door storage) — on a laptop (the local runner)
// and through a platform's queue (what is handed to enqueueFlowRun). A start
// the hooks were too busy to ask about is asked again a few times, then given
// up on; an inline subflow adds no ask.
//
//   node --test tests/start-hooks-auto.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-start-auto-base-"));

const { runEval } = await import("../src/evals.ts");
type EvalInfo = import("../src/evals.ts").EvalInfo;
const { writeRun } = await import("../src/store.ts");
type RunRecord = import("../src/store.ts").RunRecord;
const { registerPlatform, resetPlatform } = await import("../src/platform.ts");
const { fireChainedFlows, fireStorageTriggers, whileStartBusy } = await import("../src/triggers.ts");
const { startRefusal, startHooksBusy, START_DOORS } = await import("../src/start-hooks.ts");
const { loadFlow } = await import("../src/runner.ts");

/** A project whose run.before hook `gate` refuses with what it was handed. */
async function withProject(flows: Record<string, string>, run: (tenant: string, ws: string) => Promise<void>, hook = `export default (s) => ({ refuse: JSON.stringify({ door: s.door, test: s.test, target: s.target, task: s.task.slice(0, 40), caller: s.caller.kind }) })`) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-start-auto-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    for (const d of ["agents/writer", "flows", "runs", "hooks/gate"]) fs.mkdirSync(path.join(ws, d), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\nhooks: [gate]\n---\n\nWrite.\n");
    fs.writeFileSync(path.join(ws, "hooks/gate/hook.md"), "---\non: run.before\n---\n");
    fs.writeFileSync(path.join(ws, "hooks/gate/run.mjs"), hook);
    for (const [name, body] of Object.entries(flows)) fs.writeFileSync(path.join(ws, "flows", `${name}.md`), body);
    await run("acme", "desk");
  } finally {
    resetPlatform();
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const agentEval = (live?: boolean): EvalInfo => ({
  name: "writer-quality",
  file: "writer-quality.md",
  agent: "writer",
  flow: null,
  ...(live ? { live: true } : {}),
  cases: [{ name: "says hello", task: "say hello", expect: [{ type: "contains", value: "hello" }] }],
}) as unknown as EvalInfo;

const flowEval = (live?: boolean): EvalInfo => ({
  name: "desk-check",
  file: "desk-check.md",
  agent: null,
  flow: "publish",
  ...(live ? { live: true } : {}),
  cases: [{ name: "one", task: "the first case", expect: [{ type: "contains", value: "x" }] }],
}) as unknown as EvalInfo;

const PUBLISH = "---\nname: publish\nhooks: [gate]\n---\n1. [[writer]] — publish\n";

test("the automatic doors are named", () => {
  for (const d of ["schedule", "watch", "flow", "storage", "eval"]) assert.ok(START_DOORS.includes(d as never), d);
});

test("an eval case on a laptop asks the agent's run.before hooks: door eval, its real test flag; refused, it is not run and has no run", () =>
  withProject({}, async (tenant, ws) => {
    for (const [live, test] of [[false, true], [true, false]] as const) {
      const r = await runEval(tenant, ws, agentEval(live));
      const c = r.cases[0]!;
      assert.equal(c.runId, null, "no run");
      assert.equal(c.passed, false);
      assert.match(c.error ?? "", /^not run — refused by the run\.before hook gate: /);
      const seen = JSON.parse(c.error!.match(/gate: (\{.*\}) — nothing was started/)![1]!);
      assert.deepEqual(seen, { door: "eval", test, target: { kind: "agent", name: "writer" }, task: "say hello", caller: "unattributed" });
    }
    // A comparison forces a test, whatever the eval says.
    const forced = await runEval(tenant, ws, agentEval(true), { forceTest: true });
    assert.match(forced.cases[0]!.error ?? "", /"test":true/);
  }));

test("a flow eval's case asks the flow's run.before hooks with the case's task", () =>
  withProject({ publish: PUBLISH }, async (tenant, ws) => {
    const r = await runEval(tenant, ws, flowEval());
    const seen = JSON.parse(r.cases[0]!.error!.match(/gate: (\{.*\}) — nothing was started/)![1]!);
    assert.deepEqual(seen, { door: "eval", test: true, target: { kind: "flow", name: "publish" }, task: "the first case", caller: "unattributed" });
  }));

test("through a platform's queue, each case hands its start to enqueueFlowRun: door eval, target, task, and the test flag it runs under", () =>
  withProject({ publish: PUBLISH }, async (tenant, ws) => {
    const handed: { start?: unknown; test?: boolean }[] = [];
    registerPlatform({
      asksStartHooks: true,
      async enqueueFlowRun(t, w, steps, flowName, _m, _tags, _by, opts) {
        handed.push({ start: opts?.start, test: opts?.test });
        const run = { id: `run-q${handed.length}`, flow: flowName, status: "completed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), test: opts?.test, steps: steps.map((s) => ({ agent: s.agent, instruction: s.instruction, group: s.group, optional: s.optional, status: "completed" as const, events: [], result: "hello x", costUsd: 0 })) } as RunRecord;
        writeRun(t, w, run);
        return run;
      },
    });
    await runEval(tenant, ws, agentEval(true));
    await runEval(tenant, ws, flowEval());
    assert.equal(handed.length, 2);
    assert.equal(handed[0]!.test, false, "a live agent eval");
    assert.deepEqual({ ...(handed[0]!.start as object), targetHooks: undefined }, { door: "eval", target: { kind: "agent", name: "writer" }, targetHooks: undefined, task: "say hello" });
    assert.deepEqual((handed[0]!.start as { targetHooks: unknown }).targetHooks, ["gate"], "the agent's own hooks");
    assert.equal(handed[1]!.test, true);
    assert.deepEqual({ ...(handed[1]!.start as object), targetHooks: undefined }, { door: "eval", target: { kind: "flow", name: "publish" }, targetHooks: undefined, task: "the first case" });
    // A refusal from the queue is the case's error, and no run.
    registerPlatform({ asksStartHooks: true, enqueueFlowRun: async () => { throw startRefusal({ refuse: { hook: "gate", reason: "no evals today" } }); } });
    const refused = await runEval(tenant, ws, agentEval());
    assert.equal(refused.cases[0]!.runId, null);
    assert.equal(refused.cases[0]!.error, "not run — refused by the run.before hook gate: no evals today — nothing was started");
  }));

test("a chained flow's and a storage flow's run ask their own hooks (doors flow and storage) on a laptop: refused, nothing made", () =>
  withProject({
    publish: "---\nname: publish\n---\n1. [[writer]] — publish\n",
    notify: "---\nname: notify\ntrigger: flow\nafter: [[flow:publish]]\nhooks: [gate]\n---\n1. [[writer]] — tell\n",
    intake: "---\nname: intake\ntrigger: storage\npath: leads/\nhooks: [gate]\n---\n1. [[writer]] — read\n",
  }, async (tenant, ws) => {
    const finished = { id: "run-p1", flow: "publish", tags: [], status: "completed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), steps: [{ agent: "writer", instruction: "x", group: 1, optional: false, status: "completed", events: [], result: "done", costUsd: 0 }] } as unknown as RunRecord;
    assert.deepEqual(await fireChainedFlows(tenant, ws, finished), []);
    assert.deepEqual(await fireStorageTriggers(tenant, ws, ["leads/a.csv"], "upload"), []);
    assert.equal(fs.readdirSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/runs")).length, 0, "no run record");
  }));

test("through a platform's queue, a chained and a storage run hand their start: door, the flow, its hooks, the task", () =>
  withProject({
    publish: "---\nname: publish\n---\n1. [[writer]] — publish\n",
    notify: "---\nname: notify\ntrigger: flow\nafter: [[flow:publish]]\nhooks: [gate]\n---\n1. [[writer]] — tell\n",
    intake: "---\nname: intake\ntrigger: storage\npath: leads/\nhooks: [gate]\n---\n1. [[writer]] — read\n",
  }, async (tenant, ws) => {
    const handed: unknown[] = [];
    registerPlatform({
      asksStartHooks: true,
      async enqueueFlowRun(_t, _w, _steps, flowName, _m, _tags, _by, opts) {
        handed.push(opts?.start);
        return { id: `run-${flowName}`, flow: flowName } as RunRecord;
      },
    });
    const finished = { id: "run-p1", flow: "publish", tags: [], status: "completed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), steps: [{ agent: "writer", instruction: "x", group: 1, optional: false, status: "completed", events: [], result: "done", costUsd: 0 }] } as unknown as RunRecord;
    assert.deepEqual(await fireChainedFlows(tenant, ws, finished), ["run-notify"]);
    assert.deepEqual(await fireStorageTriggers(tenant, ws, ["leads/a.csv"], "upload"), ["run-intake"]);
    const [chained, stored] = handed as { door: string; target: unknown; targetHooks: unknown; task: string }[];
    assert.equal(chained!.door, "flow");
    assert.deepEqual(chained!.target, { kind: "flow", name: "notify" });
    assert.deepEqual(chained!.targetHooks, ["gate"]);
    assert.match(chained!.task, /^run: run-p1\nflow: publish\nstatus: completed/);
    assert.equal(stored!.door, "storage");
    assert.deepEqual(stored!.target, { kind: "flow", name: "intake" });
    assert.match(stored!.task, /storage\/leads\/a\.csv/);
  }));

test("a queue that does not say it asks start hooks is never handed an unchecked start: core asks them first", () =>
  withProject({ publish: PUBLISH, notify: "---\nname: notify\ntrigger: flow\nafter: [[flow:publish]]\nhooks: [gate]\n---\n1. [[writer]] — tell\n" }, async (tenant, ws) => {
    const handed: unknown[] = [];
    registerPlatform({
      async enqueueFlowRun(_t, _w, _steps, flowName, _m, _tags, _by, opts) {
        handed.push(opts);
        return { id: `run-${flowName}`, flow: flowName } as RunRecord;
      },
    });
    const r = await runEval(tenant, ws, agentEval());
    assert.match(r.cases[0]!.error ?? "", /^not run — refused by the run\.before hook gate: .*"door":"eval"/);
    const finished = { id: "run-p1", flow: "publish", tags: [], status: "completed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), steps: [{ agent: "writer", instruction: "x", group: 1, optional: false, status: "completed", events: [], result: "done", costUsd: 0 }] } as unknown as RunRecord;
    assert.deepEqual(await fireChainedFlows(tenant, ws, finished), []);
    assert.deepEqual(handed, [], "refused before the queue was handed anything");
  }));

test("busy hooks: a start is asked again after each short wait, then the last busy answer stands; a refusal is not retried", async () => {
  let calls = 0;
  const busy = () => { calls++; throw startRefusal({ busy: true }); };
  await assert.rejects(whileStartBusy(async () => busy(), [1, 1]), (e) => startHooksBusy(e));
  assert.equal(calls, 3, "the first try and two more");
  calls = 0;
  assert.equal(await whileStartBusy(async () => (++calls < 2 ? busy() : "made"), [1, 1]), "made");
  calls = 0;
  await assert.rejects(whileStartBusy(async () => { calls++; throw startRefusal({ refuse: { hook: "gate", reason: "no" } }); }, [1, 1]), /start_refused|refused by/);
  assert.equal(calls, 1, "a refusal is final");
});

test("an inline subflow is the parent's own run: expanding it hands nothing to the queue, so no start is asked", () =>
  withProject({
    parent: "---\nname: parent\nhooks: [gate]\n---\n1. [[flow:child]]\n",
    child: "---\nname: child\nhooks: [gate]\n---\n1. [[writer]] — child work\n",
  }, async (tenant, ws) => {
    let enqueued = 0;
    registerPlatform({ enqueueFlowRun: async () => { enqueued++; return { id: "x" } as RunRecord; } });
    const flow = loadFlow(tenant, ws, "parent");
    assert.ok(flow && flow.steps.some((s) => /child work/.test(s.instruction)), "the child's steps are the parent's");
    assert.equal(enqueued, 0);
  }));

test("an unreadable flow's hooks made by another copy of the module (a separate bundle) still refuse: no class identity (Codex r1)", () =>
  withProject({ publish: PUBLISH }, async (tenant, ws) => {
    const { resolveStartHooks } = await import("../src/start-hooks.ts");
    // A second instance of the module, as Next gives each route bundle its own.
    const other = (await import("../src/start-hooks.ts?another-bundle")) as typeof import("../src/start-hooks.ts");
    assert.notEqual(other.UnreadableHooks, (await import("../src/start-hooks.ts")).UnreadableHooks);
    const targetHooks = other.flowStartHooks({ frontUnreadable: true, frontProblems: ["bad yaml"] });
    const r = resolveStartHooks({ tenant, workspace: ws, targetHooks });
    assert.ok(r.problems.some((p) => /frontmatter cannot be read/.test(p)), `unknown hooks are a problem, got ${JSON.stringify(r.problems)}`);
  }));

test("a later registration that replaces enqueueFlowRun without asksStartHooks does not inherit the earlier queue's word (Codex r1)", () =>
  withProject({ publish: PUBLISH }, async (tenant, ws) => {
    const handed: unknown[] = [];
    registerPlatform({ asksStartHooks: true, async enqueueFlowRun() { throw new Error("the first queue"); } });
    registerPlatform({
      async enqueueFlowRun(_t, _w, _steps, flowName, _m, _tags, _by, opts) {
        handed.push(opts);
        return { id: `run-${flowName}`, flow: flowName } as RunRecord;
      },
    });
    const r = await runEval(tenant, ws, agentEval());
    assert.match(r.cases[0]!.error ?? "", /^not run — refused by the run\.before hook gate/);
    assert.deepEqual(handed, [], "core asked the hooks itself: the new queue never said it does");
  }));

test("an eval case whose hooks are busy is asked again, not failed at once (Codex r1)", () =>
  withProject({ publish: PUBLISH }, async (tenant, ws) => {
    let tries = 0;
    registerPlatform({
      asksStartHooks: true,
      async enqueueFlowRun(_t, _w, _steps, flowName) {
        if (++tries < 2) throw startRefusal({ busy: true });
        throw new Error(`queued ${flowName}`);
      },
    });
    const r = await runEval(tenant, ws, agentEval());
    assert.equal(tries, 2, "asked again after the busy answer");
    assert.doesNotMatch(r.cases[0]!.error ?? "", /^not run/);
  }));

test("a committed upload retries its storage trigger after queue failure", () =>
  withProject({ intake: "---\nname: intake\ntrigger: storage\npath: leads/\n---\n1. [[writer]] — read\n" }, async (tenant, ws) => {
    const { putFile, sweepHeldInputs } = await import("../src/storage.ts");
    let calls = 0;
    registerPlatform({ asksStartHooks: true, enqueueFlowRun: async () => {
      if (++calls === 1) throw new Error("queue unavailable");
      return { id: "run-intake" } as RunRecord;
    } });
    await putFile(tenant, ws, "leads/in.csv", Buffer.from("a"), "user:u");
    assert.equal(calls, 1);
    await sweepHeldInputs(tenant, ws, () => true);
    assert.equal(calls, 1, "the worker respects retry backoff");
    const clock = Date.now;
    Date.now = () => clock() + 120_000;
    try {
      await sweepHeldInputs(tenant, ws, () => true);
      assert.equal(calls, 2);
      await sweepHeldInputs(tenant, ws, () => true);
      assert.equal(calls, 2);
    } finally { Date.now = clock; }
  }));

test("a permanently failing upload trigger stops after five attempts and retains the issue", () =>
  withProject({ intake: "---\nname: intake\ntrigger: storage\npath: leads/\n---\n1. [[writer]] — read\n" }, async (tenant, ws) => {
    const { putFile, drainUploadEvents, readIndex } = await import("../src/storage.ts");
    let calls = 0;
    registerPlatform({ asksStartHooks: true, enqueueFlowRun: async () => { calls++; throw Error("queue unavailable"); } });
    const clock = Date.now;
    let now = clock();
    Date.now = () => now;
    try {
      await putFile(tenant, ws, "leads/file", Buffer.from("lead"), "user:me");
      for (let i = 0; i < 8; i++) { now += 3_600_000; await drainUploadEvents(tenant, ws); }
      assert.equal(calls, 5);
      const [event] = Object.values(readIndex(tenant, ws).events ?? {});
      assert.match(JSON.stringify(event), /queue unavailable/);
    } finally { Date.now = clock; }
  }));
