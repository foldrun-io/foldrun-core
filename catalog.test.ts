// The catalogue: cache behaviour, and a gate that only ever fails on
// knowledge. The fixtures are the shape OpenRouter's /v1/models actually
// returns (probed live), trimmed to the fields we read.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readCatalog,
  loadCatalog,
  lintFlowModels,
  clampEffort,
  checkModel,
  effortIgnored,
  catalogCost,
  findModel,
  tokenPriceOf,
  parseModels,
  isPresetRef,
  type Catalog,
} from "./src/catalog.ts";
import { priceTurn } from "./src/step-exec.ts";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-catalog-"));
  process.env.FOLDRUN_DATA = dir;
});
afterEach(() => {
  delete process.env.FOLDRUN_DATA;
  fs.rmSync(dir, { recursive: true, force: true });
});

const BASE = "https://openrouter.example";

function seed(models: Catalog["models"], ageMs = 0): void {
  const file = path.join(dir, "catalog", "openrouter.example.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const catalog: Catalog = {
    baseUrl: BASE,
    fetchedAt: new Date(Date.now() - ageMs).toISOString(),
    models,
  };
  fs.writeFileSync(file, JSON.stringify(catalog));
}

const TOOLLESS = {
  id: "acme/prose-only",
  name: "Prose Only",
  contextLength: 8192,
  promptPrice: 0.000001,
  completionPrice: 0.000002,
  tools: false,
  reasoning: false,
  efforts: null,
};
const TOOLED = {
  id: "acme/agentic",
  name: "Agentic",
  contextLength: 128000,
  promptPrice: 0.000002,
  completionPrice: 0.00001,
  tools: true,
  reasoning: true,
  efforts: ["xhigh", "high", "medium", "low", "minimal"],
};

// ---------------------------------------------------------------- cache

test("a fresh cache is served without touching the network", async () => {
  seed([TOOLED]);
  const catalog = await loadCatalog(BASE); // BASE doesn't resolve — a fetch would fail loudly
  assert.equal(catalog?.models.length, 1);
  assert.equal(catalog?.models[0].id, "acme/agentic");
});

test("an expired cache survives a dead network — stale beats nothing", async () => {
  seed([TOOLED], 48 * 60 * 60 * 1000); // two days old, past the TTL
  const catalog = await loadCatalog(BASE); // refresh fails: host doesn't exist
  assert.equal(catalog?.models[0].id, "acme/agentic");
});

test("no cache and no network is null, not a throw", async () => {
  assert.equal(await loadCatalog(BASE), null);
  assert.equal(readCatalog(BASE), null);
});

// ---------------------------------------------------------------- gate

test("a model that cannot call tools fails a tool-using step, naming a fix", () => {
  seed([TOOLLESS, TOOLED]);
  const verdict = checkModel(readCatalog(BASE), "acme/prose-only", { tools: true });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason!, /cannot call tools/);
  assert.match(verdict.reason!, /acme\/agentic/); // same vendor preferred
});

test("the same model passes a toolless step", () => {
  seed([TOOLLESS]);
  assert.equal(checkModel(readCatalog(BASE), "acme/prose-only", { tools: false }).ok, true);
});

test("the gate never blocks on ignorance", () => {
  seed([TOOLLESS]);
  const catalog = readCatalog(BASE);
  // Unknown id: the model call is the authority of last resort.
  assert.equal(checkModel(catalog, "nobody/heard-of-it", { tools: true }).ok, true);
  // Preset: settings live in the gateway's dashboard, opaque on purpose.
  assert.equal(checkModel(catalog, "@preset/prod-agents", { tools: true }).ok, true);
  assert.equal(isPresetRef("@preset/prod-agents"), true);
  // No catalogue at all — offline development must keep working.
  assert.equal(checkModel(null, "acme/prose-only", { tools: true }).ok, true);
});

test("effort on a model with no reasoning parameter is flagged, not fatal", () => {
  seed([TOOLLESS, TOOLED]);
  const catalog = readCatalog(BASE);
  assert.equal(effortIgnored(catalog, "acme/prose-only"), true);
  assert.equal(effortIgnored(catalog, "acme/agentic"), false);
  assert.equal(effortIgnored(catalog, "unknown/model"), false); // no opinion
});

// ---------------------------------------------------------------- pricing

test("cost comes from the gateway's own prices, or not at all", () => {
  seed([TOOLED]);
  const catalog = readCatalog(BASE);
  const usage = { inputTokens: 1000, outputTokens: 500 };
  // 1000 × 0.000002 + 500 × 0.00001
  assert.equal(catalogCost(catalog, "acme/agentic", usage), 0.002 + 0.005);
  assert.equal(catalogCost(catalog, "unknown/model", usage), null);
  assert.equal(catalogCost(null, "acme/agentic", usage), null);
});

test("cache reads cost a tenth of fresh input, writes a quarter more", () => {
  seed([TOOLED]);
  const catalog = readCatalog(BASE);
  // 9500 input, of which 9000 read and 400 written:
  // 100 fresh + 400 × 1.25 + 9000 × 0.1 = 1500 input-equivalents
  const cached = { inputTokens: 9500, outputTokens: 500, cacheReadTokens: 9000, cacheWriteTokens: 400 };
  const cost = catalogCost(catalog, "acme/agentic", cached)!;
  assert.ok(Math.abs(cost - (1500 * 0.000002 + 500 * 0.00001)) < 1e-12, String(cost));
  // The same 9500 tokens priced as fresh input — what the record billed before the split.
  const folded = catalogCost(catalog, "acme/agentic", { inputTokens: 9500, outputTokens: 500 })!;
  assert.ok(cost < folded / 2, `cached ${cost} vs folded ${folded}`);
});

test("a gateway's own cache prices beat Anthropic's multipliers", () => {
  // GPT-4o-style: cached input at half the input price, as OpenRouter quotes it.
  seed([{ ...TOOLED, cacheReadPrice: 0.000001, cacheWritePrice: null }]);
  const catalog = readCatalog(BASE);
  const usage = { inputTokens: 10_000, outputTokens: 0, cacheReadTokens: 8000, cacheWriteTokens: 0 };
  // 2000 fresh × 0.000002 + 8000 × 0.000001 (not × 0.0000002)
  const cost = catalogCost(catalog, "acme/agentic", usage)!;
  assert.ok(Math.abs(cost - (0.004 + 0.008)) < 1e-12, String(cost));
  assert.deepEqual(tokenPriceOf(findModel(catalog, "acme/agentic")), { input: 0.000002, output: 0.00001, cacheRead: 0.000001 });
  // The mid-step ceiling reads the same price the same way.
  assert.ok(Math.abs(priceTurn({ input_tokens: 2000, cache_read_input_tokens: 8000 }, tokenPriceOf(findModel(catalog, "acme/agentic"))) - cost) < 1e-12);
});

test("the catalogue reads OpenRouter's cache prices", () => {
  const [m] = parseModels({ data: [{ id: "x/y", pricing: { prompt: "0.0000025", completion: "0.00001", input_cache_read: "0.00000125" } }] });
  assert.equal(m.cacheReadPrice, 0.00000125);
  assert.equal(m.cacheWritePrice, null);
  // null or "" is unquoted — the multipliers apply — but an explicit "0" is free.
  const [n] = parseModels({ data: [{ id: "x/z", pricing: { prompt: "0.000002", completion: null, input_cache_read: null, input_cache_write: "", image: "0" } }] });
  assert.equal(n.cacheReadPrice, null);
  assert.equal(n.cacheWritePrice, null);
  assert.equal(n.completionPrice, null, "an unquoted output price is unknown, not free");
  const [z] = parseModels({ data: [{ id: "x/free", pricing: { prompt: "0", completion: "0", input_cache_read: "0" } }] });
  assert.equal(z.cacheReadPrice, 0);
  assert.equal(z.promptPrice, 0);
});

// ---------------------------------------------------------------- lint

import { listAgents, parseFlow } from "./src/store.ts";
import { loadFlow } from "./src/runner.ts";

const AGENTS = [
  { name: "writer", model: "acme/prose-only", usesTools: true },
  { name: "poet", model: "acme/prose-only", usesTools: false },
];

test("the gate's veto, raised in the editor: agent model can't do tools", () => {
  seed([TOOLLESS, TOOLED]);
  const flow = parseFlow("f.md", `---\nname: f\n---\n\n1. [[writer]] — draft it\n`);
  const warnings = lintFlowModels(flow, AGENTS, readCatalog(BASE));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /writer.*acme\/prose-only.*cannot call tools/);
});

test("a toolless agent on a toolless model is fine — nothing to warn about", () => {
  seed([TOOLLESS]);
  const flow = parseFlow("f.md", `---\nname: f\n---\n\n1. [[poet]] — a haiku\n`);
  assert.deepEqual(lintFlowModels(flow, AGENTS, readCatalog(BASE)), []);
});

test("the agent's own model wins over the flow, which fills in an unset model", () => {
  seed([TOOLLESS, TOOLED]);
  const flow = parseFlow(
    "f.md",
    `---\nname: f\nmodel: acme/agentic\n---\n\n1. [[writer]] — draft it\n   model: acme/agentic\n`,
  );
  assert.equal(lintFlowModels(flow, AGENTS, readCatalog(BASE)).length, 1);
  assert.deepEqual(lintFlowModels(flow, [{ name: "writer", usesTools: true }], readCatalog(BASE)), []);
});

test("a family remapped by the provider block is checked as the wire id", () => {
  seed([TOOLLESS, TOOLED]);
  const agents = [{ name: "writer", model: "haiku", usesTools: true }];
  const flow = parseFlow("f.md", `---\nname: f\n---\n\n1. [[writer]] — go\n`);
  // haiku → the gateway's toolless model: the lint must see through the family.
  const bad = lintFlowModels(flow, agents, readCatalog(BASE), { haiku: "acme/prose-only" });
  assert.equal(bad.length, 1);
  // Remapped to a capable one instead: clean.
  const good = lintFlowModels(flow, agents, readCatalog(BASE), { haiku: "acme/agentic" });
  assert.deepEqual(good, []);
  // Unmapped, "haiku" is unknown to this catalogue: no opinion, no warning.
  assert.deepEqual(lintFlowModels(flow, agents, readCatalog(BASE)), []);
});

test("model lint follows the expanded step's flow, agent and explicit request precedence", () => {
  seed([TOOLLESS, TOOLED]);
  const flows = path.join(dir, "acme/workspaces/desk/flows");
  fs.mkdirSync(flows, { recursive: true });
  fs.writeFileSync(path.join(flows, "outer.md"), "---\nname: outer\nmodel: acme/agentic\n---\n\n1. [[flow:child]]\n");
  fs.writeFileSync(path.join(flows, "child.md"), "---\nname: child\nmodel: acme/prose-only\n---\n\n1. [[writer]]\n");
  const flow = loadFlow("acme", "desk", "outer")!;
  const catalog = readCatalog(BASE);
  const writer = { name: "writer", usesTools: true };
  const warnings = lintFlowModels(flow, [writer], catalog);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /writer.*acme\/prose-only.*cannot call tools/);
  const capable = { ...writer, model: "acme/agentic" };
  assert.deepEqual(lintFlowModels(flow, [capable], catalog), []);
  flow.steps[0].model = "acme/prose-only";
  assert.equal(lintFlowModels(flow, [capable], catalog).length, 1);
  flow.steps[0].model = "acme/agentic";
  assert.deepEqual(lintFlowModels(flow, [writer], catalog), []);
});

test("model lint checks reachable entries of a legacy list only when retryModels is absent", () => {
  seed([TOOLLESS, TOOLED]);
  const flow = parseFlow("f.md", "1. [[writer]]\n");
  const [step] = flow.steps;
  step.models = ["acme/agentic", "acme/prose-only", "acme/unlisted"];
  const catalog = readCatalog(BASE);
  const agents = [{ name: "writer", model: "acme/agentic", usesTools: true }];
  assert.deepEqual(lintFlowModels(flow, agents, catalog), []);
  step.retry = 1;
  const warnings = lintFlowModels(flow, agents, catalog);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /acme\/prose-only.*cannot call tools/);
  step.retryModels = ["acme/agentic"];
  assert.deepEqual(lintFlowModels(flow, agents, catalog), []);
});

test("no catalogue, no lint — the editor works offline", () => {
  const flow = parseFlow("f.md", `---\nname: f\n---\n\n1. [[writer]] — draft it\n`);
  assert.deepEqual(lintFlowModels(flow, AGENTS, null), []);
});

// ---------------------------------------------------------------- effort fit

test("a supported level passes through silently", () => {
  seed([TOOLED]);
  const fit = clampEffort(readCatalog(BASE), "acme/agentic", "high");
  assert.deepEqual(fit, { effort: "high", note: null });
});

test("max on a model that tops out at xhigh runs as xhigh, said aloud", () => {
  seed([TOOLED]);
  const fit = clampEffort(readCatalog(BASE), "acme/agentic", "max");
  assert.equal(fit.effort, "xhigh");
  assert.match(fit.note!, /effort: max runs as xhigh/);
});

test("a model that does not reason drops effort, said aloud", () => {
  seed([TOOLLESS]);
  const fit = clampEffort(readCatalog(BASE), "acme/prose-only", "high");
  assert.equal(fit.effort, null);
  assert.match(fit.note!, /no reasoning parameter/);
});

test("no knowledge, no opinion — unknown model and absent catalogue pass through", () => {
  seed([TOOLED]);
  assert.deepEqual(clampEffort(readCatalog(BASE), "unknown/model", "max"), { effort: "max", note: null });
  assert.deepEqual(clampEffort(null, "acme/agentic", "max"), { effort: "max", note: null });
  assert.deepEqual(clampEffort(readCatalog(BASE), "acme/agentic", null), { effort: null, note: null });
});

test("a request below the floor climbs to the lowest supported level", () => {
  seed([
    { ...TOOLED, id: "acme/deep-only", efforts: ["max", "xhigh", "high"] },
  ]);
  const fit = clampEffort(readCatalog(BASE), "acme/deep-only", "low");
  assert.equal(fit.effort, "high");
  assert.match(fit.note!, /effort: low runs as high/);
});

test("catalogue lint checks the flow model when the agent's model is blank", () => {
  seed([TOOLLESS, TOOLED]);
  const flow = parseFlow("f.md", "---\nmodel: acme/prose-only\n---\n1. [[writer]] — go\n");
  for (const model of ["", "  "]) {
    const [warning] = lintFlowModels(flow, [{ name: "writer", model, usesTools: true }], readCatalog(BASE));
    assert.match(warning.message, /acme\/prose-only.*cannot call tools/);
  }
});

test("catalogue lint continues past a non-string model from agent frontmatter", () => {
  seed([TOOLLESS, TOOLED]);
  const agentDir = path.join(dir, "acme/workspaces/desk/agents/writer");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "agent.md"), "---\nname: writer\nmodel: 42\n---\n");
  const agents = listAgents("acme", "desk").map(({ name, model }) => ({ name, model, usesTools: true }));
  assert.equal(agents[0]?.model, 42);
  const flow = parseFlow("f.md", "---\nmodel: acme/prose-only\n---\n1. [[writer]]\n2. [[editor]]\n");
  const warnings = lintFlowModels(flow, [...agents, { name: "editor", model: TOOLLESS.id, usesTools: true }], readCatalog(BASE));
  assert.deepEqual(warnings.map((w) => w.step), [0, 1]);
});
