// A step's costUsd is list price × tokens, before the margin, whoever pays.
// The Agent SDK prices a model newer than itself as another one: production's
// Sonnet 5.6 steps said $0.116104 where the ledger said $0.058052.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import { registerPlatform, resetPlatform, type ServedRoute } from "../src/platform.ts";
import { billedTokenCost, type StepRecord } from "../src/store.ts";
import { budgetTokenSpend } from "../src/run-budget.ts";
import { executeStep } from "../src/step-exec.ts";
import { judgeCall } from "../src/evals.ts";
import { runToolLoop } from "../src/tool-loop.ts";
import type { ContainerStepOutcome } from "../src/run-container.ts";
import type { EgressLease } from "../src/egress.ts";

const M = 1e-6;
/** The console's list, as platform.modelPrice answers from it. */
const LIST: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number; over?: { overPromptTokens: number; input: number; output: number; cacheRead: number; cacheWrite: number } }> = {
  "anthropic/claude-sonnet-5-6": { input: 2 * M, output: 10 * M, cacheRead: 0.1 * M, cacheWrite: 2.5 * M },
  "anthropic/claude-haiku-5-5": { input: 0.1 * M, output: 0.5 * M, cacheRead: 0.01 * M, cacheWrite: 0.125 * M, over: { overPromptTokens: 100_000, input: 0.5 * M, output: 2.5 * M, cacheRead: 0.05 * M, cacheWrite: 0.625 * M } },
};
const near = (got: number | null | undefined, want: number, why = "") => assert.ok(typeof got === "number" && Math.abs(got - want) < 1e-9, `${why} ${got}, not ${want}`);

/** The example from production: 6 input, 4,225 output, 11,277 cache read, 5,865 cache written. */
const RIGHT = 0.0580522;
const SDK_SAID = 0.1161044;
const example = {
  status: "completed" as const, result: "done", costUsd: SDK_SAID,
  usage: { inputTokens: 6 + 11277 + 5865, outputTokens: 4225, cacheReadTokens: 11277, cacheWriteTokens: 5865 },
  spend: [{ model: "claude-sonnet-5-6", own: true as const, calls: [[17148, 4225, 11277, 5865] as [number, number, number, number]] }],
};

async function runs(o: { outcomes: Partial<ContainerStepOutcome>[]; model?: string; retry?: number; operator?: "door" | "plain"; served?: ServedRoute; asked?: (ServedRoute | undefined)[]; says?: (string | null)[] }): Promise<StepRecord> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-step-cost-"));
  const prev = Object.fromEntries(["FOLDRUN_DATA", "FOLDRUN_RUN_ISOLATION", "ANTHROPIC_API_KEY"].map((k) => [k, process.env[k]]));
  Object.assign(process.env, { FOLDRUN_DATA: root, FOLDRUN_RUN_ISOLATION: "fake", ANTHROPIC_API_KEY: "sk-a" + "nt-api03-test-000000" });
  let n = 0;
  registerPlatform({
    isolation: { fake: async (a) => {
      const line = o.says?.[n];
      if (line) a.emit("error", line);
      return o.outcomes[Math.min(n++, o.outcomes.length - 1)] as ContainerStepOutcome;
    } },
    platformKeyAllowed: () => !!o.operator,
    operatorDoor: o.operator === "door" ? () => true : undefined,
    modelSupply: () => (o.operator ? { kind: "none" } : { kind: "foldrun", provider: "anthropic", tiers: { default: "claude-sonnet-5-6", fast: "claude-haiku-5-5" }, door: true }),
    // On Bedrock at 1.1 times the list.
    modelPrice: (provider, model, route) => {
      o.asked?.push(route);
      const p = LIST[`${provider}/${model}`];
      const up = (c: typeof p) => ({ ...c, input: c.input * 1.1, output: c.output * 1.1, cacheRead: c.cacheRead * 1.1, cacheWrite: c.cacheWrite * 1.1 });
      return !p ? null : route === "bedrock" ? { ...up(p), ...(p.over ? { over: { ...p.over, ...up(p.over as typeof p) } } : {}) } : p;
    },
    servedRoute: async (_tenant, _run, meter) => (meter ? o.served ?? null : null),
    egress: { lease: async () => ({ url: "http://egress.test/e/tok", commit: async () => {}, drainLog: async () => [], release: async () => {} }) as unknown as EgressLease },
  });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/worker"), { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/worker/agent.md"), `---\nname: worker\ndescription: works\nmodel: ${o.model ?? "claude-sonnet-5-6"}\n---\n\nWork.\n`);
    const r = startFlowRun("acme", "desk", [{ agent: "worker", instruction: "work", group: 1, optional: false, ...(o.retry ? { retry: o.retry } : {}) }], "f");
    return (await waitForRun("acme", "desk", r.id, 60_000)).run!.steps[0];
  } finally {
    resetPlatform();
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const said = (s: StepRecord) => s.events.map((e) => e.text).join("\n");

test("the production example: $0.058052 on the step, not the SDK's $0.116104", async () => {
  for (const model of ["claude-sonnet-5-6", "sonnet"]) {
    const s = await runs({ outcomes: [example], model });
    near(s.costUsd, RIGHT, `${model}: ${said(s)}`);
    near(s.tries?.[0].costUsd, RIGHT, "its attempt");
    near(budgetTokenSpend({ steps: [s] }), RIGHT, "what budget: counts");
    assert.equal(s.costEstimated, undefined);
    assert.equal(billedTokenCost(s), 0, "metered at the door: never charged from the step");
  }
});

test("a sandbox from before calls were sent by model: its token totals at the list price", async () => {
  const { spend: _spend, ...old } = example;
  near((await runs({ outcomes: [old] })).costUsd, RIGHT);
});

test("a model with no price keeps the SDK's figure and says it is an estimate", async () => {
  const s = await runs({ model: "claude-new-9", outcomes: [{ ...example, spend: [{ ...example.spend[0], model: "claude-new-9" }] }] });
  near(s.costUsd, SDK_SAID);
  assert.equal(s.costEstimated, true);
  assert.equal(s.tries?.[0].costEstimated, true);
});

test("a name the runaway guard can only guess at is not a known price", async () => {
  // knownPrice() reads "haiku" in it; the list has no such model.
  const s = await runs({ model: "claude-haiku-9", outcomes: [{ ...example, spend: [{ ...example.spend[0], model: "claude-haiku-9" }] }] });
  near(s.costUsd, SDK_SAID);
  assert.equal(s.costEstimated, true);
});

test("a sub-agent on another model is priced at its own; one with no price leaves the whole an estimate", async () => {
  const sub = (model: string) => ({ ...example, costUsd: 9, turnsCostUsd: 5, spend: [...example.spend, { model, declared: "haiku", calls: [[1000, 1000, 0, 0] as [number, number, number, number]] }] });
  const s = await runs({ outcomes: [sub("claude-haiku-5-5")] });
  near(s.costUsd, RIGHT + 1000 * 0.1 * M + 1000 * 0.5 * M);
  assert.equal(s.costEstimated, undefined);
  assert.equal((await runs({ outcomes: [sub("claude-new-9")] })).costEstimated, true);
});

test("a retried step is the sum of its attempts at the list price", async () => {
  const s = await runs({ retry: 1, outcomes: [{ ...example, status: "failed" }, example] });
  assert.equal(s.tries?.length, 2, said(s));
  near(s.costUsd, 2 * RIGHT);
});

test("the platform's own credential: charged once, at the list price; nothing when its door metered it", async () => {
  const plain = await runs({ operator: "plain", outcomes: [example] });
  assert.equal(plain.supply, "operator");
  near(billedTokenCost(plain), RIGHT);
  const door = await runs({ operator: "door", outcomes: [example] });
  assert.equal(door.meteredAtDoor, true);
  near(door.costUsd, RIGHT);
  assert.equal(billedTokenCost(door), 0);
});

// The real Agent SDK and foldrun's own loop, against a server on this machine.
for (const [served, times] of [["api", 1], ["login", 1], ["bedrock", 1.1], [undefined, 1]] as const) {
  test(`a step is priced by who served it: ${served ?? "not known"}`, async () => {
    const asked: (ServedRoute | undefined)[] = [];
    const s = await runs({ outcomes: [example], served, asked });
    near(s.costUsd, RIGHT * times);
    assert.equal(asked.at(-1), served);
    assert.equal(billedTokenCost(s), 0, "the door charged it");
  });
}

test("the operator's own credential goes to Anthropic: its price, a long Haiku prompt on its own card", async () => {
  const asked: (ServedRoute | undefined)[] = [];
  const calls: [number, number, number, number][] = [[150_000, 1_000, 0, 0]];
  const s = await runs({ operator: "plain", model: "claude-haiku-5-5", asked, outcomes: [{ ...example, spend: [{ model: "claude-haiku-5-5", own: true, calls }] }] });
  near(s.costUsd, 150_000 * 0.5 * M + 1_000 * 2.5 * M);
  near(billedTokenCost(s), s.costUsd!);
  assert.equal(asked.at(-1), "api");
});

test("a step that goes on to the operator's fallback after Bedrock refused it: the fallback's price for what the fallback did", async () => {
  const env = { FOLDRUN_FALLBACK_BASE_URL: "http://fallback.invalid", FOLDRUN_FALLBACK_TOKEN: "t", FOLDRUN_FALLBACK_SONNET_MODEL: "claude-sonnet-5-6" };
  Object.assign(process.env, env);
  try {
    const refused = { ...example, status: "failed" as const, result: "", costUsd: 0, usage: null, spend: [] };
    const s = await runs({ operator: "door", served: "bedrock", says: ["API Error: 402 insufficient credits", null], outcomes: [refused, example] });
    assert.match(said(s), /on the fallback provider/);
    near(s.costUsd, RIGHT);
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
  }
});

test("a model's own prefix says whose price list it is on, over the step's provider", async () => {
  const { listedPrice } = await import("../src/list-price.ts");
  registerPlatform({ modelPrice: (provider, model) => (provider === "openai" && model === "gpt-x" ? { input: 1, output: 2 } : null) });
  try {
    for (const provider of ["anthropic", "openai", null]) assert.deepEqual(listedPrice(provider, "openai/gpt-x"), { input: 1, output: 2 }, String(provider));
  } finally {
    resetPlatform();
  }
});

type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
async function withModel(usage: Usage, body: (env: Record<string, string>, calls: () => number) => Promise<void>, tool?: string) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      // As long as a real model takes to begin, near enough for a stop to land between turns.
      if (tool) await new Promise((r) => setTimeout(r, 150));
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) return void res.writeHead(404).end("{}");
      calls++;
      const send = (type: string, o: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      send("message_start", { message: { id: `msg_${calls}`, type: "message", role: "assistant", model: JSON.parse(raw).model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } });
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "PASS fine" } });
      send("content_block_stop", { index: 0 });
      if (tool) {
        send("content_block_start", { index: 1, content_block: { type: "tool_use", id: `toolu_${calls}`, name: tool, input: {} } });
        send("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: "{}" } });
        send("content_block_stop", { index: 1 });
      }
      send("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
      send("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cost-home-"));
  registerPlatform({ modelPrice: (provider, model) => LIST[`${provider}/${model}`] ?? null });
  try {
    await body({ HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, ANTHROPIC_API_KEY: "sk-local-test" }, () => calls);
  } finally {
    resetPlatform();
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const USAGE: Usage = { input_tokens: 6, output_tokens: 4225, cache_read_input_tokens: 11277, cache_creation_input_tokens: 5865 };

test("a judge's cost and a tool loop's are the list price too", { timeout: 120_000 }, () =>
  withModel(USAGE, async (env) => {
    const judged = await judgeCall("is fine", "fine", "claude-sonnet-5-6", undefined, env);
    near(judged.costUsd, RIGHT, "judge");
    assert.equal(judged.estimated, undefined);
    const guessed = await judgeCall("is fine", "fine", "claude-new-9", undefined, env);
    near(guessed.costUsd, SDK_SAID, "no price: the SDK's");
    assert.equal(guessed.estimated, true);
    const loop = await runToolLoop({ system: "s", prompt: "p", tools: [], model: "claude-sonnet-5-6", env, maxTurns: 1, maxBudgetUsd: 5, maxOutputTokens: 1000, wallSeconds: 60 });
    near(loop.costUsd, RIGHT, "loop");
    near(loop.usage?.costUsd, RIGHT, "loop usage");
    assert.equal(loop.costEstimated, undefined);
    const unknown = await runToolLoop({ system: "s", prompt: "p", tools: [], model: "claude-new-9", env, maxTurns: 1, maxBudgetUsd: 5, maxOutputTokens: 1000, wallSeconds: 60 });
    near(unknown.costUsd, SDK_SAID);
    assert.equal(unknown.costEstimated, true);
    assert.equal(unknown.usage?.costEstimated, true);
  }));

test("a tool loop's budget is counted at the list price, not by the SDK's table", { timeout: 120_000 }, () =>
  withModel(USAGE, async (env, calls) => {
    let ran = 0;
    const tools = [{ name: "look", description: "look", args: {}, run: () => (ran++, "seen") }];
    // Three calls are $0.174: under $0.17 after two, over after three. The SDK's table reads $0.232 after two.
    const loop = await runToolLoop({ system: "s", prompt: "p", tools, model: "claude-sonnet-5-6", env, maxTurns: 9, maxBudgetUsd: 0.17, maxOutputTokens: 1000, wallSeconds: 60 });
    assert.equal(calls(), 3);
    near(loop.costUsd, 3 * RIGHT);
    assert.equal(loop.stopped, "error_max_budget_usd");
    assert.equal(loop.text, "PASS fine");
    assert.equal(loop.usage?.outputTokens, 3 * 4225);
    assert.ok(ran >= 2);
  }, "mcp__foldrun_tools__look"));

test("a price list that goes unreadable mid-loop does not lift the budget", { timeout: 120_000 }, () =>
  withModel(USAGE, async (env, calls) => {
    let ran = 0;
    const tools = [{ name: "look", description: "look", args: {}, run: () => {
      if (++ran === 1) registerPlatform({ modelPrice: () => null });
      return "seen";
    } }];
    const loop = await runToolLoop({ system: "s", prompt: "p", tools, model: "claude-sonnet-5-6", env, maxTurns: 6, maxBudgetUsd: 0.17, maxOutputTokens: 1000, wallSeconds: 60 });
    assert.equal(calls(), 3);
    assert.equal(loop.stopped, "error_max_budget_usd");
    near(loop.costUsd, 3 * RIGHT);
  }, "mcp__foldrun_tools__look"));

test("a grade and its summary keep a judge's estimate", async () => {
  const { summariseGrades } = await import("../src/grades.ts");
  const g = { status: "pass", at: "2026-12-24T00:00:00Z", costUsd: 1 };
  assert.equal(summariseGrades([g, { ...g, costEstimated: true }] as never).costEstimated, true);
  assert.equal(summariseGrades([g] as never).costEstimated, undefined);
});

test("both engines hand over each call's tokens by model, a long Haiku prompt priced on its own card", { timeout: 120_000 }, async () => {
  const { pricedCost } = await import("../src/runner.ts");
  const long: Usage = { input_tokens: 90_000, output_tokens: 1000, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0 };
  await withModel(long, async (env) => {
    for (const engine of ["sdk", "foldrun"] as const) {
      const agentDir = path.join(env.HOME, "agents", engine);
      fs.mkdirSync(agentDir, { recursive: true });
      const out = await executeStep({ agentDir, workspaceRoot: env.HOME, libraryRoot: "/nonexistent", prompt: "p", model: "claude-haiku-5-5", systemPrompt: "s", allowed: [], mcpNames: [], mcpServers: {}, env, engine, emit: () => {} });
      const cost = pricedCost({ catalog: null, listed: (m) => LIST[`anthropic/${m}`] ?? null }, "claude-haiku-5-5", out);
      near(cost.usd, 90_000 * 0.5 * M + 1000 * 2.5 * M + 20_000 * 0.05 * M, `${engine} ${JSON.stringify(out)}`);
      assert.equal(cost.estimated, undefined);
    }
  });
});

test("a sub-agent that inherits the model but was given another at the call is priced as what answered", async () => {
  const { pricedCost } = await import("../src/runner.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cost-sub-"));
  try {
    const u = { input_tokens: 1000, output_tokens: 100 };
    const query = () => Object.assign((async function* () {
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "a", model: "claude-sonnet-5-6", usage: u, content: [{ type: "tool_use", id: "t", name: "Agent", input: { subagent_type: "helper", prompt: "x", model: "haiku" } }] } };
      yield { type: "assistant", parent_tool_use_id: "t", message: { id: "b", model: "claude-haiku-5-5", usage: u, content: [{ type: "text", text: "x" }] } };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 9, usage: u };
    })(), { async interrupt() {} });
    const helper = { name: "helper", description: "h", prompt: "h", tools: [], disallowedTools: [], model: "inherit" };
    const out = await executeStep({ agentDir: root, workspaceRoot: root, libraryRoot: root, prompt: "p", model: "sonnet", systemPrompt: "s", allowed: ["Agent"], mcpNames: [], mcpServers: {}, env: {}, subagents: [helper], emit: () => {} }, query as never);
    near(pricedCost({ catalog: null, listed: (m) => LIST[`anthropic/${m}`] ?? null }, "claude-sonnet-5-6", out).usd, 1000 * 2.1 * M + 100 * 10.5 * M);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
