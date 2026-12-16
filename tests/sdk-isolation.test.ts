// An agent gets the tools foldrun grants it and nothing of the person whose
// machine it runs on. A local run handed every agent the signed-in claude.ai
// account's connectors: the hello template's agents had only "the Claude
// Docs ones", no file tools, and wrote nothing.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeStep, sdkEnv, type QueryFn } from "../src/step-exec.ts";

test("a step's SDK session loads no claude.ai connectors and no on-disk MCP config", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-iso-")));
  const agentDir = path.join(root, "agents", "a");
  fs.mkdirSync(agentDir, { recursive: true });
  let seen: Record<string, unknown> | null = null;
  const query: QueryFn = ({ options }) => {
    seen = options as Record<string, unknown>;
    return Object.assign((async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
    })(), { async interrupt() {} });
  };
  try {
    await executeStep({
      agentDir, workspaceRoot: root, libraryRoot: "/nonexistent",
      prompt: "p", model: "haiku", systemPrompt: "s", allowed: ["Read"], mcpNames: [], mcpServers: {}, env: { KEEP: "1" },
      emit: () => {},
    }, query);
    assert.ok(seen, "the query ran");
    const opts = seen as unknown as { strictMcpConfig?: boolean; env?: Record<string, string>; settingSources?: unknown[]; permissionMode?: string };
    assert.equal(opts.strictMcpConfig, true);
    // Never the SDK's choice: unset, it ran auto mode and its classifier
    // refused a granted script before canUseTool saw it.
    assert.equal(opts.permissionMode, "default");
    assert.equal(opts.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.equal(opts.env?.KEEP, "1", "the step's own env is kept");
    assert.deepEqual(opts.settingSources, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sdkEnv: the model process sends no telemetry, update checks or flag fetches (FOL-49)", () => {
  assert.equal(sdkEnv({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" }).CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(sdkEnv(undefined, { A: "b" }).CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
});

test("sdkEnv cannot be talked out of it: the step's env does not switch connectors back on", () => {
  assert.equal(sdkEnv({ ENABLE_CLAUDEAI_MCP_SERVERS: "true" }).ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(sdkEnv(undefined).ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

test("sdkEnv: the model process publishes, schedules, syncs and installs nothing on its own (FOL-338)", () => {
  const e = sdkEnv({ CLAUDE_CODE_DISABLE_ARTIFACT: "0", CLAUDE_CODE_SYNC_SKILLS: "1" });
  assert.equal(e.CLAUDE_CODE_DISABLE_ARTIFACT, "1");
  assert.equal(e.CLAUDE_CODE_DISABLE_CRON, "1");
  assert.equal(e.CLAUDE_CODE_SYNC_SKILLS, "0");
  assert.equal(e.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL, "1");
});

test("a secret named after anything the model process reads goes in under the declared prefix (FOL-338)", async () => {
  const { isModelEnvName } = await import("../src/model-credential.ts");
  for (const n of ["ENABLE_TOOL_SEARCH", "ANTHROPIC_BETAS", "ANTHROPIC_BEDROCK_BASE_URL", "CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_ENV_FILE", "CLAUDECODE", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_LOG_RAW_API_BODIES", "BETA_TRACING_ENDPOINT", "AWS_BEARER_TOKEN_BEDROCK", "MAX_THINKING_TOKENS", "DISABLE_PROMPT_CACHING_OPUS", "ANTHROPIC_API_KEY", "FOLDRUN_MODEL_KEY"]) assert.ok(isModelEnvName(n), n);
  for (const n of ["CRM_TOKEN", "GITHUB_TOKEN", "AWS_ACCESS_KEY_ID", "OPENAI_API_KEY", "MY_ANTHROPIC_KEY", "DISABLE_SOMETHING"]) assert.ok(!isModelEnvName(n), n);
});

test("declaredEnv: reserved names go under the prefix, a prefixed declaration keeps its own value, others pass (FOL-338, Codex)", async () => {
  const { declaredEnv } = await import("../src/model-credential.ts");
  assert.deepEqual(declaredEnv({ CRM: "c", CLAUDE_CODE_USE_VERTEX: "1", OTEL_SERVICE_NAME: "a", FOLDRUN_DECLARED_OTEL_SERVICE_NAME: "b" }), {
    CRM: "c", FOLDRUN_DECLARED_CLAUDE_CODE_USE_VERTEX: "1", FOLDRUN_DECLARED_OTEL_SERVICE_NAME: "b",
  });
  assert.deepEqual(declaredEnv({ HTTPS_PROXY: "x" }, (n) => n === "HTTPS_PROXY"), { FOLDRUN_DECLARED_HTTPS_PROXY: "x" });
});

test("SDK ToolSearch is available to MCP steps and their declared MCP sub-agents without widening grants", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-sdk-search-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "desk");
  const { mcpConfig, buildSubagentSpecs } = await import("../src/runner.ts");
  const { buildApiTools } = await import("../src/api-tools.ts");
  const { parseApis } = await import("../src/store.ts");
  const { SUPPLY_DOOR } = await import("../src/model-supply.ts");
  const api = buildApiTools("acme", parseApis([{ name: "orders", base: "https://example.invalid" }]), undefined, { env: {}, missing: [] });
  t.after(() => api.close());
  const spec = { name: "crm", description: "", env: {}, args: [], headers: {} };
  const crm = mcpConfig({ ...spec, url: "https://example.invalid/mcp" }, "acme", "desk");
  const local = mcpConfig({ ...spec, name: "local", command: "local" }, "acme", "desk");
  for (const server of [crm, local]) assert.equal("alwaysLoad" in server, false);
  const allowed = ["Read", "Agent", "mcp__crm", "mcp__local"];
  const child = { name: "helper", tools: ["mcp__crm__lookup"], description: "help", prompt: "help", model: "inherit", disallowedTools: [] };
  const dir = path.join(root, "agents/manual");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agent.md"), `---
name: manual
description: Uses CRM
tool_search: false
mcpServers:
  crm:
    command: crm
---
Help.`);
  const [manual] = buildSubagentSpecs({
    names: ["manual"], self: "a", workspaceRoot: root, tenant: "acme", parentAllowed: allowed, push: () => {},
  });
  assert.equal(manual.toolSearch, false);
  assert.ok(manual.tools.includes("mcp__crm"));
  const routes: { base?: string; enabled: boolean; toolSearch?: boolean; deny?: boolean; engine?: "foldrun"; sdkToolReferences?: boolean }[] = [
    { base: SUPPLY_DOOR, enabled: true },
    { base: undefined, enabled: true },
    { base: "https://api.anthropic.com/", enabled: true },
    { base: "https://api.deepseek.com/anthropic", enabled: false },
    { base: "https://api.z.ai/api/anthropic", enabled: false },
    { base: "https://api.anthropic.com.example.invalid", enabled: false },
    { base: "http://127.0.0.1:1234", sdkToolReferences: true, enabled: true },
    { base: SUPPLY_DOOR, toolSearch: false, enabled: false },
    { base: SUPPLY_DOOR, deny: true, enabled: false },
    { base: SUPPLY_DOOR, engine: "foldrun", enabled: false },
  ];
  for (const { base, enabled, toolSearch, deny, engine, sdkToolReferences } of routes) {
    let opts: any;
    const query: QueryFn = ({ options }) => {
      opts = options;
      return Object.assign((async function* () {
        yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
      })(), { async interrupt() {} });
    };
    await executeStep({
      agentDir: path.join(root, "agents/a"), workspaceRoot: root, libraryRoot: "/nonexistent",
      prompt: "p", model: "haiku", systemPrompt: "s", allowed, toolSearch, engine, sdkToolReferences, subagents: [child, manual],
      mcpNames: ["crm", "local"], mcpServers: { crm, local, foldrun_apis: api.serverForStep! },
      disallowedTools: ["mcp__crm__delete", ...(deny ? ["ToolSearch"] : [])],
      env: { ENABLE_TOOL_SEARCH: "true", ANTHROPIC_BASE_URL: base }, emit: () => {},
    }, query);
    assert.equal(opts.env.ENABLE_TOOL_SEARCH, enabled ? "auto" : "false");
    assert.equal(opts.env.ANTHROPIC_BASE_URL, base);
    for (const [name, server] of Object.entries({ crm, local })) {
      assert.deepEqual(opts.mcpServers[name], enabled ? server : { ...server, alwaysLoad: true });
      assert.equal("alwaysLoad" in server, false, "attempts do not mutate the shared config");
    }
    await checkAlwaysLoad(opts.mcpServers.foldrun_apis, !enabled);
    assert.deepEqual(opts.agents.manual.tools, manual.tools);
    assert.deepEqual(opts.tools, enabled ? [...allowed, "ToolSearch"] : allowed);
    assert.deepEqual(opts.agents.helper.tools, enabled ? [...child.tools, "ToolSearch"] : child.tools);
    const input = { query: "crm" };
    assert.equal((await opts.canUseTool("ToolSearch", input)).behavior, enabled ? "allow" : "deny");
    assert.equal((await opts.canUseTool("tool_search", input)).behavior, "deny");
    assert.equal((await opts.canUseTool("mcp__crm__delete", {})).behavior, "deny");
    assert.equal((await opts.canUseTool("mcp__crm__lookup", {})).behavior, "allow");
    const pre = opts.hooks.PreToolUse[0].hooks[0];
    const call = { hook_event_name: "PreToolUse", tool_name: "ToolSearch", tool_input: input };
    assert.deepEqual(await pre(call), {});
    assert.equal((await pre({ ...call, agent_id: "manual", agent_type: "manual" })).hookSpecificOutput.permissionDecision, "deny");
    assert.equal((await pre({ ...call, agent_id: "child", agent_type: "helper" })).hookSpecificOutput?.permissionDecision === "deny", !enabled);
    assert.equal((await pre({ ...call, agent_id: "unknown", agent_type: "undeclared" })).hookSpecificOutput.permissionDecision, "deny");
  }
});

async function checkAlwaysLoad(server: import("@anthropic-ai/claude-agent-sdk").McpSdkServerConfigWithInstance, expected: boolean) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { instance, name } = server;
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await instance.connect(a);
    await client.connect(b);
    const { tools } = await client.listTools();
    assert.ok(tools.length, name);
    for (const tool of tools) assert.equal(tool._meta?.["anthropic/alwaysLoad"] === true, expected, name);
  } finally {
    await client.close();
    await instance.close();
  }
}

test("the SDK sees alwaysLoad on core foldrun tools and scripts, leaving API tools deferrable", async (t) => {
  const { buildA2ATools } = await import("../src/a2a-tools.ts");
  const { parseRemotes } = await import("../src/a2a-remotes.ts");
  const { buildApiTools } = await import("../src/api-tools.ts");
  const { parseApis } = await import("../src/store.ts");
  const { buildScriptTools, parseScripts } = await import("../src/script-tools.ts");
  const { buildAskTool, buildPeerTools } = await import("../src/operator.ts");
  const { buildSearchTools, buildHistoryTools, buildDeskTools } = await import("../src/context-tools.ts");
  const { buildConsultTools } = await import("../src/agent-tools.ts");
  const { buildDelegateTools } = await import("../src/delegate-tools.ts");
  const { buildInstallTool } = await import("../src/install-tool.ts");
  const { buildSymbolsTools } = await import("../src/symbols-tool.ts");
  const dir = os.tmpdir();
  const emit = () => {};
  const channel = {
    ask: async () => ({ id: "ask" }), poll: async () => null, inbox: async () => [],
    delegate: async () => ({ id: "job" }), delegation: async () => null,
  };
  const api = buildApiTools("t", parseApis([{ name: "crm", base: "https://example.invalid" }]), undefined, { env: {}, missing: [] });
  const symbols = buildSymbolsTools({ agentDir: dir, workspaceRoot: dir, libraryRoot: dir });
  t.after(() => { api.close(); symbols.dispose(); });
  for (const built of [
    buildA2ATools("t", parseRemotes([{ name: "checker", card: "https://example.invalid/card" }]), undefined,
      { env: {}, missing: [] }, { stateDir: null, runId: "test", step: 0 }),
    buildAskTool({ channel, emit, timeoutSec: 1 }),
    buildPeerTools({ channel, emit, self: "lead", siblings: [] }),
    buildInstallTool({ dir, socket: null, cacheRoot: dir, python: "python3", env: {}, emit }),
    buildDelegateTools({ specs: [{ name: "editor", description: "Edit" }], channel, emit }),
    buildConsultTools([{ name: "expert", systemPrompt: "Help", model: "haiku", effort: null }], {}, emit),
    buildSearchTools([{ label: "knowledge/", dir }]), buildHistoryTools([]), buildDeskTools([]), symbols,
    buildScriptTools(dir, parseScripts([{ name: "greet", run: "greet.mjs" }]), {}),
    api,
  ]) {
    assert.ok(built.server);
    await checkAlwaysLoad(built.server, built !== api);
  }
});
