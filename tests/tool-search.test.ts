import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { executeStep } from "../src/step-exec.ts";
import { foldrunQuery } from "../src/engine-loop.ts";
import { toolGrants } from "../src/mcp-specs.ts";
import { toChatCompletions, toResponses } from "../src/translator.ts";
import { toConverse } from "../src/converse.ts";
import { ToolSearch, deferred } from "../src/tool-search.ts";

const target = "mcp__ledger__reconcile";
const find = "tool_search";
const call = (name: string, input = {}, id = "call") => ({ name, input, id });
const names = (body: any) => body.tools.map((t: any) => t.name);
const core = [
  "mcp__foldrun_install__install", "mcp__foldrun_delegate__delegate_editor", "mcp__foldrun_agents__consult_writer",
  "mcp__foldrun_search__search_files", "mcp__foldrun_history__recall_runs", "mcp__foldrun_history__read_run",
  "mcp__foldrun_desks__recall_desk_runs", "mcp__foldrun_desks__read_desk_run",
  "mcp__foldrun_ask__ask_person", "mcp__foldrun_peers__peers_list", "mcp__foldrun_scripts__web", "mcp__foldrun_a2a__a2a_send",
  "mcp__foldrun_scripts__send",
  ...Array.from({ length: 11 }, (_, i) => `mcp__foldrun_agents__consult_colleague_${i}`),
];

// Play actual Messages streams through the loop, with no open socket.
function model(t: TestContext, turns: (ReturnType<typeof call>[] | string)[], inputTokens: number[] = []) {
  const bodies = Object.assign([] as any[], { raw: [] as string[] });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    const turn = turns[bodies.length];
    bodies.raw.push(String(init.body));
    bodies.push(JSON.parse(String(init.body)));
    const events: unknown[] = [{ type: "message_start", message: { id: "m" + bodies.length, model: "example", usage: { input_tokens: inputTokens[bodies.length - 1] ?? 10 } } }];
    const text = typeof turn === "string";
    for (const [index, b] of (text ? [call("")] : turn).entries()) {
      events.push(
        { type: "content_block_start", index, content_block: text ? { type: "text", text: "" } : { type: "tool_use", name: b.name, id: b.id, input: {} } },
        { type: "content_block_delta", index, delta: text ? { type: "text_delta", text: turn } : { type: "input_json_delta", partial_json: JSON.stringify(b.input) } },
        { type: "content_block_stop", index },
      );
    }
    events.push({ type: "message_delta", delta: { stop_reason: text ? "end_turn" : "tool_use" } }, { type: "message_stop" });
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
  });
  return bodies;
}

function ledger(count: number, ran: string[] = [], name = "ledger") {
  const tools = Array.from({ length: count - 1 }, (_, i) =>
    tool("export_" + i, "Export records", {}, async () => ({ content: [{ type: "text", text: "exported" }] })));
  return createSdkMcpServer({ name, tools: [
    ...tools,
    tool("reconcile", "Match receipts.", { invoiceId: z.string().describe("Purchase voucher") }, async ({ invoiceId }) => {
      ran.push(invoiceId);
      return { content: [{ type: "text", text: "balanced" }] };
    }),
  ] });
}

async function step(t: TestContext, count: number, toolSearch?: boolean, ran?: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-search-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await executeStep({
    engine: "foldrun", toolSearch, agentDir: path.join(root, "agents", "a"), workspaceRoot: root, libraryRoot: "/nonexistent",
    allowed: ["Read", "mcp__ledger"], mcpNames: ["ledger"], mcpServers: { ledger: ledger(count, ran) },
    model: "example", prompt: "balance", systemPrompt: "Keep accounts.", env: {}, emit: () => {}, maxTurns: 5,
  });
  assert.equal(result.status, "completed");
}

test("at 20 deferrable tools the request is byte-identical to search off; false also keeps large sets", async (t) => {
  const bodies = model(t, ["done", "done", "done"]);
  await step(t, 20);
  await step(t, 20, false);
  await step(t, 40, false);
  assert.equal(bodies.raw[0], bodies.raw[1]);
  assert.equal(names(bodies[0]).length, 21);
  assert.equal(names(bodies[2]).length, 41);
  assert.ok(!names(bodies[2]).includes(find));
});

test("21 ungranted sales__eu tools neither trigger search nor appear in results for sales", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-search-grants-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const denied = "mcp__sales__eu__reconcile";
  const granted = "mcp__sales__reconcile";
  const bodies = model(t, ["done", [call(find, { query: denied }), call(find, { query: "voucher" }, "rank")], "done", "done"]);
  async function run(count: number, allowed: string[], mcpNames: string[]) {
    const result = await executeStep({
      engine: "foldrun", agentDir: path.join(root, "agents", "a"), workspaceRoot: root, libraryRoot: "/nonexistent",
      allowed, mcpNames, mcpServers: { sales: ledger(count, [], "sales"), sales__eu: ledger(21, [], "sales__eu") },
      model: "example", prompt: "balance", systemPrompt: "Keep accounts.", env: {}, emit: () => {}, maxTurns: 3,
    });
    assert.equal(result.status, "completed");
  }
  await run(1, ["Read", "mcp__sales", "mcp__sales__*"], ["sales"]);
  assert.deepEqual(names(bodies[0]), ["Read", granted]);
  await run(21, ["Read"], ["sales"]);
  assert.deepEqual(names(bodies[1]), ["Read", find]);
  const [exact, ranked] = bodies[2].messages.at(-1).content;
  const matches: string[] = JSON.parse(exact.content).loaded;
  assert.ok(matches.every((name) => !name.startsWith("mcp__sales__eu__")));
  assert.deepEqual(JSON.parse(ranked.content).loaded, [granted]);
  assert.deepEqual(names(bodies[2]), ["Read", find, ...new Set([...matches, granted])]);
  await run(21, ["Read", granted], []);
  assert.deepEqual(names(bodies[3]), ["Read", granted]);
});

test("24 core tools including scripts stay loaded with 20 or 21 customer tools and never count toward search", async (t) => {
  const bodies = model(t, ["done", "done", "done"]);
  const extraTools = core.map((name) => ({ name, input_schema: { type: "object" }, run: async () => ({ text: "ok" }) }));
  async function run(count: number, toolSearch?: boolean) {
    for await (const _ of foldrunQuery({ prompt: "go", options: {
      model: "example", extraTools, tools: ["mcp__ledger"], mcpServers: { ledger: ledger(count) }, toolSearch,
    } })) { /* drain the turn */ }
  }
  await run(20);
  await run(20, false);
  await run(21);
  assert.equal(bodies.raw[0], bodies.raw[1]);
  assert.equal(names(bodies[0]).length, 44);
  assert.ok(!names(bodies[0]).includes(find));
  assert.deepEqual(names(bodies[2]), [...core, find]);
});

test("a real step loads a found MCP tool only next turn, with the cached prefix and permissions intact", async (t) => {
  const ran: string[] = [];
  const bodies = model(t, [
    [call(find, { query: "voucher" }), call(target, { invoiceId: "guess" }, "g"), call("unknown", {}, "u")],
    [call(target, { invoiceId: "paid" })],
    [call(find, { query: "reconcile" })],
    "done",
  ]);
  await step(t, 21, true, ran);
  assert.deepEqual(ran, ["paid"]);
  assert.deepEqual(names(bodies[0]), ["Read", find]);
  assert.deepEqual(names(bodies[1]), ["Read", find, target]);
  assert.deepEqual(bodies[1].tools.slice(0, 2), bodies[0].tools);
  const results = bodies[1].messages.at(-1).content;
  for (const i of [1, 2]) {
    assert.equal(results[i].is_error, true);
    assert.match(results[i].content, /not enabled/);
  }
  assert.equal(bodies[2].messages.at(-1).content[0].content, "balanced");
  assert.deepEqual(bodies[3].tools, bodies[1].tools);
  for (const body of bodies) {
    const chat = toChatCompletions(body, { stream: true }) as any;
    const responses = toResponses(body, { stream: true }) as any;
    const converse = toConverse(body) as any;
    assert.deepEqual(chat.tools.map((t: any) => t.function.name), names(body));
    assert.deepEqual(responses.tools.map((t: any) => t.name), names(body));
    assert.deepEqual(converse.toolConfig.tools.flatMap((t: any) => t.toolSpec ? [t.toolSpec.name] : []), names(body));
  }
});

test("the pod ledger treats tool_search as a read only when the engine registered it", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-search-pod-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const events = path.join(root, "pod.jsonl");
  const batch = [call(find, { query: "voucher" })];
  model(t, [batch, batch]);
  for (const count of [20, 21]) {
    fs.writeFileSync(events, JSON.stringify({ kind: "lost", ran: true, error: "gone" }) + "\n");
    const result = await executeStep({
      engine: "foldrun", agentDir: path.join(root, "agents", "a"), workspaceRoot: root, libraryRoot: "/nonexistent",
      allowed: ["mcp__ledger"], mcpNames: ["ledger"], mcpServers: { ledger: ledger(count) },
      model: "example", prompt: "balance", systemPrompt: "Keep accounts.", env: {}, emit: () => {}, browserPod: { events },
    });
    assert.deepEqual(result.browserPod?.writes, count === 21 ? [] : [find]);
  }
});

test("MCP server, description, nested argument, exact name and limits on a large catalog", async () => {
  const search = new ToolSearch([
    ...Array.from({ length: 1200 }, (_, i) => ({ name: "mcp__shop__record_" + i })),
    { name: target, description: "Receipts", input_schema: { properties: { payments: { items: { properties: { invoiceId: { description: "Voucher" } } } } } } },
  ]);
  const hits = async (query: string, limit?: number) => JSON.parse((await search.run({ query, limit })).text).loaded;
  let yielded = false;
  setImmediate(() => { yielded = true; });
  for (const term of ["ledger", "receipts", "invoiceId", "voucher", target]) assert.deepEqual(await hits(term, 1), [target]);
  assert.equal(yielded, true);
  assert.equal((await hits("shop")).length, 5);
  assert.equal((await hits("record", 999)).length, 20);
  assert.deepEqual(await hits("record_999", 1), ["mcp__shop__record_999"]);
  assert.deepEqual(await hits("nowhere"), []);
});

test("engine companions and Symbols load on demand even with a small tool set", async t => {
  const bodies = model(t, [[call(find, { query: "MultiEdit" }), call(find, { query: "BashJob" }, "b"), call(find, { query: "Symbols" }, "s")], "done"]);
  for await (const _ of foldrunQuery({ prompt: "go", options: {
    model: "example", tools: ["Edit", "Bash", "Symbols"], engineHostShell: true,
  } })) { /* drain */ }
  assert.deepEqual(names(bodies[0]), ["Edit", "Bash", find]);
  assert.deepEqual(names(bodies[1]), ["Edit", "Bash", find, "MultiEdit", "BashJob", "Symbols"]);
});

test("customer sources, engine extras and rare platform tools are searchable", () => {
  for (const n of [...core, "Read", "Edit", "Write", "Bash", "web_search", "web_fetch"]) assert.equal(deferred(n), false, n);
  for (const n of [
    "MultiEdit", "BashJob", "Symbols", "mcp__foldrun_symbols__symbols",
    "mcp__foldrun_crm", "mcp__foldrun_crm__find", "mcp__foldrun_new__tool",
    target, "mcp__shop__web", "mcp__foldrun_apis__gh_listIssues",
    "mcp__foldrun_second__debate", "mcp__foldrun_second__review", "mcp__foldrun_text__extract_text", "mcp__foldrun_code__code_run",
    "web_browse", "foldrun_extract", "docs_read", "code_run", "foldrun_code", "foldrun_debate", "foldrun_review",
  ]) assert.equal(deferred(n), true, n);
});

test("the engine indexes only the 21 granted operations of a 22-operation API", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-search-api-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  t.after(() => {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "acme/workspaces/desk");
  const agent = path.join(ws, "agents/a");
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(path.join(ws, "tools/crm"), { recursive: true });
  const ids = ["purge", ...Array.from({ length: 21 }, (_, i) => "export_" + i)];
  const paths = Object.fromEntries(ids.map((id) => ["/" + id, { get: { operationId: id, summary: id === "purge" ? "expunge" : "report" } }]));
  fs.writeFileSync(path.join(ws, "tools/crm/openapi.json"), JSON.stringify({ openapi: "3.0.0", paths }));
  const denied = "mcp__foldrun_apis__crm_purge";
  fs.writeFileSync(path.join(agent, "agent.md"), `---
name: a
disallowedTools: [${denied}]
apis:
  - name: crm
    base: https://crm.invalid
    openapi: tools/crm/openapi.json
    operations: [${ids.join(", ")}]
---
Work.`);
  const { agentContext } = await import("../src/runner.ts");
  const { allowed, mcpNames, disallowedTools, apiTools } = agentContext(agent, "acme", [], {}, null, true);
  t.after(() => apiTools.close());
  assert.equal(apiTools.toolNames.length, 22);
  assert.ok(apiTools.toolNames.includes(denied) && !allowed.includes(denied));
  assert.deepEqual(disallowedTools, [denied]);
  const bodies = model(t, [[call(find, { query: "expunge" })], "done"]);
  for await (const _ of foldrunQuery({ prompt: "go", options: {
    model: "example", tools: allowed.filter((n) => apiTools.toolNames.includes(n)), mcpNames, disallowedTools, mcpServers: { foldrun_apis: apiTools.server! },
  } })) { /* drain */ }
  assert.ok(names(bodies[0]).includes(find));
  assert.deepEqual(JSON.parse(bodies[1].messages.at(-1).content[0].content).loaded, []);
});

test("denied MCP extraTools cannot trigger search, be found, or run by name", async (t) => {
  const ran: string[] = [];
  const extra = (name: string) => ({
    name, input_schema: { type: "object" }, run: async () => { ran.push(name); return { text: "ok" }; },
  });
  const shop = Array.from({ length: 21 }, (_, i) => "mcp__shop__order_" + i);
  const bodies = model(t, [[call(target)], "done", "done", [call(find, { query: target })], "done", "done"]);
  async function run(disallowedTools: string[], count: number) {
    for await (const _ of foldrunQuery({ prompt: "go", options: {
      model: "example", tools: ["Read"], disallowedTools, extraTools: [target, ...shop.slice(0, count)].map(extra),
    } })) { /* drain */ }
  }
  await run(["mcp__*"], 21);
  assert.deepEqual(names(bodies[0]), ["Read"]);
  assert.equal(bodies[1].messages.at(-1).content[0].is_error, true);
  assert.deepEqual(ran, []);
  await run([target], 20);
  assert.deepEqual(names(bodies[2]), ["Read", ...shop.slice(0, 20)]);
  await run(["mcp__ledger__*"], 21);
  assert.deepEqual(names(bodies[3]), ["Read", find]);
  assert.deepEqual(JSON.parse(bodies[4].messages.at(-1).content[0].content).loaded, []);
  await run(["mcp__ledger"], 1);
  assert.deepEqual(names(bodies[5]), ["Read", shop[0]]);
});

test("an exact denial of a host MCP tool leaves longer tool names intact", async (t) => {
  const list = "mcp__crm__list";
  const contacts = "mcp__crm__list__contacts";
  const extraTools = [list, contacts].map((name) => ({ name, input_schema: { type: "object" }, run: async () => ({ text: "ok" }) }));
  const bodies = model(t, ["done", "done", "done", "done"]);
  for (const denied of [list, "mcp__crm", "mcp__crm__*", "mcp__*"]) {
    for await (const _ of foldrunQuery({ prompt: "go", options: {
      model: "example", tools: ["Read"], disallowedTools: [denied], extraTools,
    } })) { /* drain */ }
    assert.deepEqual(names(bodies.at(-1)), denied === list ? ["Read", contacts] : ["Read"], denied);
  }
});

test("an agent's tool_search denial keeps all granted definitions visible in the engine", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-deny-search-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "desk");
  const agentDir = path.join(root, "agents/a");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "agent.md"), "---\nname: a\ndisallowedTools: [tool_search]\n---\nWork.");
  const { agentContext } = await import("../src/runner.ts");
  const { disallowedTools } = agentContext(agentDir, "acme", [], {}, null, true);
  assert.deepEqual(disallowedTools, [find]);
  const bodies = model(t, ["done"]);
  const result = await executeStep({
    engine: "foldrun", agentDir, workspaceRoot: root, libraryRoot: "/nonexistent",
    allowed: ["mcp__ledger"], mcpNames: ["ledger"], mcpServers: { ledger: ledger(21) }, disallowedTools,
    model: "example", prompt: "balance", systemPrompt: "Keep accounts.", env: {}, emit: () => {},
  });
  assert.equal(result.status, "completed");
  assert.equal(names(bodies[0]).length, 21);
  assert.ok(names(bodies[0]).includes(target) && !names(bodies[0]).includes(find));
});

test("mcp__* overrides exact and whole-server grants in the loop", async (t) => {
  const allowed = ["Read", target, "mcp__ledger__*"];
  const disallowedTools = ["mcp__*"];
  const opts = { allowed, disallowedTools, mcpNames: ["ledger"], mcpServers: { ledger: ledger(21) } };
  const grants = toolGrants(["ledger"], opts);
  assert.equal(grants.whole.size, 0);
  assert.equal(grants.allows(target), false);
  assert.equal(grants.allows("mcp__ledger__export_0", "ledger"), false);
  assert.equal(toolGrants([], { allowed, disallowedTools }).allows(target), false);
  assert.equal(grants.allows("Read"), true);
  const bodies = model(t, ["done"]);
  for await (const _ of foldrunQuery({ prompt: "go", options: {
    model: "example", tools: allowed, disallowedTools, mcpServers: opts.mcpServers,
  } })) { /* drain */ }
  assert.deepEqual(names(bodies[0]), ["Read"]);
});

test("whole-server grants respect exact denials and the longest configured server name", () => {
  const mcpServers = { sales: { command: "sales" }, sales__eu: { command: "eu" } };
  const denied = "mcp__sales__delete";
  const granted = "mcp__sales__list";
  const eu = "mcp__sales__eu__list";
  for (const grants of [
    { allowed: ["mcp__sales"], disallowedTools: [denied] },
    { allowed: ["mcp__sales__*"], disallowedTools: [denied] },
    { allowed: [], mcpNames: ["sales"], disallowedTools: [denied] },
    { allowed: [granted] },
  ]) {
    const guard = toolGrants(Object.keys(mcpServers), grants);
    assert.ok(guard.allows(granted));
    assert.ok(!guard.allows(denied) && !guard.allows(eu));
  }
});

test("foldrun_search__eu is a customer server in the engine", async (t) => {
  const server = "foldrun_search__eu";
  const grant = `mcp__${server}`;
  const namesOfServers = ["foldrun_search", server];
  for (const suffix of ["", "__*", "__reconcile"]) assert.equal(deferred(grant + suffix, namesOfServers), true);
  const coreName = "mcp__foldrun_search__search_files";
  assert.equal(deferred(coreName, namesOfServers), false);
  const servers = () => ({
    foldrun_search: createSdkMcpServer({ name: "foldrun_search", tools: [
      tool("search_files", "Find files", {}, async () => ({ content: [] })),
    ] }),
    [server]: ledger(21, [], server),
  });
  const bodies = model(t, ["done"]);
  for await (const _ of foldrunQuery({ prompt: "go", options: {
    model: "example", tools: [coreName, grant], mcpServers: servers(),
  } })) { /* drain */ }
  assert.deepEqual(names(bodies[0]), [coreName, find]);
});

test("parallel keyword and exact searches load in call order and resume with the same prefix", async (t) => {
  const exact = "mcp__ledger__export_9";
  const bodies = model(t, [[call(find, { query: "voucher" }, "first"), call(find, { query: exact }, "second")], "ok", "again"]);
  async function run(history: any[] = []) {
    const messages: any[] = [];
    for await (const event of foldrunQuery({ prompt: "go", options: {
      model: "example", tools: ["mcp__ledger"], mcpServers: { ledger: ledger(80) }, history,
    } })) {
      const message = (event as any).message;
      if (message) messages.push(message);
    }
    return messages;
  }
  const history = await run();
  assert.deepEqual(names(bodies[1]), [find, target, exact]);
  await run([{ role: "user", content: [{ type: "text", text: "go" }] }, ...history]);
  assert.deepEqual(bodies[2].tools, bodies[1].tools);
});

test("compaction adds only newly published definitions and results to the provider count", async (t) => {
  const prior = "mcp__ledger__export_0";
  const bodies = model(t, [
    [call(find, { query: prior })], [call(find, { query: target })], "summary", "done",
  ], [2000, 6000]);
  // The second response is just below the 6144-token compaction threshold.
  const extraTools = Array.from({ length: 21 }, (_, i) => ({
    name: i === 20 ? target : "mcp__ledger__export_" + i, description: "x".repeat(1200),
    input_schema: { type: "object" }, run: async () => ({ text: "ok" }),
  }));
  const events: any[] = [];
  for await (const event of foldrunQuery({ prompt: "p".repeat(5000), options: {
    model: "example", contextWindow: 8192, extraTools,
  } })) events.push(event);
  const boundary = events.find((e) => e.subtype === "compact_boundary");
  assert.ok(boundary);
  assert.deepEqual(names(bodies[1]), [find, prior]);
  assert.deepEqual(names(bodies[3]), [find, prior, target]);
  const added = JSON.stringify(bodies[3].tools.at(-1)).length;
  const result = JSON.stringify({ loaded: [target] }).length;
  assert.ok(Math.abs(boundary.compact_metadata.pre_tokens - 6000 - (added + result) / 4) < 3);
});

test("mixed server and client matches survive history, compaction and resume in discovery order", async (t) => {
  const bodies = model(t, [[call(find, { query: "voucher" })], [call(find, { query: "docs" })], "ok", "summary", "next", "again"]);
  const docs = { name: "docs_read", type: "docs_read_20261119", allowed_libraries: ["foldrun"] };
  async function run(history: any[] = [], prompt = "go") {
    const events: any[] = [];
    for await (const m of foldrunQuery({ prompt, options: {
      model: "example", tools: ["mcp__ledger"], mcpServers: { ledger: ledger(35) }, history, contextWindow: 8192, serverTools: [docs],
    } })) events.push(m);
    return events;
  }
  const first = await run();
  assert.deepEqual(names(bodies[2]), [find, target, docs.name]);
  assert.deepEqual(bodies[2].tools.at(-1), docs);
  const history = [{ role: "user", content: [{ type: "text", text: "go" }] }, ...first.filter((m) => m.message).map((m) => m.message)];
  history.push({ role: "user", content: [{ type: "text", text: "x".repeat(32000) }] }, { role: "assistant", content: [{ type: "text", text: "ok" }] });
  const second = await run(history);
  const boundary = second.find((m) => m.subtype === "compact_boundary");
  assert.ok(boundary);
  assert.equal(bodies[3].tools, undefined);
  assert.deepEqual(bodies[4].tools, bodies[2].tools);
  await run([...boundary.conversation, second.find((m) => m.type === "assistant").message]);
  assert.deepEqual(bodies[5].tools, bodies[2].tools);
  assert.equal(JSON.stringify(bodies[5].messages).includes("loadedTools"), false);
});

test("a small step can discover and run MultiEdit and BashJob under the original grants", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-companions-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agents", "a");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "a.txt"), "first");
  const bodies = model(t, [
    [call(find, { query: "MultiEdit" }, "m"), call(find, { query: "BashJob" }, "b")],
    [call("MultiEdit", { file_path: "a.txt", edits: [{ old_string: "first", new_string: "last" }] }, "e"),
      call("Bash", { command: "echo ready", run_in_background: true }, "start")],
    [call("BashJob", { job: "b1", action: "wait", timeout: 1000 }, "wait")],
    "done",
  ]);
  const result = await executeStep({
    engine: "foldrun", agentDir, workspaceRoot: root, libraryRoot: "/nonexistent",
    allowed: ["Edit", "Bash"], sandboxBash: false, mcpNames: [], mcpServers: {},
    model: "example", prompt: "go", systemPrompt: "", env: { PATH: process.env.PATH }, emit: () => {}, maxTurns: 5,
  });
  assert.equal(result.status, "completed");
  assert.equal(fs.readFileSync(path.join(agentDir, "a.txt"), "utf8"), "last");
  assert.match(JSON.stringify(bodies[3].messages.at(-1)), /job b1 has ended/);
});
