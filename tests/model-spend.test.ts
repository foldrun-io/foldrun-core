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
  assert.equal(spendCost(spend, "haiku", price)?.usd, 120_000 * 0.1 + 20 * 0.5 + (1 * 0.5 + 100_000 * 0.05 + 10 * 2.5));
});

test("what only the closing totals show is added at its own model's price", () => {
  // Output reported late, and a helper call on another model.
  const spend = modelSpend([call("claude-sonnet-5-6", 5, 1, 100, 10), call("claude-sonnet-5-6", 5, 1)], { "claude-sonnet-5-6": total(10, 500, 100, 10), "claude-haiku-5-5": total(7, 3) });
  assert.ok(Math.abs(spendCost(spend, "claude-sonnet-5-6", price)!.usd - (10 * 2 + 500 * 10 + 100 * 0.1 + 10 * 2.5 + 7 * 0.1 + 3 * 0.5)) < 1e-9);
});

test("the same calls closed under another name are not counted twice", () => {
  const one = modelSpend([call("claude-sonnet-5-6", 100, 10)], { "sonnet[1m]": total(100, 10) });
  assert.deepEqual(spendCost(one, "sonnet", price), { usd: 300 });
  const two = modelSpend([call("claude-sonnet-5-6", 100, 10), call("claude-haiku-5-5", 40, 4, 0, 0, false)], { sonnet: total(100, 10), "claude-haiku-5-5": total(40, 4) });
  assert.deepEqual(spendCost(two, "sonnet", price), { usd: 300 + 6 });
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

test("an unseen helper call is not put on a seen one: each is under the line, so neither is dear", () => {
  const spend = modelSpend([call("claude-haiku-5-5", 60_000, 0)], { "claude-haiku-5-5": total(120_000, 0) });
  const cost = spendCost(spend, "haiku", price)!;
  assert.equal(cost.usd, 120_000 * 0.1);
  assert.equal(cost.estimated, undefined);
});

test("unseen tokens over the line may be one long call or several short: said to be an estimate", () => {
  const spend = modelSpend([call("claude-haiku-5-5", 10, 0)], { "claude-haiku-5-5": total(150_010, 0) });
  assert.equal(spendCost(spend, "haiku", price)?.estimated, true);
  // One price whatever the prompt: nothing to guess.
  const sonnet = modelSpend([call("claude-sonnet-5-6", 10, 0)], { "claude-sonnet-5-6": total(150_010, 0) });
  assert.deepEqual(spendCost(sonnet, "sonnet", price), { usd: 150_010 * 2 });
});

test("a long call's output, reported late, is on the long call's card", () => {
  const spend = modelSpend([call("claude-haiku-5-5", 150_000, 1)], { "claude-haiku-5-5": total(150_000, 100) });
  assert.deepEqual(spendCost(spend, "haiku", price), { usd: 150_000 * 0.5 + 100 * 2.5 });
});

test("the model that answered is priced, not the one asked for; totals under the asked name are not counted again", () => {
  const spend = modelSpend([call("claude-sonnet-5-6", 100, 10), call("claude-haiku-5-5", 100, 10)], { "claude-sonnet-5-6": total(200, 20) });
  const cost = spendCost(spend, "claude-sonnet-5-6", price)!;
  assert.ok(Math.abs(cost.usd - (300 + 15)) < 1e-9, String(cost.usd));
  assert.equal(cost.estimated, undefined);
});

test("an unlisted model answering for a listed one: the asked model's price, said to be an estimate", () => {
  assert.deepEqual(spendCost(modelSpend([call("other-model", 1, 1)]), "claude-sonnet-5-6", price), { usd: 12, estimated: true });
  assert.deepEqual(spendCost(modelSpend([call("us.anthropic.claude-sonnet-5-6-v1:0", 1, 1)]), "claude-sonnet-5-6", price), { usd: 12 });
});

test("token totals alone cannot say which card a long sum was on", () => {
  const out = { costUsd: 1, usage: { inputTokens: 120_000, outputTokens: 0 } };
  assert.equal(pricedCost({ catalog: null, listed: price }, "claude-haiku-5-5", out).estimated, true);
});

test("a customer's gateway prices the name it was sent, whatever name it answers under", () => {
  const model = (id: string, usd: number) => ({ id, name: id, contextLength: null, promptPrice: usd, completionPrice: usd, tools: null, reasoning: null, efforts: null });
  const catalog = { baseUrl: "", fetchedAt: "", models: [model("my-sonnet", 0.5)] };
  const out = { costUsd: 9, spend: modelSpend([call("claude-sonnet-5-6", 1, 1)]) };
  assert.deepEqual(pricedCost({ catalog, listed: price }, "my-sonnet", out), { usd: 1 });
  // A sub-agent's call is still priced as what answered it.
  const sub = { costUsd: 9, spend: modelSpend([call("claude-sonnet-5-6", 1, 1, 0, 0, false)]) };
  assert.deepEqual(pricedCost({ catalog, listed: price }, "my-sonnet", sub), { usd: 12 });
});

test("on foldrun's own models the one that answered is priced when it is not the one sent", () => {
  const out = { costUsd: 9, spend: modelSpend([call("claude-haiku-5-5", 1, 1)]) };
  assert.deepEqual(pricedCost({ catalog: null, listed: price }, "claude-sonnet-5-6", out), { usd: 0.6 });
});

test("a helper model with no price is guessed from its name beside the known parts, and the whole said to be an estimate", () => {
  const own = call("claude-sonnet-5-6", 1000, 100);
  const cost = (helper: string) => pricedCost({ catalog: null, listed: (m) => (m === "claude-sonnet-5-6" ? { input: 2e-6, output: 10e-6 } : null) }, "claude-sonnet-5-6", { costUsd: 0.5, spend: modelSpend([own, call(helper, 1000, 100, 0, 0, false)]) });
  // The list's 0.003, and haiku by name: 1000 at $1 and 100 at $5 per million.
  const known = cost("claude-haiku-9");
  assert.ok(Math.abs(known.usd! - (0.003 + 0.0015)) < 1e-12, String(known.usd));
  assert.equal(known.estimated, true);
  // Nothing to guess by: the SDK's figure, which has every part in it.
  assert.deepEqual(cost("mystery"), { usd: 0.5, estimated: true });
});
