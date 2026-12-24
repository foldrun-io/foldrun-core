// limits: — per-step call limits, counted in the PreToolUse hook every call
// passes. The pure parts (keys, cascade, counter, check) first; then the
// hook itself, with a fake SDK that runs a tool only when the hook lets it.
//
//   node --test tests/limits.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import {
  CallCounter, cascadeLimits, limitKeyProblems, limitKeysFor, callKeysFor, parseStepLimits, readLimits, toolOwners,
  DEFAULT_STEP_LIMITS, REFUSALS_BEFORE_STOP,
} from "../src/limits.ts";
import { executeStep, type QueryFn } from "../src/step-exec.ts";
import { buildApiTools } from "../src/api-tools.ts";
import { parseFlow } from "../src/store.ts";
import { deployIssues } from "../src/deploy.ts";

// ------------------------------------------------------------------ keys

test("an operation counts under the API it was built for, not the longest name it starts with", () => {
  // `crm`'s operation admin_list is the tool crm_admin_list, beside an API
  // named crm_admin: only the builder knows whose it is.
  const op = (id: string) => ({ id, method: "GET", path: `/${id}`, summary: id, params: [], body: null }) as never;
  const base = { base: "https://x.test", description: "", headers: {}, query: {}, methods: ["GET"] };
  const built = buildApiTools("t", [
    { ...base, name: "crm", resolvedOperations: [op("admin_list")] },
    { ...base, name: "crm_admin", resolvedOperations: [op("purge")] },
  ], undefined, { env: {}, missing: [] });
  const owners = toolOwners(built.owners, []);
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__crm_admin_list", {}, owners), ["calls", "crm"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__crm_admin_purge", {}, owners), ["calls", "crm_admin"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__call_crm_admin", {}, owners), ["calls", "crm_admin"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__call_crm", {}, owners), ["calls", "crm"]);
});

test("each kind of tool counts under the name it is granted as", () => {
  const owners = toolOwners(
    { "mcp__foldrun_apis__crm_list_contacts": "crm", "mcp__foldrun_apis__call_crm": "crm", "mcp__foldrun_apis__crm_admin_purge": "crm_admin" },
    [{ name: "desk_email" }],
  );
  // the web tool: the aggregate and the action
  assert.deepEqual(limitKeysFor("mcp__foldrun_scripts__web", { action: "search", query: "x" }), ["calls", "web", "web.search"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_scripts__web", { action: "Fetch" }), ["calls", "web", "web.fetch"]);
  // a model provider's own search or fetch stands in for the web tool's
  assert.deepEqual(limitKeysFor("WebSearch", {}), ["calls", "web", "web.search"]);
  assert.deepEqual(limitKeysFor("WebFetch", {}), ["calls", "web", "web.fetch"]);
  // an http tool: every operation of an openapi tool, and the generic call, under the tool's name
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__crm_list_contacts", {}, owners), ["calls", "crm"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__call_crm", {}, owners), ["calls", "crm"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__crm_admin_purge", {}, owners), ["calls", "crm_admin"]);
  // a script tool
  assert.deepEqual(limitKeysFor("mcp__foldrun_scripts__desk_email", {}, owners), ["calls", "desk_email"]);
  // an MCP server, every one of its tools
  assert.deepEqual(limitKeysFor("mcp__linear__create_issue", {}), ["calls", "linear"]);
  // the platform's own groups and consults
  assert.deepEqual(limitKeysFor("mcp__foldrun_search__search_files", {}), ["calls", "search"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_ask__ask_person", {}), ["calls", "ask"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_peers__peers_message", {}), ["calls", "peers"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_text__extract_text", {}), ["calls", "text"]);
  assert.deepEqual(limitKeysFor("mcp__foldrun_agents__consult_editor", {}), ["calls", "editor"]);
  // built-ins: the group and the SDK name
  assert.deepEqual(limitKeysFor("Read", {}), ["calls", "read", "Read"]);
  assert.deepEqual(limitKeysFor("Edit", {}), ["calls", "write", "Edit"]);
  assert.deepEqual(limitKeysFor("Bash", {}), ["calls", "code", "Bash"]);
  // a delegation is a call, nothing more; its sub-agent's calls count on their own
  assert.deepEqual(limitKeysFor("Agent", { subagent_type: "r" }), ["calls"]);
});

// ------------------------------------------------------------- the block

test("readLimits takes counts, web.<action> and a nested web block; refuses the rest", () => {
  assert.deepEqual(readLimits({ "web.search": 40, web: 150, crm: "20", calls: 300 }).limits, { "web.search": 40, web: 150, crm: 20, calls: 300 });
  assert.deepEqual(readLimits({ web: { search: 10, fetch: 5 } }).limits, { "web.search": 10, "web.fetch": 5 });
  const bad = readLimits({ "web.surf": 3, crm: 0, calls: 2.5, x: "lots", "a.b": 1 });
  assert.deepEqual(bad.limits, {});
  assert.equal(bad.problems.length, 5);
  assert.match(bad.problems[0], /web\.surf.*web\.search/);
  assert.match(bad.problems[1], /crm: 0 — a whole number of calls, 1 or more/);
  assert.match(readLimits([1, 2]).problems[0], /is a block/);
});

test("tightest wins per key: account, workspace, agent, step", () => {
  assert.deepEqual(
    cascadeLimits([{ calls: 500, "web.search": 100 }, { calls: 300 }, { "web.search": 40, crm: 20 }, { "web.search": 10 }]),
    { calls: 300, "web.search": 10, crm: 20 },
  );
  // dashes and underscores are one tool
  assert.deepEqual(cascadeLimits([{ "desk-email": 5 }, { desk_email: 2 }]), { desk_email: 2 });
  assert.deepEqual(cascadeLimits([undefined, null, {}]), {});
});

test("a step's limits: option, on one line", () => {
  assert.deepEqual(parseStepLimits("{web.search: 10, calls: 50}").limits, { "web.search": 10, calls: 50 });
  assert.deepEqual(parseStepLimits("crm: 3").limits, { crm: 3 });
  const f = parseFlow("f.md", "---\ntrigger: manual\n---\n\n1. [[scout]] — find them\n   limits: {web.search: 10}\n2. [[writer]] — write\n   limits: {calls: 0}\n");
  assert.deepEqual(f.steps[0].limits, { "web.search": 10 });
  assert.equal(f.steps[0].instruction, "find them");
  assert.equal(f.steps[1].limits, undefined);
  assert.match(f.steps[1].problems?.[0] ?? "", /^limits: \{calls: 0\} — calls: 0 — a whole number/);
});

test("the deploy gate refuses a limits: it cannot read", () => {
  const r = deployIssues([
    { path: "AGENTS.md", content: "---\nlimits:\n  calls: none\n---\n" },
    { path: "agents/a/agent.md", content: "---\nname: a\nlimits:\n  web.search: 40\n---\nWork.\n" },
  ]);
  assert.ok(r.some((p) => p.where === "AGENTS.md" && /calls: none/.test(p.message)), JSON.stringify(r));
  assert.ok(!r.some((p) => p.where === "agents/a/agent.md"), JSON.stringify(r));
});

// ------------------------------------------------------------ the counter

test("a call past a limit is refused, counts toward nothing, and the summary says so", () => {
  const c = new CallCounter({ "web.search": 2, web: 3, calls: 10 });
  const search = ["calls", "web", "web.search"];
  const fetch = ["calls", "web", "web.fetch"];
  assert.equal(c.take(search), null);
  assert.equal(c.take(search), null);
  const r = c.take(search);
  assert.equal(r?.message, "limit reached: web.search 2 of 2 this time the agent ran — work with what you have, or say what more you would need");
  assert.equal(c.count("web"), 2, "the refused call was not counted under web");
  assert.equal(c.count("calls"), 2);
  assert.equal(c.take(fetch), null, "another action still has room under web");
  assert.match(c.take(fetch)?.message ?? "", /^limit reached: web 3 of 3/);
  assert.equal(c.summary(), "limits: web.search 2/2, web 3/3, calls 3/10 — 2 calls refused");
  assert.equal(new CallCounter({}).summary(), null);
  const total = new CallCounter({ calls: 1 });
  assert.equal(total.take(["calls", "read", "Read"]), null);
  assert.match(total.take(["calls", "crm"])?.message ?? "", /^limit reached: calls 1 of 1/);
});

// ------------------------------------------------------------- check

test("check: a key that names nothing is an error, a tool not granted a warning", () => {
  const p = limitKeyProblems({ "web.search": 4, calls: 9, crm: 3, ghost: 2, read: 5, hubspot: 1 }, {
    known: ["crm", "hubspot", "desk_email"],
    granted: ["web", "crm", "write"],
  });
  assert.deepEqual(p.map((x) => x.level), ["error", "warn"]);
  assert.match(p[0].message, /^limits: ghost — not a tool this agent could call\. The keys: calls, web, web\.search/);
  assert.match(p[0].message, /crm/);
  assert.match(p[1].message, /^limits: hubspot — this agent is not granted hubspot/);
  // web.<action> without the web tool
  assert.equal(limitKeyProblems({ "web.fetch": 2 }, { known: [], granted: ["read"] })[0].level, "warn");
});

// ------------------------------------------------- the hook, with a fake SDK

type Pre = (i: unknown) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>;

function withAgent(body: (agentDir: string) => Promise<void>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-limits-")));
  const agentDir = path.join(root, "agents", "scout");
  fs.mkdirSync(agentDir, { recursive: true });
  return body(agentDir).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

test("a refused call never runs: the script's counter file stays at the limit", () =>
  withAgent(async (agentDir) => {
    const counterFile = path.join(agentDir, "runs.txt");
    const replies: string[] = [];
    // The SDK's contract, as the fake keeps it: ask the hook, run the tool
    // only when it is not denied, hand the refusal back to the model.
    const query: QueryFn = ({ options }) => {
      const pre = (options as { hooks: { PreToolUse: { hooks: Pre[] }[] } }).hooks.PreToolUse[0].hooks[0];
      return Object.assign((async function* () {
        for (let i = 0; i < 5; i++) {
          const v = await pre({ hook_event_name: "PreToolUse", tool_name: "mcp__foldrun_scripts__lookup", tool_input: { q: String(i) } });
          if (v.hookSpecificOutput?.permissionDecision === "deny") replies.push(v.hookSpecificOutput.permissionDecisionReason ?? "");
          else fs.appendFileSync(counterFile, "x");
        }
        yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
      })(), { async interrupt() {} });
    };
    const events: { type: string; text: string }[] = [];
    const out = await executeStep({
      agentDir, workspaceRoot: path.dirname(path.dirname(agentDir)), libraryRoot: "/nonexistent",
      prompt: "p", model: "haiku", systemPrompt: "s", allowed: ["mcp__foldrun_scripts__lookup"], mcpNames: [], mcpServers: {}, env: {},
      limits: { lookup: 3 }, toolOwners: { mcp__foldrun_scripts__lookup: "lookup" },
      emit: (type, text) => events.push({ type, text }),
    }, query);
    assert.equal(out.status, "completed");
    assert.equal(fs.readFileSync(counterFile, "utf8").length, 3, "the 4th and 5th calls never ran");
    assert.equal(replies.length, 2);
    assert.equal(replies[0], "limit reached: lookup 3 of 3 this time the agent ran — work with what you have, or say what more you would need");
    assert.equal(events.filter((e) => e.type === "info" && /^limit reached: lookup 3 of 3/.test(e.text)).length, 2, "each refusal is on the trace");
    assert.ok(events.some((e) => e.type === "info" && e.text === "limits: lookup 3/3 — 2 calls refused"), JSON.stringify(events));
  }));

test("a sub-agent's calls count toward the same step", () =>
  withAgent(async (agentDir) => {
    const decisions: (string | undefined)[] = [];
    const query: QueryFn = ({ options }) => {
      const pre = (options as { hooks: { PreToolUse: { hooks: Pre[] }[] } }).hooks.PreToolUse[0].hooks[0];
      return Object.assign((async function* () {
        // the step's own search, then the sub-agent's two
        for (const agent of [undefined, "a1", "a1"]) {
          const v = await pre({
            hook_event_name: "PreToolUse", tool_name: "mcp__foldrun_scripts__web", tool_input: { action: "search", query: "q" },
            ...(agent ? { agent_id: agent, agent_type: "researcher" } : {}),
          } as unknown as HookInput);
          decisions.push(v.hookSpecificOutput?.permissionDecision);
        }
        yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
      })(), { async interrupt() {} });
    };
    const events: { type: string; text: string; extra?: { subagent?: string } }[] = [];
    await executeStep({
      agentDir, workspaceRoot: path.dirname(path.dirname(agentDir)), libraryRoot: "/nonexistent",
      prompt: "p", model: "haiku", systemPrompt: "s", allowed: ["mcp__foldrun_scripts__web", "Agent"], mcpNames: [], mcpServers: {}, env: {},
      subagents: [{ name: "researcher", description: "reads", prompt: "r", tools: ["mcp__foldrun_scripts__web"], disallowedTools: [], model: "inherit" }],
      limits: { "web.search": 2 },
      emit: (type, text, extra) => events.push({ type, text, extra: extra as { subagent?: string } }),
    }, query);
    assert.deepEqual(decisions, [undefined, undefined, "deny"]);
    const refusal = events.find((e) => /^limit reached: web\.search 2 of 2/.test(e.text));
    assert.equal(refusal?.extra?.subagent, "researcher", "the refusal names the sub-agent that tried");
    assert.ok(events.some((e) => e.text === "limits: web.search 2/2 — 1 call refused"));
  }));

test("no limits: no counting, no summary line", () =>
  withAgent(async (agentDir) => {
    const query: QueryFn = ({ options }) => {
      const pre = (options as { hooks: { PreToolUse: { hooks: Pre[] }[] } }).hooks.PreToolUse[0].hooks[0];
      return Object.assign((async function* () {
        for (let i = 0; i < 3; i++) assert.deepEqual(await pre({ hook_event_name: "PreToolUse", tool_name: "mcp__x__y", tool_input: {} }), {});
        yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
      })(), { async interrupt() {} });
    };
    const events: string[] = [];
    await executeStep({
      agentDir, workspaceRoot: path.dirname(path.dirname(agentDir)), libraryRoot: "/nonexistent",
      prompt: "p", model: "haiku", systemPrompt: "s", allowed: [], mcpNames: ["x"], mcpServers: {}, env: {},
      emit: (_t, text) => events.push(text),
    }, query);
    assert.ok(!events.some((e) => /^limits:/.test(e)));
  }));

test("repeat: the same tool with the same input is refused past the cap; another input is a different call", () => {
  const c = new CallCounter({ repeat: 2 });
  const same = callKeysFor("mcp__foldrun_apis__call_crm", { b: 2, a: 1 });
  const reordered = callKeysFor("mcp__foldrun_apis__call_crm", { a: 1, b: 2 });
  assert.deepEqual(same, reordered, "key order is not a different call");
  assert.equal(c.take(same), null);
  assert.equal(c.take(reordered), null);
  const third = c.take(same);
  assert.match(third?.message ?? "", /this exact call \(same tool, same input\) 2 of 2 times/);
  assert.equal(c.take(callKeysFor("mcp__foldrun_apis__call_crm", { a: 1, b: 3 })), null);
  assert.equal(c.summary(), "limits: repeat 2/2 — 1 call refused");
  assert.deepEqual(readLimits({ repeat: 5 }).limits, { repeat: 5 });
  assert.deepEqual(limitKeyProblems({ repeat: 5 }, { known: [], granted: [] }), [], "repeat is a word, not a tool");
});

test("every step has default limits, and any level may raise them (13 Nov 2026)", () => {
  assert.deepEqual(cascadeLimits([DEFAULT_STEP_LIMITS]), { calls: 1000, repeat: 25 });
  assert.deepEqual(cascadeLimits([undefined, { calls: 5000 }, undefined, { repeat: 100 }], DEFAULT_STEP_LIMITS), { calls: 5000, repeat: 100 });
});

test("a model that keeps calling past its limits is stopped, and the step fails saying why (prod, 13 Nov 2026)", () =>
  withAgent(async (agentDir) => {
    let asked = 0;
    let interrupted = false;
    // A stuck model: the same call, forever, whatever it is told.
    const query: QueryFn = ({ options }) => {
      const pre = (options as { hooks: { PreToolUse: { hooks: Pre[] }[] } }).hooks.PreToolUse[0].hooks[0];
      return Object.assign((async function* () {
        while (!interrupted && asked < 10_000) {
          asked++;
          await pre({ hook_event_name: "PreToolUse", tool_name: "mcp__foldrun_scripts__lookup", tool_input: { q: "same" } });
          yield { type: "assistant", message: { content: [] } };
        }
      })(), { async interrupt() { interrupted = true; } });
    };
    const events: { type: string; text: string }[] = [];
    const out = await executeStep({
      agentDir, workspaceRoot: path.dirname(path.dirname(agentDir)), libraryRoot: "/nonexistent",
      prompt: "p", model: "haiku", systemPrompt: "s", allowed: ["mcp__foldrun_scripts__lookup"], mcpNames: [], mcpServers: {}, env: {},
      limits: cascadeLimits([DEFAULT_STEP_LIMITS]), toolOwners: { mcp__foldrun_scripts__lookup: "lookup" },
      emit: (type, text) => events.push({ type, text }),
    }, query);
    assert.equal(out.status, "failed");
    assert.equal(asked, DEFAULT_STEP_LIMITS.repeat + REFUSALS_BEFORE_STOP, "25 allowed, 20 refused, then stopped");
    assert.ok(events.some((e) => e.type === "error" && /^stopped: 20 calls were refused by this agent's limits/.test(e.text)), JSON.stringify(events.slice(-3)));
  }));

test("old second-model names map only in deny lists: a project tool named foldrun-review keeps its own cap", () => {
  // Review, 22 Dec 2026: mapping old names in limits took a project tool's
  // cap away. Limits under an old name get `foldrun check`'s rename warning.
  const counter = new CallCounter(cascadeLimits([{ "foldrun-review": 1 }]));
  assert.equal(counter.take(callKeysFor("foldrun-review", {})), null);
  assert.equal(counter.take(callKeysFor("foldrun-review", {}))?.limit, 1);
  const current = new CallCounter(cascadeLimits([{ code_review: 1 }]));
  assert.equal(current.take(callKeysFor("mcp__foldrun_second__review", {})), null);
  assert.equal(current.take(callKeysFor("code_review", {}))?.limit, 1);
});

test("a fetch that opens the browser reserves from the same web.browse limit; browse calls together get a page file each", async () => {
  const { buildScriptTools } = await import("../src/script-tools.ts");
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "browse-count-"));
  try {
    const agentDir = path.join(root, "agents", "a");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(root, "tools", "web"), { recursive: true });
    // Like climb.mjs: takes the first free slot.
    fs.writeFileSync(path.join(root, "tools", "web", "run.mjs"), `import fs from "node:fs";
const dir = process.env.FOLDRUN_WEB_BROWSES_DIR, n = Number(process.env.FOLDRUN_WEB_BROWSES_LIMIT);
if (process.argv.includes("fetch") && dir) for (let i = 1; i <= n; i++) try { fs.closeSync(fs.openSync(dir + "/" + i, "wx")); console.log("opened"); break; } catch {}
console.log("limit " + n + " file " + process.env.FOLDRUN_BROWSER_PAGE_FILE);
await new Promise((r) => setTimeout(r, 300));`);
    const built = buildScriptTools(agentDir, [{ name: "web", run: "project/tools/web/run.mjs", description: "", args: { action: "", mode: "", url: "", actions: "", live: "" }, galleryWeb: true }] as never, {});
    const web = (built.server as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }> }> } }).instance._registeredTools.web;
    const go = async (action: string, mode = "markdown") => (await web.handler({ action, mode, url: "https://a.com/" }, {})).content[0].text;
    assert.match(await go("fetch"), /limit NaN/, "no limit, nothing to hold to");
    const c = new CallCounter({ "web.browse": 3, calls: 10 });
    c.share("web.browse", built.browseSlots!);
    assert.equal(c.take(["calls", "web.browse"]), null);
    c.refund(["web.browse"]);
    assert.equal(c.count("web.browse"), 0);
    assert.equal(c.take(["web.browse"]), null);
    const four = await Promise.all([1, 2, 3, 4].map(() => go("fetch")));
    assert.equal(four.filter((t) => /opened/.test(t)).length, 2, "four together share the two left");
    assert.equal(c.count("web.browse"), 3);
    assert.equal(c.take(["web.browse", "calls"])?.used, 3, "the next browse call is refused");
    assert.equal(c.count("calls"), 1, "and counts nothing");
    assert.match(c.summary()!, /web\.browse 3\/3/);
    const files = (await Promise.all([go("browse"), go("browse"), go("browse")])).map((t) => /file (\S+)/.exec(t)![1]);
    assert.deepEqual(files.sort(), ["page-2.md", "page-3.md", "undefined"]);
    assert.match(await go("browse"), /file undefined/, "alone it is page.md, as before");
    const beside = await Promise.all([go("browse", "screenshot"), go("browse"), go("browse", "text")]);
    assert.ok(beside.every((t) => /file undefined/.test(t)), "only markdown calls write the file, so only they are numbered");
    built.dispose?.();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
