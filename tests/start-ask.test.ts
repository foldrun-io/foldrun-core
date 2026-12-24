// FOL-794: an agent.before hook may answer `ask` — the agent does not start,
// its sandbox is released, and the run parks at an approval gate until a
// person foldrun can name decides. One park/approve path with `!` (FOL-793):
// one opening, one id, one claimed answer.
//
//   node --test tests/start-ask.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeStep, type QueryFn, type ExecOptions } from "../src/step-exec.ts";
import { parseAnswer, readHookDef, hookMayAsk, hookLine, type HookDef } from "../src/hooks.ts";
import { parseDriverLine, type RunInContainerArgs, type ContainerStepOutcome } from "../src/run-container.ts";
import { askingStepHooks, createFlowRun, driveRun, loadFlow, reconcileRuns } from "../src/runner.ts";
import { assertMayDecideApproval, approveLinkToken, decideApproval, deliverEvent, expireStaleGate, isHookGateId, isStepGateId } from "../src/approvals.ts";
import { hookGateOpen, readRun, writeRun, type FlowStep, type RunRecord, type StepRecord } from "../src/store.ts";
import { approvalLinks } from "../src/notify.ts";
import { registerPlatform, platform } from "../src/platform.ts";

const T = "acme", W = "desk";
const ANA = { email: "ana@example.com", role: "editor" };

/** Asks every time: what a real hook does, which knows nothing of an answer. */
const ASK = (why: string) => `
let s = ""; for await (const c of process.stdin) s += c;
if (JSON.parse(s).event !== "agent.before") process.exit(1);
console.log(JSON.stringify({ decision: "ask", reason: ${JSON.stringify(why)} }));
`;
const SAY = (answer: unknown) => `for await (const _ of process.stdin); console.log(JSON.stringify(${JSON.stringify(answer)}));`;

function hook(root: string, name: string, front: string, code: string) {
  const dir = path.join(root, "hooks", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\n${front}\n---\n\nA test hook.\n`);
  fs.writeFileSync(path.join(dir, "run.mjs"), code);
  return dir;
}

interface World {
  ws: string;
  /** What each go that reached the model was handed, by agent. */
  ran: { agent: string; prompt: string }[];
  goes: () => number;
  resumed: string[];
  agent: (name: string, front?: string) => void;
  hook: (name: string, front: string, code: string) => void;
  park: (steps: FlowStep[], flow?: string) => Promise<RunRecord>;
  drive: (id: string) => Promise<RunRecord>;
  read: (id: string) => RunRecord;
}

const step = (agent: string, extra: Partial<FlowStep> = {}): FlowStep => ({ agent, instruction: "do it", group: 1, optional: false, ...extra });

/** The platform's shape, small: a fake executor that runs the real
 *  executeStep (the real hooks, as child processes) with a stub model, and a
 *  queue that only notes who was lined up. */
async function world(body: (w: World) => Promise<void>, o: { model?: (agent: string, n: number) => ContainerStepOutcome | Promise<ContainerStepOutcome>; outcome?: (a: RunInContainerArgs, real: ContainerStepOutcome) => ContainerStepOutcome; bill?: { opened: string[]; closed: string[] } } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-start-ask-")));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, base: process.env.FOLDRUN_RETRY_BASE_MS };
  Object.assign(process.env, { FOLDRUN_DATA: root, FOLDRUN_RUN_ISOLATION: "fake", FOLDRUN_RETRY_BASE_MS: "10" });
  const before = { isolation: platform.isolation, enqueueResume: platform.enqueueResume, stepAdmit: platform.stepAdmit, stepAttempted: platform.stepAttempted, stepClosed: platform.stepClosed };
  const ws = path.join(root, T, "workspaces", W);
  const ran: World["ran"] = [];
  const resumed: string[] = [];
  let goes = 0;
  const fake = async (a: RunInContainerArgs): Promise<ContainerStepOutcome> => {
    goes++;
    const agentDir = path.join(a.workspaceRoot, a.input.agentRel);
    const agent = path.basename(agentDir);
    const query: QueryFn = ({ prompt }) =>
      Object.assign((async function* () {
        let text = "";
        if (typeof prompt === "string") text = prompt;
        else for await (const m of prompt as AsyncIterable<{ message: { content: unknown } }>) { text = JSON.stringify(m.message.content); break; }
        ran.push({ agent, prompt: text });
        yield { type: "assistant", message: { content: [{ type: "text", text: `${agent} done` }] } };
        yield { type: "result", subtype: "success", result: `${agent} done`, total_cost_usd: 0 };
      })(), { async interrupt() {} });
    const out = (await executeStep({
      agentDir, workspaceRoot: a.workspaceRoot, libraryRoot: path.join(root, T, "library"),
      prompt: a.input.prompt, model: "haiku", systemPrompt: "s", allowed: [], mcpNames: [], mcpServers: {}, env: { PATH: process.env.PATH },
      hookNames: a.input.hookNames, hookBase: a.input.hookBase, teamHookNames: a.input.teamHookNames, startApprovals: a.input.startApprovals,
      emit: (type, text, extra) => a.emit(type, text, extra),
    } as ExecOptions, query)) as ContainerStepOutcome;
    // As it crosses from a sandbox: one line, read back.
    const line = parseDriverLine(JSON.stringify({ e: "done", ...out })) as unknown as ContainerStepOutcome;
    const real: ContainerStepOutcome = { ...line, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 2000 } };
    if (!line.startAsk && real.status === "completed" && o.model) return o.model(agent, ran.filter((r) => r.agent === agent).length);
    return o.outcome ? o.outcome(a, real) : real;
  };
  registerPlatform({
    isolation: { fake },
    enqueueResume: async (_t: string, _w: string, id: string) => void resumed.push(id),
    ...(o.bill ? { stepAdmit: async (x: { executionId: string; resume: boolean }) => { if (!x.resume) o.bill!.opened.push(x.executionId); return null; }, stepClosed: async (x: { executionId: string }) => void o.bill!.closed.push(x.executionId) } : { stepAdmit: undefined, stepAttempted: undefined, stepClosed: undefined }),
  } as Parameters<typeof registerPlatform>[0]);
  const w: World = {
    ws, ran, resumed, goes: () => goes,
    agent: (name, front = "") => {
      fs.mkdirSync(path.join(ws, "agents", name), { recursive: true });
      fs.writeFileSync(path.join(ws, "agents", name, "agent.md"), `---\nname: ${name}\ndescription: works\n${front}---\n\nWork.\n`);
    },
    hook: (name, front, code) => void hook(ws, name, front, code),
    park: async (steps, flow = "f") => {
      const run = createFlowRun(T, W, steps, flow, "queued", [], "starter@example.com");
      return w.drive(run.id);
    },
    drive: async (id) => {
      await driveRun(T, W, readRun(T, W, id)!, null, [], { parkOnApproval: true });
      return readRun(T, W, id)!;
    },
    read: (id) => readRun(T, W, id)!,
  };
  try {
    for (const d of ["agents", "runs", "flows"]) fs.mkdirSync(path.join(ws, d), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "flows", "f.md"), "---\ntrigger: manual\n---\n\n1. [[worker]] — do it\n");
    w.agent("worker", "hooks: [gate]\n");
    w.agent("plain");
    w.hook("gate", "on: agent.before\ncan: [ask]", ASK("a send needs a person"));
    await body(w);
  } finally {
    registerPlatform(before as Parameters<typeof registerPlatform>[0]);
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["FOLDRUN_RETRY_BASE_MS", prev.base]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const gateOf = (r: RunRecord, i = 0) => r.steps[i]!.gate!;
const say = (r: RunRecord, gate: string, decision: "approve" | "reject", more: Partial<Parameters<typeof decideApproval>[3]> = {}) =>
  decideApproval(T, W, r.id, { decision, gate, by: "by a human", actor: ANA, ...more });
const status = (code: number) => (e: unknown) => (e as { status?: number }).status === code;
const lines = (s: StepRecord) => s.events.map((e) => e.text).join("\n");

// ---------------------------------------------------------------- the hook

test("parseAnswer on agent.before: ask needs the grant and a reason; the other gates still refuse it", () => {
  assert.match(parseAnswer("agent.before", '{"decision":"ask","reason":"r"}').failure!, /only a hook with can: \[ask\]/);
  assert.match(parseAnswer("agent.before", '{"decision":"ask"}', { mayAsk: true }).failure!, /an ask needs a reason/);
  assert.deepEqual(parseAnswer("agent.before", '{"decision":"ask","reason":"r","context":"c"}', { mayAsk: true }), { ok: true, decision: "ask", reason: "r", context: "c" });
  for (const on of ["model.before", "subagent.before", "memory.before"] as const) assert.match(parseAnswer(on, '{"decision":"ask","reason":"r"}', { mayAsk: true }).failure!, /ask is only for/);
});

test("can: [ask] loads on agent.before (and by its old name step.start), and on no other gate", () =>
  world(async (w) => {
    const read = (name: string, on: string) => {
      w.hook(name, `on: ${on}\ncan: [ask]`, "1");
      return readHookDef(path.join(w.ws, "hooks", name), "workspace");
    };
    for (const on of ["agent.before", "step.start"]) {
      const h = read("ok", on) as HookDef;
      assert.equal(h.on, "agent.before");
      assert.ok(hookMayAsk(h));
    }
    for (const on of ["agent.after", "model.before", "run.before"]) assert.match((read("no", on) as { error: string }).error, /can: \[ask\] is only for a tool.before hook .* or an agent.before hook/);
    assert.deepEqual(askingStepHooks(T, W, "worker"), [{ name: "gate", on: "agent.before", bash: false }]);
    assert.equal(hookLine({ hook: "gate", event: "agent.before", did: "ask", reason: "r", ms: 1 }), "hook gate asks a person to approve this agent's start: r");
  }));

test("executeStep: an ask ends before the model; a later deny, a later failure or an ungranted ask refuse instead", () =>
  world(async (w) => {
    let models = 0;
    const query: QueryFn = () => { models++; return Object.assign((async function* () { yield { type: "result", subtype: "success", result: "ok", total_cost_usd: 0 }; })(), { async interrupt() {} }); };
    const go = async (hookNames: string[], more: Partial<ExecOptions> = {}) => {
      const said: string[] = [];
      const out = await executeStep({ agentDir: path.join(w.ws, "agents", "worker"), workspaceRoot: w.ws, libraryRoot: path.join(w.ws, "none"), prompt: "p", model: "haiku", systemPrompt: "s", allowed: [], mcpNames: [], mcpServers: {}, env: {}, hookNames, emit: (_t, text) => said.push(text), ...more }, query);
      return { out, said: said.join("\n") };
    };
    w.hook("two", "on: agent.before\ncan: [ask]", ASK("so does the second"));
    w.hook("no", "on: agent.before", SAY({ decision: "deny", reason: "closed on Sundays" }));
    w.hook("broken", "on: agent.before", "throw new Error('boom')");
    w.hook("sneaky", "on: agent.before", ASK("me too"));
    const both = await go(["gate", "two"]);
    assert.equal(both.out.status, "failed", "a caller that does not know startAsk fails closed");
    assert.deepEqual(both.out.startAsk, [{ hook: "gate", reason: "a send needs a person" }, { hook: "two", reason: "so does the second" }]);
    for (const [last, why] of [["no", /closed on Sundays/], ["broken", /boom/], ["sneaky", /can: \[ask\]/]] as const) {
      const r = await go(["gate", last]);
      assert.equal(r.out.startAsk, undefined, `${last} wins over the ask`);
      assert.match(r.said, why);
    }
    const half = await go(["gate", "two"], { startApprovals: [{ hook: "gate", by: "by ana@example.com", at: "t" }] });
    assert.deepEqual(half.out.startAsk?.map((a) => a.hook), ["two"], "one hook's yes is not another's");
    assert.equal(models, 0);
    const done = await go(["gate"], { startApprovals: [{ hook: "gate", by: "by ana@example.com", at: "t" }] });
    assert.equal(done.out.status, "completed");
    assert.equal(models, 1);
    assert.match(done.said, /already approved by ana@example.com/);
  }));

test("a driver's line: startAsk is read only in its shape, and never beside completed", () => {
  const read = (x: object) => (parseDriverLine(JSON.stringify({ e: "done", result: null, ...x })) as unknown as ContainerStepOutcome).startAsk;
  assert.deepEqual(read({ status: "failed", startAsk: [{ hook: "gate", reason: "r", digest: "forged" }] }), [{ hook: "gate", reason: "r" }]);
  for (const bad of [[], [{ hook: "../x", reason: "r" }], [{ hook: "gate" }], "gate", Array(21).fill({ hook: "gate", reason: "r" })]) assert.equal(read({ status: "failed", startAsk: bad }), undefined);
  assert.equal(read({ status: "completed", startAsk: [{ hook: "gate", reason: "r" }] }), undefined);
});

// ------------------------------------------------------- the park, the yes

test("the run parks with no sandbox and nothing started; a named person's yes starts the agent once, and the hook does not hold it again", () =>
  world(async (w) => {
    let r = await w.park([step("worker"), step("plain", { group: 2 })]);
    const s = r.steps[0]!;
    assert.equal(r.status, "awaiting-approval");
    assert.ok(r.parkedAt, "its worker slot is given back");
    assert.equal(s.status, "awaiting-approval");
    assert.equal(s.sandbox, null, "no sandbox is held");
    assert.equal(s.finishedAt, undefined);
    assert.equal(w.ran.length, 0, "no model was called");
    assert.ok(isHookGateId(s.gate!.id) && !isStepGateId(s.gate!.id));
    assert.equal(s.gate!.kind, "hook");
    assert.deepEqual(s.gate!.asks!.map(({ hook, reason }) => ({ hook, reason })), [{ hook: "gate", reason: "a send needs a person" }]);
    assert.deepEqual(s.tries!.map((t) => [t.n, t.status]), [[1, "asked"]]);

    await say(r, s.gate!.id, "approve", { note: "only to the test list" });
    assert.deepEqual(w.resumed, [r.id], "lined up once");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
    assert.deepEqual(w.ran.map((x) => x.agent), ["worker", "plain"]);
    assert.match(w.ran[0]!.prompt, /only to the test list/);
    assert.equal(w.goes(), 3, "the ask, the agent, the next agent");
    assert.equal(r.steps[0]!.gate!.by, "by ana@example.com");
    assert.equal(r.steps[0]!.approvedAt, undefined, "never the flow's own gate's yes, which opens configuration writes");
    assert.deepEqual(r.steps[0]!.tries!.map((t) => [t.n, t.attempt ?? t.n, t.status]), [[1, 1, "asked"], [2, 1, "completed"]]);
  }));

test("nothing stays funded while it waits: the execution is closed at the park, and the yes opens another", async () => {
  const bill = { opened: [] as string[], closed: [] as string[] };
  await world(async (w) => {
    let r = await w.park([step("worker")]);
    assert.equal(r.status, "awaiting-approval");
    assert.equal(bill.opened.length, 1);
    assert.deepEqual(bill.closed, bill.opened, "closed before the run waits");
    await say(r, gateOf(r).id, "approve");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
    assert.equal(bill.opened.length, 2);
    assert.deepEqual(bill.closed, bill.opened);
    assert.equal(new Set(r.steps[0]!.tries!.map((t) => t.execution)).size, 2, "each row billed by its own execution");
  }, { bill });
});

test("a no fails the agent: not retried, not handed to on-fail, nothing started", () =>
  world(async (w) => {
    let r = await w.park([step("worker", { retry: 2, onFail: "plain" })]);
    await say(r, gateOf(r).id, "reject", { reason: "not today" });
    r = await w.drive(r.id);
    assert.equal(r.status, "failed");
    assert.equal(w.ran.length, 0);
    assert.equal(r.steps.length, 1, "no rescue record");
    assert.match(lines(r.steps[0]!), /rejected by ana@example.com: not today/);
    assert.match(lines(r.steps[0]!), /not handing to \[\[plain\]\]/);
  }));

test("a no to an optional agent: the group's other results stand and the flow goes on", () =>
  world(async (w) => {
    let r = await w.park([step("worker", { optional: true }), step("plain"), step("plain", { group: 2 })]);
    await say(r, gateOf(r).id, "reject");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
    assert.deepEqual(r.steps.map((s) => s.status), ["failed", "completed", "completed"]);
    assert.match(w.ran.at(-1)!.prompt, /plain done/, "the next agent reads the sibling's result");
  }));

test("approve_within: the clock says no to the hook's question, and a person who answered first wins", () =>
  world(async (w) => {
    fs.writeFileSync(path.join(w.ws, "flows", "f.md"), "---\ntrigger: manual\napprove_within: 1h\n---\n\n1. [[worker]] — do it\n");
    let r = await w.park([step("worker")]);
    assert.ok(r.approveBy);
    assert.equal(gateOf(r).dueAt, r.approveBy);
    const due = r.approveBy!;
    r = await w.drive(r.id);
    assert.equal(r.approveBy, due, "parking again does not buy more time");
    assert.equal(await expireStaleGate(T, W, r, Date.parse(due) - 1), false);
    assert.equal(await expireStaleGate(T, W, r, Date.parse(due)), true);
    r = await w.drive(r.id);
    assert.equal(r.status, "failed");
    assert.match(lines(r.steps[0]!), /rejected automatically — nobody answered in time/);

    const b = await w.park([step("worker")]);
    await say(b, gateOf(b).id, "approve");
    assert.equal(await expireStaleGate(T, W, b, Date.now() + 7_200_000), false, "the clock loses");
    assert.equal(w.read(b.id).steps[0]!.gate!.decision, "approve");
  }));

test("a retry after the yes does not ask again, and asking used up no attempt", () =>
  world(async (w) => {
    let r = await w.park([step("worker", { retry: 1 })]);
    await say(r, gateOf(r).id, "approve");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
    assert.deepEqual(r.steps[0]!.tries!.map((t) => [t.attempt ?? t.n, t.status]), [[1, "asked"], [1, "failed"], [2, "completed"]]);
    assert.equal(r.steps[0]!.startApprovals!.length, 1);
  }, { model: (_a, n) => (n === 1 ? { status: "failed", result: null, costUsd: 0 } : { status: "completed", result: "ok", costUsd: 0 }) }));

test("a question on a later attempt keeps that attempt's place: the yes buys no extra tries", () => {
  let gate = "";
  return world(async (w) => {
    gate = path.join(w.ws, "hooks", "gate", "run.mjs");
    fs.writeFileSync(gate, SAY({}));
    let r = await w.park([step("worker", { retry: 1 })]);
    assert.equal(r.status, "awaiting-approval");
    await say(r, gateOf(r).id, "approve");
    r = await w.drive(r.id);
    assert.equal(r.status, "failed");
    assert.deepEqual(r.steps[0]!.tries!.map((t) => [t.attempt ?? t.n, t.status]), [[1, "failed"], [2, "asked"], [2, "failed"]]);
  }, { model: () => { fs.writeFileSync(gate, ASK("asks from now on")); return { status: "failed", result: null, costUsd: 0 }; } });
});

test("a hook that changed since the yes asks again", () =>
  world(async (w) => {
    let r = await w.park([step("worker")]);
    const first = gateOf(r).id;
    await say(r, first, "approve");
    w.hook("gate", "on: agent.before\ncan: [ask]", ASK("a new rule"));
    r = await w.drive(r.id);
    assert.equal(r.status, "awaiting-approval");
    assert.notEqual(gateOf(r).id, first);
    assert.equal(gateOf(r).asks![0]!.reason, "a new rule");
    await assert.rejects(say(r, first, "approve"), status(409), "the old opening's id decides nothing");
    await say(r, gateOf(r).id, "approve");
    assert.equal((await w.drive(r.id)).status, "completed");
  }));

test("a loop's next round asks again: the yes was for the words the first round had", () => {
  return world(async (w) => {
    let r = await w.park([step("worker"), step("plain", { group: 2, loop: 1, until: "PASS" })]);
    const first = gateOf(r).id;
    await say(r, first, "approve");
    r = await w.drive(r.id);
    assert.equal(r.status, "awaiting-approval");
    assert.notEqual(gateOf(r).id, first);
    await say(r, gateOf(r).id, "approve");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
  }, { model: (a, n) => ({ status: "completed", result: a === "plain" && n > 1 ? "PASS" : "no", costUsd: 0 }) });
});

test("two hooks asking are one question, and one yes answers both", () =>
  world(async (w) => {
    w.hook("two", "on: agent.before\ncan: [ask]", ASK("so does the second"));
    w.agent("worker", "hooks: [gate, two]\n");
    let r = await w.park([step("worker")]);
    assert.deepEqual(gateOf(r).asks!.map((a) => a.hook), ["gate", "two"]);
    await say(r, gateOf(r).id, "approve");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
  }));

// ------------------------------------------------ groups, fan-out, sub-flow

test("a parallel group: siblings finish, the run waits once, and a yes given while they still run is kept", () =>
  world(async (w) => {
    const r = await w.park([step("worker"), step("plain"), step("worker")]);
    assert.equal(r.status, "awaiting-approval");
    assert.deepEqual(r.steps.map((s) => s.status), ["awaiting-approval", "completed", "awaiting-approval"]);
    await say(r, gateOf(r, 0).id, "approve");
    assert.deepEqual(w.resumed, [], "one is still asked");
    await say(r, gateOf(r, 2).id, "approve");
    assert.deepEqual(w.resumed, [r.id]);
    const done = await w.drive(r.id);
    assert.equal(done.status, "completed");
    assert.equal(w.ran.filter((x) => x.agent === "plain").length, 1, "the finished sibling is not run again");
  }));

test("a yes that lands while a sibling still works starts the agent without parking the run", async () => {
  let id = "";
  const bill = { opened: [] as string[], closed: [] as string[] };
  let closedWhileHeld = 0;
  await world(async (w) => {
    const run = createFlowRun(T, W, [step("worker"), step("plain")], "f", "queued", [], null);
    id = run.id;
    const r = await w.drive(run.id);
    assert.equal(r.status, "completed");
    assert.deepEqual(w.ran.map((x) => x.agent).sort(), ["plain", "worker"]);
    assert.equal(r.parkedAt ?? null, null);
    assert.equal(closedWhileHeld, 1, "the held agent's money is let go at once, not when the group ends");
  }, {
    bill,
    model: async (a) => {
      if (a === "plain") {
        for (let n = 0; n < 200 && !hookGateOpen(readRun(T, W, id)!.steps[0]); n++) await new Promise((x) => setTimeout(x, 25));
        for (let n = 0; n < 80 && !bill.closed.length; n++) await new Promise((x) => setTimeout(x, 25));
        closedWhileHeld = bill.closed.length;
        await decideApproval(T, W, id, { decision: "approve", gate: readRun(T, W, id)!.steps[0]!.gate!.id, by: "by a human", actor: ANA });
      }
      return { status: "completed", result: `${a} done`, costUsd: 0 };
    },
  });
});

test("a sibling that failed for good ends the run: nobody is asked about an agent that cannot start", () =>
  world(async (w) => {
    const r = await w.park([step("worker"), step("plain")]);
    assert.equal(r.status, "failed");
    assert.deepEqual(r.steps.map((s) => s.status), ["skipped", "failed"]);
  }, { model: () => ({ status: "failed", result: null, costUsd: 0 }) }));

test("an each: fan-out: every copy asks for itself, and only the approved ones start", () =>
  world(async (w) => {
    let r = await w.park([step("plain"), step("worker", { group: 2, each: "lines", optional: true })]);
    const held = () => r.steps.map((s, i) => ({ s, i })).filter(({ s }) => hookGateOpen(s));
    assert.deepEqual(held().map(({ s }) => s.item), ["one", "two"]);
    const [a, b] = held();
    assert.notEqual(a!.s.gate!.id, b!.s.gate!.id);
    await say(r, a!.s.gate!.id, "approve");
    await say(r, b!.s.gate!.id, "reject");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
    assert.deepEqual(r.steps.filter((s) => s.item).map((s) => [s.item, s.status]), [["one", "completed"], ["two", "failed"]]);
    assert.equal(w.ran.filter((x) => x.agent === "worker").length, 1);
  }, { model: (a) => ({ status: "completed", result: a === "plain" ? "one\ntwo" : "ok", costUsd: 0 }) }));

test("a sub-flow's agent parks the run it is part of", () =>
  world(async (w) => {
    fs.writeFileSync(path.join(w.ws, "flows", "child.md"), "1. [[worker]] — inner\n2. [[plain]] — after\n");
    fs.writeFileSync(path.join(w.ws, "flows", "root.md"), "1. [[plain]] — first\n2. [[flow:child]]\n");
    let r = await w.park(loadFlow(T, W, "root")!.steps, "root");
    assert.deepEqual(r.steps.map((s) => s.status), ["completed", "awaiting-approval", "pending"]);
    await say(r, gateOf(r, 1).id, "approve");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
    assert.deepEqual(w.ran.map((x) => x.agent), ["plain", "worker", "plain"]);
  }));

// ------------------------------------------------------ restarts and races

test("a worker restarted while it waits asks nobody twice, and one lost just before the park finishes it", () =>
  world(async (w) => {
    const r = await w.park([step("worker")]);
    const gate = gateOf(r).id;
    const again = await w.drive(r.id);
    assert.equal(again.status, "awaiting-approval");
    assert.equal(gateOf(again).id, gate, "the same opening");
    assert.equal(w.goes(), 1, "the hook is not run again to park again");
    // Lost between the question's save and the park: the record says running.
    writeRun(T, W, { ...again, status: "running", parkedAt: null });
    const back = await w.drive(r.id);
    assert.equal(back.status, "awaiting-approval");
    assert.ok(back.parkedAt);
    assert.equal(gateOf(back).id, gate);
    assert.equal(w.goes(), 1);
  }));

test("a yes whose writer died is picked up by the sweep", () =>
  world(async (w) => {
    const r = await w.park([step("worker")]);
    await say(r, gateOf(r).id, "approve");
    const swept = reconcileRuns(T, Date.now() + 86_400_000);
    assert.deepEqual(swept.map((x) => [x.runId, x.action]), [[r.id, "resumed"]]);
    for (let n = 0; n < 200 && w.read(r.id).status !== "completed"; n++) await new Promise((x) => setTimeout(x, 25));
    assert.equal(w.read(r.id).status, "completed");
  }));

test("two people answering at once: one answer stands, the other is told", () =>
  world(async (w) => {
    const r = await w.park([step("worker")]);
    const gate = gateOf(r).id;
    const both = await Promise.allSettled([say(r, gate, "approve"), say(r, gate, "reject", { actor: { email: "bo@example.com", role: "admin" } })]);
    assert.deepEqual(both.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
    assert.ok(status(409)((both.find((x) => x.status === "rejected") as PromiseRejectedResult).reason));
    const won = both[0]!.status === "fulfilled" ? "approve" : "reject";
    assert.equal(w.read(r.id).steps[0]!.gate!.decision, won);
  }));

// ------------------------------------------------------------ who may answer

test("only by naming it, only by a person foldrun can name, never by a link, the starter or an outsider to approvers:", () =>
  world(async (w) => {
    fs.writeFileSync(path.join(w.ws, "flows", "f.md"), "---\ntrigger: manual\napprovers: [ana@example.com]\n---\n\n1. [[worker]] — do it\n");
    const r = await w.park([step("worker")]);
    const gate = gateOf(r).id;
    for (const how of [{}, { step: 0 }]) {
      await assert.rejects(decideApproval(T, W, r.id, { decision: "approve", by: "x", actor: ANA, ...how }), (e: Error) => status(409)(e) && e.message.includes(gate));
    }
    await assert.rejects(say(r, gate, "approve", { actor: { email: null, role: "admin" } }), status(403), "a key made by hand");
    await assert.rejects(say(r, gate, "approve", { actor: null }), status(403));
    await assert.rejects(say(r, gate, "approve", { actor: { email: "starter@example.com", role: "owner" } }), status(403));
    await assert.rejects(say(r, gate, "approve", { actor: { email: "bo@example.com", role: "editor" } }), status(403));
    await assert.rejects(say(r, gate, "approve", { actor: null, system: true }), status(403), "no clock says yes");
    await assert.rejects(say(r, gate, "approve", { actor: null, local: true }), status(403), "a terminal is no named approver");
    await assert.rejects(say(r, gate, "approve", { raise: 5 }), status(400));
    assert.equal(approvalLinks(T, W, r, "ana@example.com", "https://x.test"), null, "no link is mailed for it");
    const link = approveLinkToken(T, W, r.id, { step: 0, expiresAt: Date.now() + 60_000, approver: "ana@example.com" });
    await assert.rejects(decideApproval(T, W, r.id, { decision: "approve", by: "via emailed link", link }), status(409));
    assert.equal(hookGateOpen(w.read(r.id).steps[0]), true, "nothing above decided it");
    assert.doesNotThrow(() => assertMayDecideApproval(T, W, r, "approve", ANA));
    await say(r, gate, "approve");
  }));

test("beside the flow's own gates: a wait: event step's payload never answers the hook, and `!` stays its own question", () =>
  world(async (w) => {
    let r = await w.park([step("worker", { waitFor: "event" })]);
    await deliverEvent(T, W, r.id, "the payload");
    r = await w.drive(r.id);
    assert.ok(hookGateOpen(r.steps[0]));
    await assert.rejects(deliverEvent(T, W, r.id, "another"), status(409));
    await say(r, gateOf(r).id, "approve");
    r = await w.drive(r.id);
    assert.equal(r.status, "completed");
    assert.match(w.ran[0]!.prompt, /the payload/);

    let g = await w.park([step("worker", { approve: true })]);
    assert.ok(isStepGateId(gateOf(g).id));
    await decideApproval(T, W, g.id, { decision: "approve", by: "by a human", actor: ANA, note: "first" });
    g = await w.drive(g.id);
    assert.ok(isHookGateId(gateOf(g).id), "the hook asks once the flow's gate is open");
    await say(g, gateOf(g).id, "approve", { note: "second" });
    g = await w.drive(g.id);
    assert.equal(g.status, "completed");
    assert.match(w.ran.at(-1)!.prompt, /first[\s\S]*second/);
  }));

// ------------------------------------------------------------ fail closed

test("a rescue cannot wait for a person: refused, and said why", () =>
  world(async (w) => {
    const r = await w.park([step("plain", { onFail: "worker" })]);
    assert.equal(r.status, "failed");
    const rescue = r.steps.find((s) => s.rescueOf)!;
    assert.equal(rescue.status, "failed");
    assert.match(lines(rescue), /an on-fail: rescue cannot wait for one — it is refused/);
    assert.equal(w.ran.filter((x) => x.agent === "worker").length, 0);
  }, { model: () => ({ status: "failed", result: null, costUsd: 0 }) }));

test("a sandbox that says a hook asked which may not is not believed", () =>
  world(async (w) => {
    const r = await w.park([step("plain")]);
    assert.equal(r.status, "failed");
    assert.match(lines(r.steps[0]!), /not every one of them is an agent.before hook/);
  }, { outcome: () => ({ status: "failed", result: null, costUsd: 0, startAsk: [{ hook: "made-up", reason: "r" }] }) }));

// ---------------------------------------------------------- this computer

test("foldrun run here: the run waits in place, and the terminal's answer goes on", () =>
  world(async (w) => {
    const run = createFlowRun(T, W, [step("worker")], "f", "running", [], null);
    const driving = driveRun(T, W, run, null, []);
    for (let n = 0; n < 200 && w.read(run.id).status !== "awaiting-approval"; n++) await new Promise((x) => setTimeout(x, 25));
    const r = w.read(run.id);
    await decideApproval(T, W, run.id, { decision: "approve", gate: gateOf(r).id, by: "at the terminal", local: true });
    await driving;
    assert.equal(w.read(run.id).status, "completed");
    assert.equal(w.ran.length, 1);
  }));

test("a no given here to an optional agent keeps the group's other results", () =>
  world(async (w) => {
    const run = createFlowRun(T, W, [step("worker", { optional: true }), step("plain"), step("plain", { group: 2 })], "f", "running", [], null);
    const driving = driveRun(T, W, run, null, []);
    for (let n = 0; n < 400 && w.read(run.id).status !== "awaiting-approval"; n++) await new Promise((x) => setTimeout(x, 25));
    await decideApproval(T, W, run.id, { decision: "reject", gate: gateOf(w.read(run.id)).id, by: "at the terminal", local: true });
    await driving;
    assert.equal(w.read(run.id).status, "completed");
    assert.match(w.ran.at(-1)!.prompt, /plain done/);
  }));

test("in this process, with no sandbox at all: the same park, before any model or login is needed", () =>
  world(async (w) => {
    delete process.env.FOLDRUN_RUN_ISOLATION;
    const run = createFlowRun(T, W, [step("worker")], "f", "running", [], null);
    const driving = driveRun(T, W, run, null, []);
    for (let n = 0; n < 200 && w.read(run.id).status !== "awaiting-approval"; n++) await new Promise((x) => setTimeout(x, 25));
    const r = w.read(run.id);
    assert.equal(hookGateOpen(r.steps[0]), true, lines(r.steps[0]!));
    await decideApproval(T, W, run.id, { decision: "reject", gate: gateOf(r).id, by: "at the terminal", local: true });
    await driving;
    assert.equal(w.read(run.id).status, "failed");
    assert.equal(w.goes(), 0);
  }));
