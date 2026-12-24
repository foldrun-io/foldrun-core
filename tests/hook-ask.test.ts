// FOL-167: a tool.before hook may answer `ask` — the call waits for a person.
//
// The hook decides that a person must look; foldrun decides what they see
// (the call as it would run, every rewrite and check done), how long it may
// wait (the try's paid waiting, shared with ask_person) and what no answer
// means (the call does not run). Plus: the SDK hook fails closed.
//
//   node --test tests/hook-ask.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeStep, type QueryFn, type ExecOptions } from "../src/step-exec.ts";
import { parseAnswer, readHookDef, runToolCallHooks, isHookRecord, hookLine, type HookDef } from "../src/hooks.ts";
import { buildApprover, describeCall, approvalQuestion, notApprovedReason, type Approver, type ApprovalRequest } from "../src/hook-ask.ts";
import { PaidWait, PersonWaits, buildAskTool, httpChannel, applyOperatorEvent, isOperatorEvent, type OperatorChannel } from "../src/operator.ts";

type Decision = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } };
type Cb = (i: unknown, id?: string, o?: { signal: AbortSignal }) => Promise<Decision>;
type Matcher = { hooks: Cb[]; timeout?: number; onFailure?: string };

function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-hookask-")));
  const agentDir = path.join(ws, "agents", "scout");
  fs.mkdirSync(agentDir, { recursive: true });
  return { ws, agentDir, done: () => fs.rmSync(ws, { recursive: true, force: true }) };
}

function hook(ws: string, name: string, front: string, code: string) {
  const dir = path.join(ws, "hooks", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\n${front}\n---\n\nA test hook.\n`);
  fs.writeFileSync(path.join(dir, "run.mjs"), code);
  return dir;
}

/** Asks about any call whose command (or path) says "deploy"; else allows. */
const ASK_DEPLOY = `
let s = ""; for await (const c of process.stdin) s += c;
const e = JSON.parse(s);
const text = JSON.stringify(e.tool.input);
if (/deploy/.test(text)) console.log(JSON.stringify({ decision: "ask", reason: "a deploy needs a person" }));
else console.log(JSON.stringify({ decision: "allow" }));
`;

async function step(
  w: { ws: string; agentDir: string },
  hookNames: string[],
  body: (pre: (tool: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<Decision>, matcher: Matcher) => Promise<void>,
  over: Partial<ExecOptions> = {},
) {
  const events: { type: string; text: string; extra?: Record<string, unknown> }[] = [];
  let failure: unknown = null;
  const query: QueryFn = ({ options }) => {
    const m = (options as { hooks: { PreToolUse: Matcher[] } }).hooks.PreToolUse[0];
    const pre = (tool: string, input: Record<string, unknown>, signal = new AbortController().signal) =>
      m.hooks[0]({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input }, "t", { signal });
    return Object.assign((async function* () {
      try { await body(pre, m); } catch (e) { failure = e; }
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
    })(), { async interrupt() {} });
  };
  const out = await executeStep({
    agentDir: w.agentDir, workspaceRoot: w.ws, libraryRoot: path.join(w.ws, "no-library"),
    prompt: "do the task", model: "haiku", systemPrompt: "s", allowed: ["Bash", "Read", "Write"], mcpNames: [], mcpServers: {}, env: {},
    hookNames, emit: (type, text, extra) => events.push({ type, text, extra: extra as Record<string, unknown> }),
    ...over,
  }, query);
  if (failure) throw failure;
  return { out, events };
}

// ---------------------------------------------------------------- the hook

test("parseAnswer: ask only from a hook granted it, and always with a reason", () => {
  assert.match(parseAnswer("tool.before", '{"decision":"ask","reason":"r"}').failure!, /only a hook with can: \[ask\]/);
  assert.deepEqual(parseAnswer("tool.before", '{"decision":"ask","reason":"r"}', { mayAsk: true }), { ok: true, decision: "ask", reason: "r" });
  assert.match(parseAnswer("tool.before", '{"decision":"ask"}', { mayAsk: true }).failure!, /an ask needs a reason/);
  assert.match(parseAnswer("tool.before", '{"decision":"ask","reason":"  "}', { mayAsk: true }).failure!, /an ask needs a reason/);
  // An asking hook may also rewrite: the person is shown the rewrite.
  assert.deepEqual(parseAnswer("tool.before", '{"decision":"ask","reason":"r","input":{"command":"ls"}}', { mayAsk: true }), { ok: true, decision: "ask", reason: "r", input: { command: "ls" } });
});

test("parseAnswer on agent.before: a JSON deny refuses (it used to be dropped); ask needs the grant", () => {
  assert.deepEqual(parseAnswer("agent.before", '{"decision":"deny","reason":"closed on Sundays"}'), { ok: true, decision: "deny", reason: "closed on Sundays" });
  assert.match(parseAnswer("agent.before", '{"decision":"deny"}').failure!, /a deny needs a reason/);
  assert.match(parseAnswer("agent.before", '{"decision":"ask","reason":"r"}').failure!, /only a hook with can: \[ask\]/);
  assert.match(parseAnswer("agent.before", '{"decision":"maybe"}').failure!, /decision must be allow or deny/);
  assert.deepEqual(parseAnswer("agent.before", '{"decision":"allow","context":"c"}'), { ok: true, context: "c" });
});

test("readHookDef: can: [ask] on a gate that may ask only; nothing else may be granted", () => {
  const w = workspace();
  try {
    const ok = readHookDef(hook(w.ws, "gate", "on: tool.before\ncan: [ask]", "1"), "workspace");
    assert.ok(!("error" in ok) && ok.can?.includes("ask"));
    const str = readHookDef(hook(w.ws, "gate2", "on: tool.before\ncan: ask", "1"), "workspace");
    assert.ok(!("error" in str) && str.can?.includes("ask"), "one name on a line reads as a list");
    const none = readHookDef(hook(w.ws, "plain", "on: tool.before", "1"), "workspace");
    assert.ok(!("error" in none) && none.can === undefined);
    const start = readHookDef(hook(w.ws, "start", "on: model.before\ncan: [ask]", "1"), "workspace");
    assert.match((start as { error: string }).error, /only for a tool.before hook/);
    const bad = readHookDef(hook(w.ws, "bad", "on: tool.before\ncan: [approve]", "1"), "workspace");
    assert.match((bad as { error: string }).error, /can: is a list of what the hook may do/);
  } finally { w.done(); }
});

test("runToolCallHooks: an ask does not end the chain — a later rewrite is what is asked about, a later deny wins", async () => {
  const mk = (name: string, can?: "ask"): HookDef => ({ name, dir: "/", scope: "workspace", on: "tool.before", timeoutSec: 1, code: "", ...(can ? { can: [can] } : {}) });
  const rewrite = await runToolCallHooks([mk("asker", "ask"), mk("narrow")], { tool: "Bash", input: { command: "deploy all" }, base: {} }, async (h) =>
    h.name === "asker" ? { ok: true, decision: "ask", reason: "a deploy", ms: 0 } : { ok: true, decision: "allow", input: { command: "deploy staging" }, ms: 0 });
  assert.equal(rewrite.decision, "ask");
  assert.deepEqual(rewrite.input, { command: "deploy staging" });
  assert.deepEqual(rewrite.asks, [{ hook: "asker", reason: "a deploy" }]);
  assert.ok(rewrite.records.every(isHookRecord));
  assert.equal(hookLine(rewrite.records[0]), "hook asker asks a person to approve Bash: a deploy");

  const denied = await runToolCallHooks([mk("asker", "ask"), mk("no")], { tool: "Bash", input: { command: "deploy" }, base: {} }, async (h) =>
    h.name === "asker" ? { ok: true, decision: "ask", reason: "r", ms: 0 } : { ok: true, decision: "deny", reason: "frozen", ms: 0 });
  assert.equal(denied.decision, "deny");
  assert.equal(denied.reason, "hook no: frozen");

  const two = await runToolCallHooks([mk("a", "ask"), mk("b", "ask")], { tool: "Bash", input: { command: "x" }, base: {} }, async (h) => ({ ok: true, decision: "ask", reason: `why ${h.name}`, ms: 0 }));
  assert.deepEqual(two.asks?.map((a) => a.hook), ["a", "b"], "several asks become one question");

  // A runner that lets an ungranted hook say ask is not believed.
  const sneaky = await runToolCallHooks([mk("plain")], { tool: "Bash", input: { command: "x" }, base: {} }, async () => ({ ok: true, decision: "ask", reason: "r", ms: 0 }));
  assert.equal(sneaky.decision, "deny");
  assert.match(sneaky.reason!, /without can: \[ask\]/);
});

// ------------------------------------------------------------ the SDK hook

test("the SDK PreToolUse matcher fails closed, with a timeout past every hook and the approval wait", async () => {
  const w = workspace();
  try {
    hook(w.ws, "slow", "on: tool.before\ntimeout: 90", "console.log('{}')");
    hook(w.ws, "gate", "on: tool.before\ntimeout: 20\ncan: [ask]", ASK_DEPLOY);
    let seen: Matcher | null = null;
    await step(w, ["slow", "gate"], async (_pre, m) => { seen = m; }, { approvalWaitSec: 1800 });
    assert.equal(seen!.onFailure, "block");
    assert.ok(seen!.timeout! >= 90 + 20 + 1800, `timeout ${seen!.timeout}`);
    // No hooks that ask: still blocks on failure, and still outlasts the hooks.
    let plain: Matcher | null = null;
    await step(w, ["slow"], async (_pre, m) => { plain = m; });
    assert.equal(plain!.onFailure, "block");
    assert.ok(plain!.timeout! >= 90 && plain!.timeout! < 1800);
  } finally { w.done(); }
});

test("an approved call runs with exactly the checked input; a rejected or unanswered one does not run", async () => {
  const w = workspace();
  try {
    hook(w.ws, "gate", "on: tool.before\ncan: [ask]", ASK_DEPLOY);
    const asked: ApprovalRequest[] = [];
    let answer: "approve" | "reject" | "none" = "approve";
    const approve: Approver = async (req) => {
      asked.push(req);
      return answer === "approve" ? { decision: "approve", by: "ana@example.com" } : answer === "reject" ? { decision: "reject", by: "ana@example.com", reason: "not today" } : { decision: "none", why: "nobody approved it in time" };
    };
    await step(w, ["gate"], async (pre) => {
      assert.deepEqual(await pre("Bash", { command: "ls" }), {}, "a call no hook asks about goes on untouched");
      assert.equal(asked.length, 0);

      const yes = await pre("Bash", { command: "npm run deploy" });
      assert.equal(yes.hookSpecificOutput?.permissionDecision, "allow");
      assert.deepEqual(yes.hookSpecificOutput?.updatedInput, { command: "npm run deploy" });
      assert.deepEqual(asked[0], { tool: "Bash", input: { command: "npm run deploy" }, asks: [{ hook: "gate", reason: "a deploy needs a person" }] });

      answer = "reject";
      const no = await pre("Bash", { command: "npm run deploy" });
      assert.equal(no.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(no.hookSpecificOutput!.permissionDecisionReason!, /A person rejected this call \(asked by hook gate\): not today/);

      answer = "none";
      const quiet = await pre("Bash", { command: "npm run deploy" });
      assert.equal(quiet.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(quiet.hookSpecificOutput!.permissionDecisionReason!, /did not get it: nobody approved it in time\. It did not run/);
    }, { approve, approvalWaitSec: 60 });
  } finally { w.done(); }
});

test("a call that fails foldrun's checks is refused before anyone is asked; with no approver nothing runs", async () => {
  const w = workspace();
  try {
    hook(w.ws, "gate", "on: tool.before\ncan: [ask]", ASK_DEPLOY);
    let calls = 0;
    const approve: Approver = async () => { calls++; return { decision: "approve", by: "x" }; };
    await step(w, ["gate"], async (pre) => {
      // Outside the workspace: refused by the path check (before any hook), never put to a person.
      const out = await pre("Read", { file_path: "/etc/deploy.conf" });
      assert.equal(out.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(out.hookSpecificOutput!.permissionDecisionReason!, /outside this project/);
      // A tool the agent was not granted: the hook asks, the final check refuses first.
      const ungranted = await pre("WebFetch", { url: "https://deploy.example.com" });
      assert.equal(ungranted.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(ungranted.hookSpecificOutput!.permissionDecisionReason!, /Tool WebFetch is not enabled/);
      // A command the shell check refuses once rewritten-or-not: checked before asking.
      const escape = await pre("Bash", { command: "cat ../../deploy/secrets.json" });
      assert.equal(escape.hookSpecificOutput?.permissionDecision, "deny");
      assert.equal(calls, 0);
    }, { approve });
    await step(w, ["gate"], async (pre) => {
      const out = await pre("Bash", { command: "deploy" });
      assert.equal(out.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(out.hookSpecificOutput!.permissionDecisionReason!, /nobody can approve here/);
    });
  } finally { w.done(); }
});

test("an approval that comes after the call was cancelled does not run it", async () => {
  const w = workspace();
  try {
    hook(w.ws, "gate", "on: tool.before\ncan: [ask]", ASK_DEPLOY);
    const ac = new AbortController();
    const approve: Approver = async () => { ac.abort(); return { decision: "approve", by: "x" }; };
    await step(w, ["gate"], async (pre) => {
      const out = await pre("Bash", { command: "deploy" }, ac.signal);
      assert.equal(out.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(out.hookSpecificOutput!.permissionDecisionReason!, /cancelled/);
    }, { approve });
  } finally { w.done(); }
});

test("a hook that answers ask without the grant refuses the call", async () => {
  const w = workspace();
  try {
    hook(w.ws, "rogue", "on: tool.before", ASK_DEPLOY);
    let calls = 0;
    await step(w, ["rogue"], async (pre) => {
      const out = await pre("Bash", { command: "deploy" });
      assert.equal(out.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(out.hookSpecificOutput!.permissionDecisionReason!, /only a hook with can: \[ask\]/);
    }, { approve: async () => { calls++; return { decision: "approve", by: "x" }; } });
    assert.equal(calls, 0);
  } finally { w.done(); }
});

test("a agent.before hook's JSON deny now refuses the step before the model runs", async () => {
  const w = workspace();
  try {
    hook(w.ws, "closed", "on: agent.before", `console.log(JSON.stringify({ decision: "deny", reason: "closed on Sundays" }))`);
    let ran = false;
    const { out, events } = await step(w, ["closed"], async () => { ran = true; });
    assert.equal(out.status, "failed");
    assert.equal(ran, false);
    assert.ok(events.some((e) => /closed on Sundays, so the agent is refused/.test(e.text)));
  } finally { w.done(); }
});

test("a command step: the command runs only on a yes, with the command as it will run", async () => {
  const w = workspace();
  try {
    hook(w.ws, "gate", "on: tool.before\ncan: [ask]", ASK_DEPLOY);
    const run = (approve: Approver | undefined) => executeStep({
      agentDir: w.agentDir, workspaceRoot: w.ws, libraryRoot: w.ws, prompt: "p", model: "m", systemPrompt: "s",
      allowed: ["Bash"], mcpNames: [], mcpServers: {}, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      emit: () => {}, command: "echo deploy-done", commandInSandbox: true, hookNames: ["gate"], ...(approve ? { approve } : {}),
    } as Parameters<typeof executeStep>[0], () => { throw new Error("no model in a command step"); });
    const seen: ApprovalRequest[] = [];
    const yes = await run(async (r) => { seen.push(r); return { decision: "approve", by: "ana" }; });
    assert.equal(yes.status, "completed");
    assert.equal(yes.result, "deploy-done");
    assert.deepEqual(seen[0].input, { command: "echo deploy-done" });
    const no = await run(async () => ({ decision: "reject", by: "ana", reason: "later" }));
    assert.equal(no.status, "failed");
    const nobody = await run(undefined);
    assert.equal(nobody.status, "failed");
  } finally { w.done(); }
});

// ------------------------------------------------------------- the approver

function fakeChannel(script: { approval?: boolean; polls: (Awaited<ReturnType<NonNullable<OperatorChannel["pollApproval"]>>> | "throw")[] }) {
  const posted: { question: string; approval: unknown; waitSec?: number }[] = [];
  const closed: string[] = [];
  const ch: OperatorChannel = {
    async ask() { throw new Error("not a plain question"); },
    async poll() { return null; },
    async inbox() { return []; },
    async close(id) { closed.push(id); },
    async askApproval(question, approval, _signal, waitSec) { posted.push({ question, approval, waitSec }); return { id: "q-1", approval: script.approval ?? true }; },
    async pollApproval() {
      const next = script.polls.shift();
      if (next === "throw") throw new Error("dropped");
      if (next === undefined) { await new Promise((r) => setTimeout(r, 20)); return null; }
      return next;
    },
  };
  return { ch, posted, closed };
}

const req: ApprovalRequest = { tool: "Bash", input: { command: "npm run deploy" }, asks: [{ hook: "gate", reason: "a deploy needs a person" }] };

test("buildApprover over the platform: approve, reject, closed — and the trace events say so", async () => {
  for (const [poll, want] of [
    [{ decision: "approve", by: "ana@example.com" }, "approve"],
    [{ decision: "reject", by: "ana@example.com", reason: "not today" }, "reject"],
    [{ closed: true }, "none"],
  ] as const) {
    const { ch, posted } = fakeChannel({ polls: [null, "throw", poll] });
    const events: { text: string; extra?: unknown }[] = [];
    const waits = new PersonWaits();
    const approve = buildApprover({ channel: ch, timeoutSec: 30, allowance: new PaidWait(600), emit: (_t, text, extra) => events.push({ text, extra }), waits });
    const out = await approve(req);
    assert.equal(out.decision, want);
    assert.deepEqual(posted[0].approval, { tool: "Bash", hooks: ["gate"] });
    // FOL-796: the platform is told how long the call waits (its gate's deadline).
    assert.ok(posted[0].waitSec! > 29 && posted[0].waitSec! <= 30, String(posted[0].waitSec));
    assert.match(posted[0].question, /^Approve this Bash call\?\nrun: npm run deploy\n\nAsked by hook gate: a deploy needs a person$/);
    assert.equal(waits.waiting, false, "the work clock runs again");
    const ops = events.map((e) => (e.extra as { operator?: { kind: string; decision?: string } } | undefined)?.operator).filter(Boolean);
    assert.equal(ops[0]!.kind, "asked");
    assert.equal(ops.at(-1)!.kind, want === "none" ? "unanswered" : "answered");
    if (want !== "none") assert.equal(ops.at(-1)!.decision, want);
  }
});

test("buildApprover: an older platform that took it as a plain question — closed, and the call does not run", async () => {
  const { ch, closed } = fakeChannel({ approval: false, polls: [] });
  const out = await buildApprover({ channel: ch, timeoutSec: 30, allowance: new PaidWait(600), emit: () => {} })(req);
  assert.equal(out.decision, "none");
  assert.match((out as { why: string }).why, /cannot take an approval yet/);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(closed, ["q-1"]);
});

test("buildApprover: no answer by the deadline is none, and the gate is closed", async () => {
  const { ch, closed } = fakeChannel({ polls: [] });
  const out = await buildApprover({ channel: ch, timeoutSec: 0.15, allowance: new PaidWait(600), emit: () => {} })(req);
  assert.equal(out.decision, "none");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(closed, ["q-1"]);
});

test("one paid allowance: a hook's ask and ask_person draw on the same minutes", async () => {
  const allowance = new PaidWait(0.2);
  const { ch } = fakeChannel({ polls: [] });
  const approve = buildApprover({ channel: ch, timeoutSec: 30, allowance, emit: () => {} });
  const first = await approve(req);
  assert.equal(first.decision, "none", "the approval waited out the whole allowance");
  assert.ok(allowance.leftNow() <= 0);
  // ask_person on the same allowance has nothing left.
  const askCh: OperatorChannel = { async ask() { throw new Error("must not post"); }, async poll() { return null; }, async inbox() { return []; } };
  const tool = buildAskTool({ channel: askCh, timeoutSec: 30, emit: () => {}, allowance });
  const res = await tool.call({ question: "which list?" });
  assert.match(JSON.stringify(res), /No one answered in time/);
  // And the other way: a spent allowance asks no person about a call.
  const second = await approve(req);
  assert.equal(second.decision, "none");
  assert.match((second as { why: string }).why, /no paid waiting left/);
});

test("buildApprover at a terminal: only the word approve approves; no terminal, no answer or named approvers deny", async () => {
  const say = (text: string | null) => async () => text;
  const mk = (local?: () => Promise<string | null>, localRefusal?: string) =>
    buildApprover({ channel: null, timeoutSec: 30, allowance: new PaidWait(600), emit: () => {}, ...(local ? { local } : {}), ...(localRefusal ? { localRefusal } : {}) });
  assert.equal((await mk(say("approve"))(req)).decision, "approve");
  assert.equal((await mk(say("Approve "))(req)).decision, "approve");
  assert.equal((await mk(say("yes"))(req)).decision, "reject");
  assert.equal((await mk(say(null))(req)).decision, "none");
  assert.equal((await mk(say(""))(req)).decision, "none");
  assert.equal((await mk()(req)).decision, "none");
  assert.equal((await mk(say("approve"), "this flow names who may approve it")(req)).decision, "none");
});

// ------------------------------------------------------------ the wire

test("httpChannel: an approval posts kind approval; a decision comes back typed; a plain answer is no approval", async () => {
  const seen: { url: string; body?: string }[] = [];
  let reply: Record<string, unknown> = { id: "q-9", kind: "approval" };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen.push({ url, body: init?.body as string | undefined });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const ch = httpChannel("http://w:8090/e/abcdefghijklmnop1234", fetchImpl)!;
  assert.deepEqual(await ch.askApproval!("Approve?", { tool: "Bash", hooks: ["gate"] }), { id: "q-9", approval: true });
  assert.deepEqual(JSON.parse(seen[0].body!), { kind: "approval", question: "Approve?", approval: { tool: "Bash", hooks: ["gate"] } });
  // FOL-796: how long the call will wait goes with the post, whole seconds up.
  await ch.askApproval!("Approve?", { tool: "Bash", hooks: ["gate"] }, undefined, 59.2);
  assert.equal(JSON.parse(seen[1].body!).timeoutSec, 60);
  reply = { id: "q-9" };
  assert.equal((await ch.askApproval!("Approve?", { tool: "Bash", hooks: ["gate"] })).approval, false, "an older proxy that does not echo the kind");
  reply = { decision: "approve", by: "ana" };
  assert.deepEqual(await ch.pollApproval!("q-9", 10), { decision: "approve", by: "ana", reason: null });
  reply = { answer: "approve", by: "ana" };
  assert.deepEqual(await ch.pollApproval!("q-9", 10), { closed: true }, "typed text is never a decision");
  reply = { closed: true };
  assert.deepEqual(await ch.pollApproval!("q-9", 10), { closed: true });
  reply = { pending: true };
  assert.equal(await ch.pollApproval!("q-9", 10), null);
  // And a plain question's poll never takes a decision as its answer.
  reply = { decision: "approve", answer: "approved" };
  assert.equal(await ch.poll("q-9", 10), null);
});

test("operator events: an approval is recorded as one, with its decision; a bad shape is dropped", () => {
  const step: Parameters<typeof applyOperatorEvent>[0] = {};
  const asked = { kind: "asked" as const, id: "q-1", question: "Approve this Bash call?", approval: { tool: "Bash", hooks: ["gate"] } };
  assert.ok(isOperatorEvent(asked));
  applyOperatorEvent(step, asked, "2026-12-11T10:00:00.000Z");
  const answered = { kind: "answered" as const, id: "q-1", answer: "approved", by: "ana", decision: "approve" as const };
  assert.ok(isOperatorEvent(answered));
  applyOperatorEvent(step, answered, "2026-12-11T10:01:00.000Z");
  assert.deepEqual(step.questions![0], { id: "q-1", question: "Approve this Bash call?", approval: { tool: "Bash", hooks: ["gate"] }, askedAt: "2026-12-11T10:00:00.000Z", answer: "approved", answeredAt: "2026-12-11T10:01:00.000Z", by: "ana", decision: "approve" });
  assert.equal(step.waitedSec, 60);
  assert.equal(isOperatorEvent({ ...asked, approval: { tool: "Bash", hooks: ["../x"] } }), false);
  assert.equal(isOperatorEvent({ ...asked, approval: { tool: "", hooks: ["gate"] } }), false);
  assert.equal(isOperatorEvent({ ...answered, decision: "maybe" }), false);
});

test("describeCall / approvalQuestion / notApprovedReason", () => {
  assert.equal(describeCall("Write", { file_path: "out/a.md", content: "héllo" }), "write out/a.md (6 bytes)");
  assert.match(describeCall("mcp__crm__update", { id: 7 }), /^mcp__crm__update \{"id":7\}$/);
  assert.ok(describeCall("Bash", { command: "x".repeat(5000) }).length <= 1200);
  assert.match(approvalQuestion({ ...req, subagent: "helper" }), /^Approve this Bash call \(by the sub-agent helper\)\?/);
  assert.match(notApprovedReason({ decision: "reject", by: "a", reason: null }, [{ hook: "gate" }]), /^A person rejected this call \(asked by hook gate\)\. Do not try/);
});

// ------------------------------------------------- after Codex's review

test("describeCall: MultiEdit shows the file and every change, and says when some are not shown", () => {
  const small = describeCall("MultiEdit", { file_path: "a.ts", edits: [
    { old_string: "foo", new_string: "bar" },
    { old_string: "x", new_string: "y", replace_all: true },
  ] });
  assert.equal(small, `edit a.ts (2 changes):\n  replace "foo" with "bar"\n  replace every "x" with "y"`);
  const many = describeCall("MultiEdit", { file_path: "a.ts", edits: Array.from({ length: 40 }, () => ({ old_string: "a".repeat(100), new_string: "b".repeat(100) })) });
  assert.match(many, /^edit a.ts \(40 changes\):\n/);
  assert.match(many, /…and \d+ more not shown$/);
  assert.ok(many.length <= 1_200);
});

test("buildApprover: a decision that comes back after the paid deadline is not taken", async () => {
  let t = 0;
  const now = () => t;
  const ch: OperatorChannel = {
    async ask() { throw new Error("no"); },
    async poll() { return null; },
    async inbox() { return []; },
    async close() {},
    async askApproval() { return { id: "q-late", approval: true }; },
    // The poll is out past the deadline, then brings an approval.
    async pollApproval() { t = 10_000_000; return { decision: "approve", by: "ana@example.com" }; },
  };
  const out = await buildApprover({ channel: ch, timeoutSec: 30, allowance: new PaidWait(600, now), emit: () => {}, now })(req);
  assert.equal(out.decision, "none");
});

test("an approved Read is checked again after the wait: a path turned into a link outside meanwhile does not run", async () => {
  const w = workspace();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-hookask-out-")));
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "s");
    fs.mkdirSync(path.join(w.agentDir, "deploy"));
    fs.writeFileSync(path.join(w.agentDir, "deploy", "secret.txt"), "fine");
    hook(w.ws, "gate", "on: tool.before\ncan: [ask]", ASK_DEPLOY);
    const approve: Approver = async () => {
      // While the person decides, the folder becomes a link out of the workspace.
      fs.rmSync(path.join(w.agentDir, "deploy"), { recursive: true });
      fs.symlinkSync(outside, path.join(w.agentDir, "deploy"));
      return { decision: "approve", by: "ana@example.com" };
    };
    await step(w, ["gate"], async (pre) => {
      const d = await pre("Read", { file_path: "deploy/secret.txt" });
      assert.equal(d.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(d.hookSpecificOutput!.permissionDecisionReason!, /did not run/);
    }, { approve, approvalWaitSec: 60 });
  } finally {
    w.done();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("describeCall: a Bash call on a background job says which job and what it sends", () => {
  assert.equal(describeCall("BashJob", { job: "j1", action: "input", stdin: "yes\n" }), `background job j1: {"action":"input","stdin":"yes\\n"}`);
  assert.equal(describeCall("BashJob", { job: "b3", action: "stop" }), `background job b3: {"action":"stop"}`);
});

test("buildApprover at a terminal: an answer that lands past the paid deadline is not taken", async () => {
  let t = 0;
  const now = () => t;
  const local = async () => { t = 10_000_000; return "approve"; };
  const out = await buildApprover({ channel: null, timeoutSec: 30, allowance: new PaidWait(600, now), emit: () => {}, local, now })(req);
  assert.equal(out.decision, "none");
});

test("approvalQuestion: every asking hook keeps its line; a background command says so", () => {
  const q = approvalQuestion({ tool: "Bash", input: { command: "x".repeat(1500) }, asks: [
    { hook: "one", reason: "a".repeat(500) }, { hook: "two", reason: "b".repeat(500) }, { hook: "three", reason: "c" },
  ] });
  assert.match(q, /Asked by hook one: a+/);
  assert.match(q, /\ntwo: b+/);
  assert.match(q, /\nthree: c/);
  assert.match(describeCall("Bash", { command: "npm run dev", run_in_background: true }), /in the background/);
});

test("buildApprover: what is posted is redacted; the call's input is not", async () => {
  const { ch, posted } = fakeChannel({ polls: [{ decision: "approve", by: "ana@example.com" }] });
  const r: ApprovalRequest = { tool: "Bash", input: { command: "deploy --token SECRET123" }, asks: [{ hook: "gate", reason: "saw SECRET123" }] };
  const out = await buildApprover({ channel: ch, timeoutSec: 30, allowance: new PaidWait(600), emit: () => {}, redact: (s) => s.replaceAll("SECRET123", "***") })(r);
  assert.equal(out.decision, "approve");
  assert.doesNotMatch(posted[0].question, /SECRET123/);
  assert.equal(r.input.command, "deploy --token SECRET123");
});
