import { test } from "node:test";
import assert from "node:assert/strict";
import { modelSpend, parseSpend, spendCost } from "../src/model-spend.ts";
import { parseDriverLine } from "../src/run-container.ts";
import { pricedCost } from "../src/runner.ts";
import { sumAttempts, type StepAttempt } from "../src/store.ts";
import type { TokenPrice } from "../src/catalog.ts";

const HAIKU: TokenPrice = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, over: { overPromptTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } };
const SONNET: TokenPrice = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const price = (m: string) => (({ "claude-haiku-5-5": HAIKU, "claude-sonnet-5-6": SONNET }) as Record<string, TokenPrice>)[m] ?? null;
const call = (model: string, input: number, output: number, read = 0, write = 0, own = true) => ({ model, own, u: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write } });
const total = (inputTokens: number, outputTokens: number, read = 0, write = 0) => ({ inputTokens, outputTokens, cacheReadInputTokens: read, cacheCreationInputTokens: write });

test("a long prompt's card goes by the one call's prompt, never by the calls added up", () => {
  const spend = modelSpend([call("claude-haiku-5-5", 60_000, 10), call("claude-haiku-5-5", 60_000, 10), call("claude-haiku-5-5", 1, 10, 100_000)], { "claude-haiku-5-5": total(120_001, 30, 100_000) });
  assert.equal(spendCost(spend, "haiku", price), 120_000 * 0.1 + 20 * 0.5 + (1 * 0.5 + 100_000 * 0.05 + 10 * 2.5));
});

test("what only the closing totals show is added at its own model's price", () => {
  // Output reported late, and a helper call on another model.
  const spend = modelSpend([call("claude-sonnet-5-6", 5, 1, 100, 10), call("claude-sonnet-5-6", 5, 1)], { "claude-sonnet-5-6": total(10, 500, 100, 10), "claude-haiku-5-5": total(7, 3) });
  assert.ok(Math.abs(spendCost(spend, "claude-sonnet-5-6", price)! - (10 * 2 + 500 * 10 + 100 * 0.1 + 10 * 2.5 + 7 * 0.1 + 3 * 0.5)) < 1e-9);
});

test("the same calls closed under another name are not counted twice", () => {
  const one = modelSpend([call("claude-sonnet-5-6", 100, 10)], { "sonnet[1m]": total(100, 10) });
  assert.equal(spendCost(one, "sonnet", price), 300);
  const two = modelSpend([call("claude-sonnet-5-6", 100, 10), call("claude-haiku-5-5", 40, 4, 0, 0, false)], { sonnet: total(100, 10), "claude-haiku-5-5": total(40, 4) });
  assert.equal(spendCost(two, "sonnet", price), 300 + 6);
});

test("one model with no price: no figure, rather than part of one", () => {
  assert.equal(spendCost(modelSpend([call("claude-sonnet-5-6", 1, 1), call("claude-new-9", 1, 1, 0, 0, false)]), "sonnet", price), null);
});

test("a gateway's own catalogue wins over the list; a price of zero is a price", () => {
  const catalog = { baseUrl: "", fetchedAt: "", models: [{ id: "claude-sonnet-5-6", name: "s", contextLength: null, promptPrice: 0, completionPrice: 0, tools: null, reasoning: null, efforts: null }] };
  const out = { costUsd: 3, spend: modelSpend([call("claude-sonnet-5-6", 1, 1)]) };
  assert.deepEqual(pricedCost({ catalog, listed: price }, "claude-sonnet-5-6", out), { usd: 0 });
  assert.deepEqual(pricedCost({ catalog: null, listed: price }, "claude-sonnet-5-6", out), { usd: 12 });
});

test("the sandbox's closing line carries the counts, and nonsense in them is dropped", () => {
  const spend = [{ model: "claude-sonnet-5-6", own: true as const, calls: [[10, 1, 0, 0]] }];
  const line = (s: unknown) => parseDriverLine(JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 1, usage: null, spend: s })) as { spend?: unknown };
  assert.deepEqual(line(spend).spend, spend);
  for (const bad of [[{ model: "m", calls: [[-1, 0, 0, 0]] }], [{ model: "m", calls: [[1, 0]] }], "x", [null]]) assert.equal(line(bad).spend, undefined);
  assert.equal(parseSpend(undefined), undefined);
});

test("a step's total is an estimate when any attempt's is", () => {
  const t = (o: Partial<StepAttempt>) => ({ n: 1, status: "failed", costUsd: 1, tokens: null, computeSecs: null, startedAt: "", ...o }) as StepAttempt;
  assert.deepEqual([sumAttempts([t({}), t({ costEstimated: true })]).costUsd, sumAttempts([t({}), t({ costEstimated: true })]).costEstimated], [2, true]);
  assert.equal("costEstimated" in sumAttempts([t({})]), false);
});
