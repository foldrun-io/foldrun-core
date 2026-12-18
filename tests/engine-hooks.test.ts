// The engine's own hooks (13 Dec 2026): model.before / model.after,
// subagent.before / subagent.after, memory.before and compaction.before, at
// executeStep's callbacks (step-exec.ts). The fake loop below keeps the SDK's
// contract — PreToolUse before a call, PostToolUse after it, PostToolBatch
// once a turn's results are in, PreCompact before a summary — as foldrun's own
// loop does (engine-loop.test.ts holds that half).
//
//   FOLDRUN_DATA=$(mktemp -d) node --test tests/engine-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeStep, type QueryFn, type ExecOptions } from "../src/step-exec.ts";
import { parseAnswer, readHookDef, hookLine, STEP_HOOK_EVENTS, HOOK_EVENTS, isHookRecord, type HookDef } from "../src/hooks.ts";
import { FRONTMATTER } from "../src/frontmatter-fields.ts";

type Out = Record<string, unknown> | undefined;
type Cb = (i: unknown, id?: string, o?: { signal: AbortSignal }) => Promise<Out>;
type Hooks = Record<string, { hooks: Cb[] }[] | undefined>;
interface Loop {
  prompt: string;
  /** The model's reply, as the SDK sends it: one or more messages under one id. */
  reply: (id: string, blocks: Record<string, unknown>[], extra?: Record<string, unknown>) => void;
  pre: (tool: string, input: Record<string, unknown>, extra?: Record<string, unknown>) => Promise<Out>;
  post: (tool: string, input: Record<string, unknown>, response: unknown, extra?: Record<string, unknown>) => Promise<Out>;
  batch: (tools: string[], extra?: Record<string, unknown>) => Promise<Out>;
  compact: (extra?: Record<string, unknown>) => Promise<Out>;
  has: (event: string) => boolean;
}

function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-engine-hooks-")));
  const agentDir = path.join(ws, "agents", "scout");
  fs.mkdirSync(agentDir, { recursive: true });
  return { ws, agentDir, done: () => fs.rmSync(ws, { recursive: true, force: true }) };
}

function hook(ws: string, name: string, front: string, code: string) {
  const dir = path.join(ws, "hooks", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\n${front}\n---\n\nA test hook.\n`);
  fs.writeFileSync(path.join(dir, "run.mjs"), code);
}

/** A hook that writes the event it read to a file beside the workspace, then answers `answer`. */
const SEEN = (file: string, answer: string) => `
import fs from "node:fs";
let s = ""; for await (const c of process.stdin) s += c;
fs.appendFileSync(${JSON.stringify(file)}, s + "\\n");
console.log(${JSON.stringify(answer)});
`;
const seen = (file: string): Record<string, unknown>[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

async function step(w: { ws: string; agentDir: string }, hookNames: string[], body: (l: Loop) => Promise<void>, over: Partial<ExecOptions> = {}) {
  const events: { type: string; text: string; extra?: Record<string, unknown> }[] = [];
  let failure: unknown = null;
  const query: QueryFn = ({ prompt, options }) => {
    const h = (options as { hooks: Hooks }).hooks;
    const signal = new AbortController().signal;
    const queue: Record<string, unknown>[] = [];
    const fire = (event: string, input: Record<string, unknown>) => (h[event] ? h[event]![0].hooks[0]({ hook_event_name: event, ...input }, "t", { signal }) : Promise.resolve(undefined));
    let stopped = false;
    const l: Loop = {
      prompt,
      reply: (id, blocks, extra = {}) => { queue.push({ type: "assistant", message: { id, model: "test-model", content: blocks, usage: { input_tokens: 10, output_tokens: 2 } }, parent_tool_use_id: null, ...extra }); },
      pre: (tool, input, extra = {}) => fire("PreToolUse", { tool_name: tool, tool_input: input, ...extra }),
      post: (tool, input, response, extra = {}) => fire("PostToolUse", { tool_name: tool, tool_input: input, tool_response: response, ...extra }),
      batch: async (tools, extra = {}) => {
        const out = await fire("PostToolBatch", { tool_calls: tools.map((t) => ({ tool_name: t, tool_input: {} })), ...extra });
        if (out?.continue === false) stopped = true;
        return out;
      },
      compact: (extra = {}) => fire("PreCompact", { trigger: "auto", custom_instructions: null, ...extra }),
      has: (event) => !!h[event],
    };
    return Object.assign((async function* () {
      try { await body(l); } catch (e) { failure = e; }
      for (const m of queue) yield m;
      if (stopped) return;
      yield { type: "assistant", message: { id: "final", model: "test-model", content: [{ type: "text", text: "the model's answer" }], usage: { input_tokens: 10, output_tokens: 3 } }, parent_tool_use_id: null };
      yield { type: "result", subtype: "success", result: "the model's answer", total_cost_usd: 0 };
    })(), { async interrupt() { stopped = true; } });
  };
  const out = await executeStep({
    agentDir: w.agentDir, workspaceRoot: w.ws, libraryRoot: path.join(w.ws, "no-library"),
    prompt: "do the task", model: "haiku", systemPrompt: "s", allowed: ["Bash", "Read", "Write", "Edit", "Agent"], mcpNames: [], mcpServers: {}, env: {},
    hookNames, hookBase: { run_id: "run-1", agent: "scout", workspace: "desk" },
    emit: (type, text, extra) => events.push({ type, text, extra: extra as Record<string, unknown> }),
    ...over,
  }, query);
  if (failure) throw failure;
  const hookLines = events.filter((e) => e.extra?.hook).map((e) => e.extra!.hook as { hook: string; event: string; did: string; reason?: string });
  return { out, events, hookLines };
}

const decide = (d: unknown): string | undefined => (d as { hookSpecificOutput?: { permissionDecision?: string } } | undefined)?.hookSpecificOutput?.permissionDecision;
const reason = (d: unknown): string => String((d as { hookSpecificOutput?: { permissionDecisionReason?: string } } | undefined)?.hookSpecificOutput?.permissionDecisionReason ?? "");
const updated = (d: unknown) => (d as { hookSpecificOutput?: { updatedInput?: Record<string, unknown> } } | undefined)?.hookSpecificOutput?.updatedInput;

// ------------------------------------------------------------------ the list

test("every new event is a hook event, an agent's events are the agent's, and the schema's on: values are the same list", () => {
  for (const e of ["run.after", "model.before", "model.after", "subagent.before", "subagent.after", "memory.before", "compaction.before", "failure.before"]) {
    assert.ok((HOOK_EVENTS as readonly string[]).includes(e), e);
  }
  for (const e of ["model.before", "model.after", "subagent.before", "subagent.after", "memory.before", "compaction.before"]) assert.ok(STEP_HOOK_EVENTS.has(e as never), e);
  for (const e of ["run.after", "failure.before", "run.before", "webhook.before"]) assert.ok(!STEP_HOOK_EVENTS.has(e as never), e);
  const on = FRONTMATTER.hook.find((f) => f.key === "on")!;
  assert.deepEqual([...(on.values ?? [])].sort(), [...HOOK_EVENTS].sort());
});

test("parseAnswer: the new events' shapes", () => {
  assert.deepEqual(parseAnswer("model.before", '{"context":"be brief"}'), { ok: true, context: "be brief" });
  assert.deepEqual(parseAnswer("model.before", '{"decision":"deny","reason":"too many calls"}'), { ok: true, decision: "deny", reason: "too many calls" });
  assert.equal(parseAnswer("model.before", '{"decision":"deny"}').ok, false, "a deny needs a reason");
  assert.equal(parseAnswer("subagent.before", '{"decision":"ask","reason":"x"}').ok, false, "ask is a tool.before hook's");
  assert.deepEqual(parseAnswer("memory.before", '{"content":"tidied"}'), { ok: true, content: "tidied" });
  assert.equal(parseAnswer("memory.before", '{"input":{"file_path":"/etc/x"}}').ok, false, "a memory is rewritten by its text, never its path");
  assert.equal(parseAnswer("memory.before", '{"content":5}').ok, false);
  assert.deepEqual(parseAnswer("compaction.before", '{"context":"keep the ticket ids"}'), { ok: true, context: "keep the ticket ids" });
  assert.equal(parseAnswer("compaction.before", '{"decision":"deny","reason":"no"}').ok, false, "a compaction cannot be refused");
  assert.deepEqual(parseAnswer("model.after", '{"note":"long reply"}'), { ok: true, note: "long reply" });
  assert.deepEqual(parseAnswer("subagent.after", ""), { ok: true, decision: undefined });
  assert.ok(isHookRecord({ hook: "m", event: "memory.before", did: "rewrite", ms: 1 }));
  assert.match(hookLine({ hook: "m", event: "model.before", did: "context", ms: 1 }), /added context before the model call/);
  assert.match(hookLine({ hook: "k", event: "compaction.before", did: "context", ms: 1 }), /added what the summary must keep/);
});

test("hook.md: the runner's events run 1 to 3 seconds and take no secrets; the agent's take the usual timeouts", () => {
  const w = workspace();
  try {
    hook(w.ws, "after", "on: run.after", "export default () => ({})");
    hook(w.ws, "fail-slow", "on: failure.before\ntimeout: 10", "export default () => ({})");
    hook(w.ws, "fail-secret", "on: failure.before\nsecrets: [KEY]", "export default () => ({})");
    hook(w.ws, "mb", "on: model.before", "");
    hook(w.ws, "ma", "on: model.after", "");
    const after = readHookDef(path.join(w.ws, "hooks", "after"), "workspace") as HookDef;
    assert.equal(after.timeoutSec, 1);
    assert.match((readHookDef(path.join(w.ws, "hooks", "fail-slow"), "workspace") as { error: string }).error, /1 to 3 for a failure.before hook/);
    assert.match((readHookDef(path.join(w.ws, "hooks", "fail-secret"), "workspace") as { error: string }).error, /takes no secrets/);
    assert.equal((readHookDef(path.join(w.ws, "hooks", "mb"), "workspace") as HookDef).timeoutSec, 30, "a gate");
    assert.equal((readHookDef(path.join(w.ws, "hooks", "ma"), "workspace") as HookDef).timeoutSec, 60, "a watcher");
  } finally { w.done(); }
});

// ------------------------------------------------------------------ model.*

test("model.before: the first call's context reaches the prompt, a later one's goes with the tool results, and each is on the trail", async () => {
  const w = workspace();
  const log = path.join(w.ws, "model-before.log");
  try {
    hook(w.ws, "budget-note", "on: model.before", SEEN(log, '{"context":"Keep it short."}'));
    let prompt = "";
    let added: Out;
    const { out, hookLines } = await step(w, ["budget-note"], async (l) => {
      prompt = l.prompt;
      l.reply("m1", [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "a.txt" } }]);
      added = await l.batch(["Read"]);
    });
    assert.equal(out.status, "completed");
    assert.equal(prompt, "do the task\n\nKeep it short.");
    assert.equal((added as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext, "Keep it short.");
    const calls = seen(log);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].event, "model.before");
    assert.equal(calls[0].call, 1);
    assert.equal(calls[0].prompt, "do the task");
    assert.equal(calls[0].run_id, "run-1");
    assert.deepEqual(calls[1].after_tools, ["Read"]);
    assert.equal(hookLines.filter((r) => r.event === "model.before" && r.did === "context").length, 2);
  } finally { w.done(); }
});

test("model.before: a refusal before the first call means no model call; one later ends the agent, failed, and a crash refuses too", async () => {
  const w = workspace();
  try {
    hook(w.ws, "no-model", "on: model.before", `console.log(JSON.stringify({ decision: "deny", reason: "the model is off today" }))`);
    let ran = false;
    const first = await step(w, ["no-model"], async () => { ran = true; });
    assert.equal(first.out.status, "failed");
    assert.equal(ran, false, "the model loop never started");
    assert.ok(first.events.some((e) => e.type === "error" && /the model was not called — hook no-model: the model is off today/.test(e.text)));

    // Allows the first call, refuses the second.
    hook(w.ws, "two-calls", "on: model.before", `
let s = ""; for await (const c of process.stdin) s += c;
const e = JSON.parse(s);
console.log(JSON.stringify(e.call >= 2 ? { decision: "deny", reason: "one call is enough" } : {}));
`);
    let answer: Out;
    const later = await step(w, ["two-calls"], async (l) => {
      l.reply("m1", [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "a.txt" } }]);
      answer = await l.batch(["Read"]);
    });
    assert.equal((answer as { continue?: boolean }).continue, false);
    assert.equal(later.out.status, "failed");
    assert.ok(later.events.some((e) => e.type === "error" && /stopped before the next model call — hook two-calls: one call is enough/.test(e.text)));
    assert.ok(later.hookLines.some((r) => r.event === "model.before" && r.did === "deny"));

    hook(w.ws, "crash", "on: model.before", `throw new Error("boom")`);
    const crashed = await step(w, ["crash"], async () => {});
    assert.equal(crashed.out.status, "failed", "a gate that crashes refuses");
  } finally { w.done(); }
});

test("model.before: a sub-agent's turns are not the agent's model calls", async () => {
  const w = workspace();
  const log = path.join(w.ws, "mb.log");
  try {
    hook(w.ws, "count", "on: model.before", SEEN(log, "{}"));
    await step(w, ["count"], async (l) => { await l.batch(["Read"], { agent_id: "sub-1", agent_type: "reader" }); });
    assert.equal(seen(log).length, 1, "only the first call, the agent's own");
  } finally { w.done(); }
});

test("model.after: once per reply, all its blocks together; a failing one is a line, never a stop", async () => {
  const w = workspace();
  const log = path.join(w.ws, "ma.log");
  try {
    hook(w.ws, "watch", "on: model.after", SEEN(log, '{"note":"seen"}'));
    hook(w.ws, "broken", "on: model.after", `throw new Error("nope")`);
    const { out, hookLines } = await step(w, ["watch", "broken"], async (l) => {
      // One reply sent as two messages under one id, as the SDK does.
      l.reply("m1", [{ type: "text", text: "Let me look." }]);
      l.reply("m1", [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "a.txt" } }]);
      // A sub-agent's reply is its own.
      l.reply("s1", [{ type: "text", text: "sub words" }], { parent_tool_use_id: "agent-call" });
    });
    assert.equal(out.status, "completed");
    const replies = seen(log);
    assert.equal(replies.length, 2, "m1 and the final answer, not the sub-agent's");
    assert.equal(replies[0].event, "model.after");
    assert.equal(replies[0].call, 1);
    assert.equal(replies[0].text, "Let me look.");
    assert.deepEqual(replies[0].tool_calls, [{ name: "Read", input: { file_path: "a.txt" } }]);
    assert.equal(replies[0].stop_reason, "tool_use");
    assert.equal(replies[0].model, "test-model");
    assert.equal(replies[1].call, 2);
    assert.equal(replies[1].text, "the model's answer");
    assert.equal(hookLines.filter((r) => r.event === "model.after" && r.did === "note").length, 2);
    assert.equal(hookLines.filter((r) => r.event === "model.after" && r.did === "error").length, 2);
  } finally { w.done(); }
});

// ------------------------------------------------------------------ subagent.*

test("subagent.before: sees the job, may refuse it or add to it; subagent.after sees what came back", async () => {
  const w = workspace();
  const log = path.join(w.ws, "sub.log");
  try {
    hook(w.ws, "no-reader", "on: subagent.before", `
let s = ""; for await (const c of process.stdin) s += c;
const e = JSON.parse(s);
if (e.delegation.agent === "reader") console.log(JSON.stringify({ decision: "deny", reason: "reader is off duty" }));
else console.log(JSON.stringify({ context: "Cite your sources." }));
`);
    hook(w.ws, "back", "on: subagent.after", SEEN(log, '{"note":"job back"}'));
    let refused: Out, allowed: Out;
    const { hookLines } = await step(w, ["no-reader", "back"], async (l) => {
      refused = await l.pre("Agent", { subagent_type: "reader", description: "read", prompt: "read the page" });
      allowed = await l.pre("Agent", { subagent_type: "writer", description: "write", prompt: "write it up" });
      await l.post("Agent", { subagent_type: "writer", prompt: "write it up" }, "the write-up");
      // A sub-agent's own tool call is not a hand-off.
      await l.post("Read", { file_path: "a.txt" }, "text", { agent_id: "sub-1" });
    }, { subagents: [{ name: "reader", tools: ["Read"], disallowedTools: [], model: "inherit", prompt: "r", description: "reads" }, { name: "writer", tools: ["Read"], disallowedTools: [], model: "inherit", prompt: "w", description: "writes" }] as never });
    assert.equal(decide(refused), "deny");
    assert.match(reason(refused), /hook no-reader: reader is off duty/);
    assert.equal(decide(allowed), "allow");
    assert.equal(updated(allowed)?.prompt, "write it up\n\nCite your sources.");
    assert.equal(updated(allowed)?.subagent_type, "writer");
    const back = seen(log);
    assert.equal(back.length, 1);
    assert.deepEqual(back[0].delegation, { agent: "writer", task: "write it up", sandbox: "shared" });
    assert.equal(back[0].result, "the write-up");
    assert.ok(hookLines.some((r) => r.event === "subagent.before" && r.did === "deny"));
    assert.ok(hookLines.some((r) => r.event === "subagent.before" && r.did === "context"));
    assert.ok(hookLines.some((r) => r.event === "subagent.after" && r.did === "note"));
  } finally { w.done(); }
});

test("subagent.before: an own-sandbox sub-agent's delegate_ tool is a hand-off too", async () => {
  const w = workspace();
  try {
    hook(w.ws, "gate", "on: subagent.before", `console.log(JSON.stringify({ decision: "deny", reason: "not now" }))`);
    let d: Out;
    await step(w, ["gate"], async (l) => { d = await l.pre("mcp__foldrun_delegate__delegate_web_reader", { job: "read it" }); }, { allowed: ["mcp__foldrun_delegate__delegate_web_reader"], mcpNames: ["foldrun_delegate"], delegateNames: ["web-reader"] } as never);
    assert.equal(decide(d), "deny");
    assert.match(reason(d), /not now/);
  } finally { w.done(); }
});

// ------------------------------------------------------------------ memory.before

test("memory.before: sees a lesson saved to memory/, may rewrite its text or refuse it; other files are not memory", async () => {
  const w = workspace();
  const log = path.join(w.ws, "mem.log");
  try {
    hook(w.ws, "mem", "on: memory.before", `
import fs from "node:fs";
let s = ""; for await (const c of process.stdin) s += c;
fs.appendFileSync(${JSON.stringify(log)}, s + "\\n");
const e = JSON.parse(s);
const text = e.memory.content ?? e.memory.new_string ?? "";
if (/password/i.test(text)) console.log(JSON.stringify({ decision: "deny", reason: "no secrets in memory" }));
else console.log(JSON.stringify({ content: text.trim() + "\\n(source: run " + e.run_id + ")" }));
`);
    let write: Out, secret: Out, edit: Out, project: Out, renamed: Out, other: Out;
    const { hookLines } = await step(w, ["mem"], async (l) => {
      write = await l.pre("Write", { file_path: "memory/prices.md", content: "Prices rise in May." });
      secret = await l.pre("Write", { file_path: "memory/login.md", content: "the password is hunter2" });
      edit = await l.pre("Edit", { file_path: "memory/prices.md", old_string: "May", new_string: "June" });
      project = await l.pre("Write", { file_path: "workspace/memory/shared.md", content: "Shared fact." });
      renamed = await l.pre("Write", { file_path: "project/memory/renamed.md", content: "Same scope." });
      other = await l.pre("Write", { file_path: "notes.md", content: "the password is not memory" });
    });
    assert.equal(decide(write), "allow");
    assert.equal(updated(write)?.content, "Prices rise in May.\n(source: run run-1)");
    assert.equal(decide(secret), "deny");
    assert.match(reason(secret), /no secrets in memory \(memory\/login\.md is not saved\)/);
    assert.equal(updated(edit)?.new_string, "June\n(source: run run-1)");
    assert.equal(updated(edit)?.old_string, "May");
    assert.equal(updated(project)?.content, "Shared fact.\n(source: run run-1)");
    assert.equal(updated(renamed)?.content, "Same scope.\n(source: run run-1)");
    assert.notEqual(decide(other), "deny", "notes.md is not memory");
    const asked = seen(log);
    assert.deepEqual(asked.map((e) => (e.memory as { path: string }).path), ["memory/prices.md", "memory/login.md", "memory/prices.md", "workspace/memory/shared.md", "workspace/memory/renamed.md"]);
    assert.equal((asked[2].memory as { old_string?: string }).old_string, "May");
    assert.ok(hookLines.some((r) => r.event === "memory.before" && r.did === "rewrite"));
    assert.ok(hookLines.some((r) => r.event === "memory.before" && r.did === "deny"));
  } finally { w.done(); }
});

test("memory.before: a hook that fails refuses the save; a rewrite is still held to the agent's own folders", async () => {
  const w = workspace();
  try {
    hook(w.ws, "crash", "on: memory.before", `process.exit(3)`);
    let d: Out;
    await step(w, ["crash"], async (l) => { d = await l.pre("Write", { file_path: "memory/x.md", content: "x" }); });
    assert.equal(decide(d), "deny");
    assert.match(reason(d), /failed .* so memory\/x\.md is not saved/);
    // An Edit's edits list: each file in memory/ is asked about, and rewritten in its place.
    hook(w.ws, "upper", "on: memory.before", `
let s = ""; for await (const c of process.stdin) s += c;
console.log(JSON.stringify({ content: JSON.parse(s).memory.new_string.toUpperCase() }));
`);
    let e: Out;
    await step(w, ["upper"], async (l) => {
      e = await l.pre("Edit", { edits: [{ file_path: "memory/a.md", old_string: "a", new_string: "b" }, { file_path: "notes.md", old_string: "c", new_string: "d" }] });
    });
    const edits = updated(e)?.edits as { new_string: string }[];
    assert.deepEqual(edits.map((x) => x.new_string), ["B", "d"]);
  } finally { w.done(); }
});

// ------------------------------------------------------------------ compaction.before

test("compaction.before: watches; what it says the summary must keep goes to foldrun's loop, and the SDK's trail says it is not used", async () => {
  const w = workspace();
  const log = path.join(w.ws, "compact.log");
  try {
    hook(w.ws, "keep", "on: compaction.before", SEEN(log, '{"context":"Keep every ticket id."}'));
    let mine: Out;
    const ours = await step(w, ["keep"], async (l) => { mine = await l.compact({ foldrun_trigger: "overflow" }); }, { engine: "foldrun" } as never);
    assert.equal((mine as { customInstructions?: string }).customInstructions, "Keep every ticket id.");
    assert.equal(seen(log)[0].trigger, "overflow");
    assert.ok(ours.hookLines.some((r) => r.event === "compaction.before" && r.did === "context"));
    let sdk: Out;
    const theirs = await step(w, ["keep"], async (l) => { sdk = await l.compact(); });
    assert.deepEqual(sdk, {});
    assert.ok(theirs.events.some((e) => /summarises by its own rules/.test(e.text)));
    // A failing one is a line; the compaction goes on.
    hook(w.ws, "bad", "on: compaction.before", `throw new Error("x")`);
    let bad: Out;
    const b = await step(w, ["bad"], async (l) => { bad = await l.compact(); });
    assert.deepEqual(bad, {});
    assert.equal(b.out.status, "completed");
    assert.ok(b.hookLines.some((r) => r.event === "compaction.before" && r.did === "error"));
  } finally { w.done(); }
});

test("no callbacks are added for events no hook listens to", async () => {
  const w = workspace();
  try {
    hook(w.ws, "t", "on: tool.after", "console.log('{}')");
    let has: Record<string, boolean> = {};
    await step(w, ["t"], async (l) => { has = { batch: l.has("PostToolBatch"), compact: l.has("PreCompact") }; });
    assert.deepEqual(has, { batch: false, compact: false });
  } finally { w.done(); }
});
