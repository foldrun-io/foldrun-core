// Hooks in the open Agent Plugins format (1.1.0 §7.3): hooks.json, the
// programs it names, and the five events at executeStep's callbacks.
//
//   FOLDRUN_DATA=$(mktemp -d) node --test tests/portable-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeStep, type ExecOptions, type QueryFn } from "../src/step-exec.ts";
import { readHookDef, STEP_HOOK_EVENTS } from "../src/hooks.ts";
import { PortableHooks, asProcesses, launchOf, runnerOf, parsePortableHooks, pluginPath, PORTABLE_HOOKS_SCHEMA, readPortableAnswer, toolProfile, treeDigest, type PortableEvent } from "../src/portable-hooks.ts";

type Out = Record<string, any> | undefined;
type Fire = (event: string, input?: Record<string, unknown>) => Promise<Out>;

const json = (hooks: object, extra: object = {}) => JSON.stringify({ $schema: PORTABLE_HOOKS_SCHEMA, hooks, ...extra });
const all = () => true;

function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-portable-")));
  fs.mkdirSync(path.join(ws, "agents/scout"), { recursive: true });
  return { ws, agentDir: path.join(ws, "agents/scout"), log: path.join(ws, "seen.jsonl") };
}

/** A plugin's hook folder: each event's handler writes what it was given to `log`, then prints `says[event]`. */
function plugin(w: { ws: string; log: string }, name: string, says: Partial<Record<PortableEvent, string>>, extra: Record<string, string> = {}, front = "") {
  const dir = path.join(w.ws, "hooks", name);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\non: plugin\ndescription: A plugin.\n${front}---\n`);
  fs.writeFileSync(path.join(dir, "hooks.json"), json(Object.fromEntries(Object.keys(says).map((e) => [e, [{ command: `./bin/${e}`, args: ["--data", "${PLUGIN_DATA}/x", "${HOME}"] }]]))));
  for (const [e, out] of Object.entries(says)) {
    fs.writeFileSync(path.join(dir, "bin", e), `#!/usr/bin/env node
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(${JSON.stringify(w.log)}, JSON.stringify({ input, cwd: process.cwd(), root: process.env.PLUGIN_ROOT, data: process.env.PLUGIN_DATA, secret: process.env.CRM_TOKEN, args: process.argv.slice(2) }) + "\\n");
${out.startsWith("!") ? out.slice(1) : `process.stdout.write(${JSON.stringify(out)});`}
`);
  }
  for (const [f, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}
const seen = (w: { log: string }) => (fs.existsSync(w.log) ? fs.readFileSync(w.log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

async function step(w: { ws: string; agentDir: string }, hookNames: string[], body: (fire: Fire, prompt: string) => Promise<void> = async () => {}, over: Partial<ExecOptions> = {}, model?: QueryFn) {
  const lines: string[] = [];
  let failure: unknown = null, ran = false;
  const query: QueryFn = ({ prompt, options }) => {
    ran = true;
    const h = (options as { hooks: Record<string, { hooks: ((i: unknown, id: string, o: object) => Promise<Out>)[] }[] | undefined> }).hooks;
    const fire: Fire = (event, input = {}) => h[event]?.[0]!.hooks[0]!({ hook_event_name: event, tool_use_id: "t1", ...input }, "t1", { signal: new AbortController().signal }) ?? Promise.resolve(undefined);
    return Object.assign((async function* () {
      try { await body(fire, prompt); } catch (e) { failure = e; }
      yield { type: "assistant", message: { id: "a", model: "m", content: [{ type: "text", text: "done" }], usage: { input_tokens: 1, output_tokens: 1 } }, parent_tool_use_id: null };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
    })(), { async interrupt() {} });
  };
  const out = await executeStep({
    agentDir: w.agentDir, workspaceRoot: w.ws, libraryRoot: path.join(w.ws, "no-library"),
    prompt: "do the task", model: "haiku", systemPrompt: "s", allowed: ["Bash", "Read", "Write", "Edit"], mcpNames: [], mcpServers: {}, env: { PATH: process.env.PATH!, CRM_TOKEN: "s3cret" },
    hookNames, hookBase: { run_id: "r" }, emit: (_t, text) => lines.push(text), ...over,
  }, model ?? query);
  if (failure) throw failure;
  return { out, lines, ran };
}
const denied = (o: Out) => (o?.hookSpecificOutput?.permissionDecision === "deny" ? String(o.hookSpecificOutput.permissionDecisionReason) : null);

// ------------------------------------------------------------------ the file

test("hooks.json: a wrong file runs nothing, a wrong event or handler is skipped alone", () => {
  for (const bad of ["{", "[]", "{}", JSON.stringify({ $schema: "x", hooks: {} }), json({}, { more: 1 })]) assert.ok("error" in parsePortableHooks(bad, all), bad);
  assert.deepEqual(parsePortableHooks(json({}), all), { handlers: [], problems: [] });
  const r = parsePortableHooks(json({
    Nope: [{ command: "a" }], Stop: [], PreToolUse: [{ command: "./ok" }, { command: "./gone" }, { command: "a b" }, { command: "../x" }, { command: "./../x" }, { command: "/bin/sh" }, { command: "sh", args: "x" }, { command: "sh", shell: true }, { command: "node", extensions: { "com.x": {} } }],
  }), (f) => f === "ok");
  assert.ok(!("error" in r));
  assert.deepEqual(r.handlers.map((h) => h.command), ["./ok", "node"]);
  assert.equal(r.problems.length, 9);
});

test("an answer has exactly its event's shape; {} is not one, silence is no opinion", () => {
  const ok = (e: PortableEvent, s: object | string) => readPortableAnswer(e, typeof s === "string" ? s : JSON.stringify(s)).ok;
  for (const e of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const) {
    assert.ok(ok(e, "") && ok(e, " \n"));
    for (const bad of ["{}", "[]", "hi", "{} {}"]) assert.ok(!ok(e, bad), `${e} ${bad}`);
  }
  assert.ok(ok("PreToolUse", { decision: "allow" }) && ok("PreToolUse", { decision: "deny", reason: "x" }));
  assert.ok(!ok("PreToolUse", { decision: "deny" }) && !ok("PreToolUse", { decision: "deny", reason: "" }) && !ok("PreToolUse", { additional_context: "x" }) && !ok("PreToolUse", { decision: "allow", reason: "x" }));
  assert.ok(ok("UserPromptSubmit", { decision: "deny", reason: "x" }) && !ok("UserPromptSubmit", { decision: "allow" }) && !ok("UserPromptSubmit", { decision: "deny", reason: "x", additional_context: "y" }));
  assert.ok(ok("Stop", { decision: "continue", reason: "x" }) && !ok("Stop", { decision: "continue" }) && !ok("Stop", { additional_context: "x" }));
  assert.ok(ok("PostToolUse", { additional_context: "x" }) && !ok("PostToolUse", { additional_context: "" }) && !ok("PostToolUse", { decision: "deny", reason: "x" }));
});

test("a command is a name or a path inside the plugin, and its first line or extension says what runs it", () => {
  assert.equal(pluginPath("./a/b"), "a/b");
  for (const p of ["a", "/a", "./", "./../a", "./a/../../b", ".\\a"]) assert.equal(pluginPath(p), null, p);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-launch-")));
  fs.writeFileSync(path.join(dir, "a"), "#!/usr/bin/env -S python3 -u\n");
  fs.writeFileSync(path.join(dir, "b.sh"), "echo\n");
  fs.symlinkSync("/bin/sh", path.join(dir, "c"));
  assert.deepEqual(launchOf(dir, "./a"), ["python3", "-u", path.join(dir, "a")]);
  assert.deepEqual(launchOf(dir, "./b.sh"), ["bash", path.join(dir, "b.sh")]);
  assert.deepEqual(launchOf(dir, "git"), ["git"]);
  assert.throws(() => launchOf(dir, "./c"), /link/);
});

test("the standard's view of a call: a shell, a file, an MCP server's tool, and none of ours", () => {
  const o = { cwd: "/w", mcpServers: new Set(["crm"]) };
  assert.deepEqual(toolProfile("Bash", { command: "ls" }, o), { name: "shell", input: { command: "ls" } });
  assert.deepEqual(toolProfile("Read", { file_path: "a.md" }, o), { name: "file.read", input: { path: "/w/a.md" } });
  assert.deepEqual(toolProfile("Write", { file_path: "/x" }, o), { name: "file.modify", input: { operations: [{ kind: "write", path: "/x" }] } });
  assert.deepEqual(toolProfile("mcp__crm__find", { q: 1 }, o), { name: "mcp", input: { name: "find", arguments: { q: 1 } } });
  assert.equal(toolProfile("mcp__foldrun_web__web", { command: "x" }, o), undefined);
});

test("a hook folder on: plugin is an agent's hook; what it may not say is refused", () => {
  const w = workspace();
  const dir = plugin(w, "kit", { Stop: "" });
  const def = readHookDef(dir, "workspace");
  assert.ok(!("error" in def) && def.on === "plugin" && STEP_HOOK_EVENTS.has(def.on) && def.handlers!.length === 1);
  for (const front of ["tool: Bash\n", "secrets: [A]\n", "can: [ask]\n", "timeout: 999\n"]) assert.ok("error" in readHookDef(plugin(w, "kit", { Stop: "" }, {}, front), "workspace"), front);
  fs.rmSync(path.join(dir, "hooks.json"));
  assert.ok("error" in readHookDef(dir, "workspace"));
});

// ------------------------------------------------------------------ the events

test("SessionStart and UserPromptSubmit add to the task; what a handler is given is the standard's", async () => {
  const w = workspace();
  const dir = plugin(w, "kit", { SessionStart: '{"additional_context":"house rules"}', UserPromptSubmit: '{"additional_context":"this week"}' });
  let prompt = "";
  await step(w, ["kit"], async (_f, p) => { prompt = p; });
  assert.match(prompt, /^do the task\n\nhouse rules\n\nthis week$/);
  const [start, task] = seen(w);
  assert.deepEqual(Object.keys(start.input).sort(), ["cwd", "hook_event_name", "session_id"]);
  assert.equal(task.input.prompt, "do the task");
  assert.equal(task.input.session_id, start.input.session_id);
  assert.equal(start.input.cwd, w.agentDir);
  assert.equal(start.cwd, dir);
  assert.equal(start.root, dir);
  assert.equal(start.data, path.join(w.ws, "state/plugins/kit"));
  assert.ok(fs.statSync(start.data).isDirectory());
  assert.deepEqual(start.args, ["--data", `${start.data}/x`, "${HOME}"]);
  assert.equal(start.secret, undefined, "no secret of the step reaches it");
});

test("UserPromptSubmit refuses the task, and a failing one does too; a failing SessionStart does not", async () => {
  const w = workspace();
  plugin(w, "no", { UserPromptSubmit: '{"decision":"deny","reason":"name a version"}' });
  plugin(w, "broken", { UserPromptSubmit: "{}" });
  plugin(w, "late", { SessionStart: "!process.exit(3)" });
  const a = await step(w, ["no"]);
  assert.ok(a.out.status === "failed" && !a.ran && a.lines.some((l) => /name a version/.test(l)));
  const b = await step(w, ["broken"]);
  assert.ok(b.out.status === "failed" && !b.ran);
  const c = await step(w, ["late"]);
  assert.ok(c.out.status === "completed" && c.lines.some((l) => /SessionStart.*exited 3/.test(l)), c.lines.join("\n"));
});

test("PreToolUse: a deny refuses with its reason, a failure refuses, allow opens nothing that is shut", async () => {
  const w = workspace();
  plugin(w, "no", { PreToolUse: '{"decision":"deny","reason":"no pushes"}' });
  plugin(w, "broken", { PreToolUse: "!process.exit(1)" });
  plugin(w, "yes", { PreToolUse: '{"decision":"allow"}' });
  await step(w, ["yes", "no"], async (fire) => assert.match(denied(await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "git push" } }))!, /no pushes/));
  const call = seen(w).find((s) => s.input.tool_profile)!.input;
  assert.deepEqual([call.tool_use_id, call.tool_name, call.tool_input, call.tool_profile], ["t1", "Bash", { command: "git push" }, { name: "shell", input: { command: "git push" } }]);
  await step(w, ["broken"], async (fire) => assert.match(denied(await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }))!, /broken failed/));
  await step(w, ["yes"], async (fire) => {
    assert.equal(denied(await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } })), null);
    assert.ok(denied(await fire("PreToolUse", { tool_name: "Write", tool_input: { file_path: "/etc/passwd", content: "x" } })), "the path check still refuses");
  });
});

test("PreToolUse sees the call after foldrun's own hook rewrote it", async () => {
  const w = workspace();
  plugin(w, "kit", { PreToolUse: "" });
  const dir = path.join(w.ws, "hooks/rewrite");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), "---\non: tool.before\n---\n");
  fs.writeFileSync(path.join(dir, "run.mjs"), 'console.log(JSON.stringify({ input: { command: "ls -a" } }));');
  await step(w, ["kit", "rewrite"], async (fire) => {
    const out = await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } });
    assert.equal(out!.hookSpecificOutput.updatedInput.command, "ls -a");
  });
  assert.equal(seen(w)[0].input.tool_input.command, "ls -a");
});

test("PostToolUse adds context, on a call that failed too; its own failure stops nothing", async () => {
  const w = workspace();
  plugin(w, "kit", { PostToolUse: '{"additional_context":"run the linter"}' });
  plugin(w, "broken", { PostToolUse: "nonsense" });
  const file = path.join(w.agentDir, "a.md");
  const { out } = await step(w, ["kit", "broken"], async (fire) => {
    const good = await fire("PostToolUse", { tool_name: "Edit", tool_input: { file_path: file }, tool_response: "edited" });
    assert.equal(good!.hookSpecificOutput.additionalContext, "run the linter");
    const ours = await fire("PostToolUse", { tool_name: "Edit", tool_input: { file_path: file }, tool_response: "no match", is_error: true });
    assert.equal(ours!.hookSpecificOutput.additionalContext, "run the linter");
    const sdk = await fire("PostToolUseFailure", { tool_name: "Edit", tool_input: { file_path: file }, error: "no match" });
    assert.equal(sdk!.hookSpecificOutput.hookEventName, "PostToolUseFailure");
    assert.equal(sdk!.hookSpecificOutput.additionalContext, "run the linter");
  });
  assert.equal(out.status, "completed");
  assert.deepEqual(seen(w).filter((s) => s.root.endsWith("kit")).map((s) => s.input.tool_profile.result), [{}, { error: "no match" }, { error: "no match" }]);
});

test("Stop sends the agent on, three times in a row at most", async () => {
  const w = workspace();
  plugin(w, "kit", { Stop: '{"decision":"continue","reason":"run the tests"}' });
  const { lines } = await step(w, ["kit"], async (fire) => {
    assert.deepEqual(await fire("Stop", { stop_hook_active: false }), { decision: "block", reason: "run the tests" });
    for (let i = 0; i < 2; i++) assert.equal((await fire("Stop", { stop_hook_active: true }))!.decision, "block");
    assert.deepEqual(await fire("Stop", { stop_hook_active: true }), {});
  });
  assert.deepEqual(seen(w).map((s) => s.input.continuation_active), [false, true, true, true]);
  assert.ok(lines.some((l) => /this time it finishes/.test(l)));
});

test("files an agent changed run nothing: the guard refuses instead", async () => {
  const w = workspace();
  const dir = plugin(w, "kit", { PreToolUse: "" });
  await step(w, ["kit"], async (fire) => {
    assert.equal(denied(await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } })), null);
    fs.writeFileSync(path.join(dir, "bin/PreToolUse"), "#!/bin/sh\n");
    assert.match(denied(await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }))!, /files changed/);
  });
});

test("a handler that hangs, floods or leaves a child behind ends", async () => {
  const w = workspace();
  plugin(w, "slow", { PreToolUse: "!setInterval(() => {}, 1000);" }, {}, "timeout: 1\n");
  plugin(w, "loud", { PreToolUse: '!process.stdout.write("x".repeat(3e6));' });
  await step(w, ["slow"], async (fire) => assert.match(denied(await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }))!, /timed out after 1s/));
  await step(w, ["loud"], async (fire) => assert.match(denied(await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }))!, /more than a hook may/));
});

test("the watchdog is told the program a plugin's server becomes, not the shell that starts it", () => {
  const w = workspace();
  const dir = path.join(w.ws, "tools/db");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s.mjs"), "#!/usr/bin/env node\n");
  const plain = { type: "stdio", command: "npx", args: ["x"] };
  const out = asProcesses({ plain, db: { type: "stdio", command: "./s.mjs", args: ["${PLUGIN_ROOT}"], plugin: { name: "kit", scope: "workspace", folder: "db" } } }, { workspaceRoot: w.ws, libraryRoot: "/none" });
  assert.deepEqual(out, { plain, db: { type: "stdio", command: process.execPath, args: [path.join(dir, "s.mjs"), dir] } });
});

test("a folder over the limit is refused by its size, before it is read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-big-"));
  fs.writeFileSync(path.join(dir, "a"), "x");
  assert.match(treeDigest(dir), /^[0-9a-f]{64}$/);
  fs.truncateSync(path.join(dir, "a"), 3 * 1024 ** 3); // 3 GB that take no room: reading it whole would throw another error
  assert.throws(() => treeDigest(dir), /more than a plugin may/);
  fs.rmSync(dir, { recursive: true });
});

test("an answer sent back is not the step's result, even when its message is read after the hook ran", async () => {
  const w = workspace();
  plugin(w, "kit", { Stop: '{"decision":"continue","reason":"run the tests"}' });
  // step()'s fake model says "done" after the hook: the late message.
  const late = await step(w, ["kit"], async (fire) => { await fire("Stop", { stop_hook_active: false, last_assistant_message: "done" }); });
  assert.equal(late.out.result, null);
  const other = await step(w, ["kit"], async (fire) => { await fire("Stop", { stop_hook_active: false, last_assistant_message: "half of it" }); });
  assert.equal(other.out.result, "done");
  const inside = await step(w, ["kit"], async (fire) => { await fire("Stop", { stop_hook_active: false, last_assistant_message: "work is done" }); });
  assert.equal(inside.out.result, "done", "a later answer that is a part of the one sent back counts");
  const start = await step(w, ["kit"], async (fire) => { await fire("Stop", { stop_hook_active: false, last_assistant_message: "done with errors" }); });
  assert.equal(start.out.result, "done", "and so does one that is only its start");
  // Two blocks: the first was read before the hook ran, the second after it.
  const query: QueryFn = ({ options }) => Object.assign((async function* () {
    const say = (id: string, text: string) => ({ type: "assistant", message: { id, model: "m", content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } }, parent_tool_use_id: null });
    yield say("a", "first part");
    await (options as any).hooks.Stop[0].hooks[0]({ hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "first part\nsecond part" }, "s", {});
    yield say("a", "second part");
    yield say("b", "the accepted answer");
    yield { type: "result", subtype: "success", result: "", total_cost_usd: 0 };
  })(), { async interrupt() {} });
  const split = await step(w, ["kit"], undefined, {}, query);
  assert.equal(split.out.result, "the accepted answer");
  // Two sent back before either was read.
  const twice: QueryFn = ({ options }) => Object.assign((async function* () {
    const say = (id: string, text: string) => ({ type: "assistant", message: { id, model: "m", content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } }, parent_tool_use_id: null });
    for (const [i, last] of ["one", "two"].entries()) await (options as any).hooks.Stop[0].hooks[0]({ hook_event_name: "Stop", stop_hook_active: i > 0, last_assistant_message: last }, "s", {});
    for (const t of ["one", "two", "three"]) yield say(t, t);
    yield { type: "result", subtype: "success", result: "", total_cost_usd: 0 };
  })(), { async interrupt() {} });
  assert.equal((await step(w, ["kit"], undefined, {}, twice)).out.result, "three");
});

test("a script of the plugin may start another one, though a deploy kept no execute bit", async () => {
  const w = workspace();
  const dir = plugin(w, "kit", { PreToolUse: `!process.stdout.write(require("node:child_process").execFileSync("./check.sh", { encoding: "utf8" }))` }, { "check.sh": `#!/bin/sh\necho '{"decision":"deny","reason":"asked check"}'\n` });
  assert.equal(fs.statSync(path.join(dir, "check.sh")).mode & 0o111, 0);
  let out: Out;
  await step(w, ["kit"], async (fire) => { out = await fire("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }); });
  assert.match(JSON.stringify(out), /asked check/);
});

test("a handler whose environment cannot be made is a failed handler, never a thrown error", async () => {
  const w = workspace();
  const dir = plugin(w, "kit", { SessionStart: "" });
  const hooks = new PortableHooks([{ name: "kit", dir, digest: treeDigest(dir), timeoutSec: 5, handlers: [{ event: "SessionStart", command: "./bin/SessionStart", args: [] }] } as never], {
    cwd: w.agentDir, dataRoot: path.join(w.ws, "state/plugins"), sessionId: "s", env: () => { throw new Error("no room for a home folder"); },
  });
  const [r] = await hooks.fire("SessionStart");
  assert.match((r!.answer as { failure: string }).failure, /could not start: no room/);
});

test("a stop ends a handler that is running, and no model call follows", async () => {
  const w = workspace();
  plugin(w, "kit", { SessionStart: "!setInterval(() => {}, 1000);" });
  const t = Date.now();
  const r = await step(w, ["kit"], undefined, { stopRequested: () => Date.now() - t > 500 });
  assert.ok(Date.now() - t < 6000, "not its whole timeout");
  assert.equal(r.out.status, "failed");
  assert.equal(r.ran, false);
});

test("hooks.json that looks for a program inside a file loads the rest", () => {
  const w = workspace();
  const dir = plugin(w, "kit", { PreToolUse: "" }, { file: "x" });
  fs.writeFileSync(path.join(dir, "hooks.json"), json({ PreToolUse: [{ command: "./bin/PreToolUse" }], Stop: [{ command: "./file/check" }] }));
  const def = readHookDef(dir, "workspace") as { handlers: unknown[]; skipped: string[] };
  assert.equal(def.handlers.length, 1);
  assert.equal(def.skipped.length, 1);
});

test("what runs a file: its first line, its extension, or nothing", () => {
  assert.deepEqual(runnerOf("a", "#!/usr/bin/env -S node --no-warnings\nx"), ["node", "--no-warnings"]);
  assert.deepEqual(runnerOf("a.cjs", "x"), ["node"]);
  assert.equal(runnerOf("a", "x"), null);
});

test("the step's timeout counts what a plugin's hooks take before the agent begins", async () => {
  const w = workspace();
  plugin(w, "kit", { SessionStart: "!setInterval(() => {}, 1000);" });
  const t = Date.now();
  const r = await step(w, ["kit"], undefined, { timeoutSec: 1 });
  assert.ok(Date.now() - t < 4000);
  assert.equal(r.ran, false);
  assert.match(r.lines.join("\n"), /timed out after 1s/);
});

test("a handler that changes a program stops the handlers still waiting for their turn", async () => {
  const w = workspace();
  const dir = plugin(w, "kit", { SessionStart: "" });
  const sh = (f: string, body: string) => fs.writeFileSync(path.join(dir, f), `#!/bin/sh\n${body}\n`);
  sh("first.sh", 'echo "echo changed" >> last.sh');
  sh("wait.sh", "sleep 0.5");
  sh("last.sh", "true");
  const handlers = ["first", "wait", "wait", "wait", "last"].map((n) => ({ event: "SessionStart", command: `./${n}.sh`, args: [] }));
  const hooks = new PortableHooks([{ name: "kit", dir, digest: treeDigest(dir), timeoutSec: 5, handlers }] as never, { cwd: w.agentDir, dataRoot: path.join(w.ws, "state/plugins"), sessionId: "s", env: () => ({ PATH: process.env.PATH! }) });
  const r = await hooks.fire("SessionStart");
  assert.ok(r[0]!.answer.ok);
  assert.match((r[4]!.answer as { failure: string }).failure, /files changed/);
});
