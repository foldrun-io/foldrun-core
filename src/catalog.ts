// The model catalogue: what a gateway can actually run, cached.
//
// "Any model they want" is only an offer if picking a wrong one fails in one
// line at step start — not three minutes in, as an agent that narrates tool
// calls into prose because its model cannot make them. OpenRouter's models
// endpoint declares, per model, which parameters it supports (`tools` being
// the one that decides whether an agent loop is possible at all), plus
// context length and real prices. This module fetches that once, caches it
// on disk, and answers three questions from the cache:
//
//   - can this model drive tools?          → the run-start gate
//   - what models exist, at what price?    → `model:` autocomplete
//   - what does a token actually cost?     → metering for routed models
//
// Everything degrades to "don't know": a missing cache, an offline fetch or
// an unknown id yields null, and callers treat null as "no opinion" — the
// gate never blocks on ignorance, only on knowledge. A preset reference
// (`@preset/…`) is opaque by design: its settings live in the provider's
// dashboard, so the catalogue has no opinion about it either.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dataRoot } from "./paths.ts";
import { resolveModel, claudeFamily, isLatestFamily, EFFORT_LEVELS, type Effort, type ClaudeFamily, type FlowInfo } from "./store.ts";
import type { FlowWarning } from "./flow-lint.ts";
import { trimSlashes } from "./paths.ts";
import { fetchUntrusted } from "./untrusted-fetch.ts";

export interface CatalogModel {
  id: string;
  name: string;
  contextLength: number | null;
  /** USD per input token, as the gateway quotes it (not per MTok). */
  promptPrice: number | null;
  /** USD per output token. */
  completionPrice: number | null;
  /** USD per input token read from / written to the prompt cache, when the
   *  gateway quotes them (OpenRouter's input_cache_read / input_cache_write).
   *  Models discount their cache differently — GPT-4o reads at half the
   *  input price, Claude at a tenth — so a quoted price beats any multiplier.
   *  Absent on catalogues cached before 2.1.1. */
  cacheReadPrice?: number | null;
  cacheWritePrice?: number | null;
  /** Can this model make tool calls? Null when the gateway doesn't say. */
  tools: boolean | null;
  /** Does it take a reasoning-depth parameter? (What `effort:` needs.) */
  reasoning: boolean | null;
  /** The effort levels this model accepts, when the gateway names them —
   *  OpenRouter's level names are ours (low…max, plus minimal/none below
   *  our scale), so no translation table sits between the two. */
  efforts: string[] | null;
}

export interface Catalog {
  /** The base_url this catalogue was fetched from. */
  baseUrl: string;
  modelsUrl?: string; // older catalogues were always read from <base>/v1/models
  fetchedAt: string;
  models: CatalogModel[];
}

/** A day. Model lists move weekly, not hourly, and a stale price in an
 *  autocomplete hint is a smaller failure than a fetch on every keystroke. */
const TTL_MS = 24 * 60 * 60 * 1000;

const modelsUrl = (baseUrl: string, format?: string | null) =>
  trimSlashes(baseUrl) + (format === "openai" || format === "responses" ? "/models" : "/v1/models");

// OpenAI chat and Responses share a listing. Anthropic at the same base
// has a different one. Keep the old cache names for Anthropic catalogues.
const catalogKey = (baseUrl: string, format?: string | null) =>
  (format === "openai" || format === "responses" ? "openai:" : "") + trimSlashes(baseUrl);

const cacheFile = (baseUrl: string, format?: string | null) => {
  const u = new URL(baseUrl);
  // One file per endpoint, named legibly: catalog/openrouter.ai.json. A
  // gateway at a path or a port of its own gets its own file beside the
  // host's (FOL-713 B3b-4: two gateways on one host never evict each other).
  const id = catalogKey(baseUrl, format);
  const own = id !== trimSlashes(baseUrl) || u.port || (u.pathname && u.pathname !== "/") ? `-${crypto.createHash("sha256").update(id).digest("hex").slice(0, 12)}` : "";
  return path.join(dataRoot(), "catalog", `${u.hostname.replace(/[^a-z0-9.-]/gi, "_")}${own}.json`);
};

/** The gateway's /models payload as entries. Exported for its tests. */
export function parseModels(payload: unknown): CatalogModel[] {
  const data = (payload as { data?: unknown[] })?.data;
  if (!Array.isArray(data)) return [];
  const out: CatalogModel[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (typeof m.id !== "string") continue;
    const supported = Array.isArray(m.supported_parameters)
      ? m.supported_parameters.map(String)
      : null;
    const pricing = (m.pricing ?? {}) as Record<string, unknown>;
    // Unquoted is unknown, not free: Number(null) and Number("") are 0, and
    // a gateway answering `input_cache_read: null` would have made caching
    // cost nothing. An explicit "0" stays 0.
    const price = (k: string) => {
      const v = pricing[k];
      if (v == null || (typeof v === "string" && v.trim() === "")) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    out.push({
      id: m.id,
      name: typeof m.name === "string" ? m.name : m.id,
      contextLength: Number.isFinite(Number(m.context_length)) ? Number(m.context_length) : null,
      promptPrice: price("prompt"),
      completionPrice: price("completion"),
      cacheReadPrice: price("input_cache_read"),
      cacheWritePrice: price("input_cache_write"),
      tools: supported ? supported.includes("tools") : null,
      reasoning: supported ? supported.includes("reasoning") : null,
      efforts: Array.isArray((m.reasoning as Record<string, unknown> | undefined)?.supported_efforts)
        ? ((m.reasoning as Record<string, unknown>).supported_efforts as unknown[]).map(String)
        : null,
    });
  }
  return out;
}

/** The cache as it stands, however old — null only when nothing was ever
 *  fetched. Reading never touches the network. */
export function readCatalog(baseUrl: string, format?: string | null): Catalog | null {
  if (!URL.canParse(baseUrl)) return null;
  const read = (file: string): Catalog | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Catalog;
      if (!Array.isArray(parsed.models) || typeof parsed.baseUrl !== "string" || trimSlashes(parsed.baseUrl) !== trimSlashes(baseUrl)) return null;
      return (parsed.modelsUrl ?? modelsUrl(parsed.baseUrl)) === modelsUrl(baseUrl, format) ? parsed : null;
    } catch {
      return null;
    }
  };
  // A gateway at a path or a port kept its list under the host's name before
  // it had a file of its own: still read there when that list is its own.
  const own = read(cacheFile(baseUrl, format));
  if (own) return own;
  const host = path.join(dataRoot(), "catalog", `${new URL(baseUrl).hostname.replace(/[^a-z0-9.-]/gi, "_")}.json`);
  return host !== cacheFile(baseUrl, format) ? read(host) : null;
}

/** The most a gateway's model list may be, read: OpenRouter's is about
 *  800 KB and grows, near fetchUntrusted's 1 MiB default. */
export const CATALOG_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The cache, refreshed over the network when it is older than the TTL.
 * A failed fetch keeps the stale copy — offline is a reason to be out of
 * date, not a reason to forget everything — and returns null only when
 * there is nothing at all to fall back on.
 */
export async function loadCatalog(baseUrl: string, format?: string | null): Promise<Catalog | null> {
  // The cache file is named by host: another gateway on the same host (a
  // path or a port apart) is not this one's list (Codex on FOL-713 B3b-4a).
  const cached = readCatalog(baseUrl, format);
  if (cached && Date.now() - Date.parse(cached.fetchedAt) < TTL_MS) return cached;

  try {
    const res = await fetchUntrusted(modelsUrl(baseUrl, format), {
      signal: AbortSignal.timeout(10_000),
    }, { maxBytes: CATALOG_MAX_BYTES });
    if (!res.ok) throw new Error(`${res.status}`);
    const models = parseModels(await res.json());
    if (!models.length) throw new Error("empty model list");
    const catalog: Catalog = { baseUrl, modelsUrl: modelsUrl(baseUrl, format), fetchedAt: new Date().toISOString(), models };
    fs.mkdirSync(path.dirname(cacheFile(baseUrl, format)), { recursive: true });
    // Atomic like every other store write: a crashed refresh must not leave
    // half a JSON file where the whole catalogue used to be.
    const tmp = cacheFile(baseUrl, format) + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(catalog));
    fs.renameSync(tmp, cacheFile(baseUrl, format));
    return catalog;
  } catch {
    return cached; // stale beats nothing; null when there is no nothing
  }
}

/** How long after an attempt a background refresh of the same gateway is
 *  not tried again, whether it worked or not. */
export const CATALOG_RETRY_MS = 5 * 60_000;
const lastTried = new Map<string, number>();
const refreshing = new Map<string, Promise<unknown>>();

/**
 * Refresh a gateway's catalogue behind the caller, at most once per
 * CATALOG_RETRY_MS per gateway (30 Oct 2026). For the editor's completions and
 * the flows page, which ask on every request: a stale or missing catalogue
 * used to start a fresh outbound fetch each time — a 10 s one per keystroke
 * against an unreachable gateway, nothing remembering that it had just
 * failed. The attempt is noted before it starts, so callers arriving while
 * one is in flight do not start another. True when one was started. A run's
 * own read (loadCatalog) is untouched.
 */
export function refreshCatalogSoon(baseUrl: string, load: (baseUrl: string, format?: string | null) => Promise<unknown> = loadCatalog, now = Date.now(), format?: string | null): boolean {
  if (!URL.canParse(baseUrl)) return false;
  const cached = readCatalog(baseUrl, format);
  if (cached && now - Date.parse(cached.fetchedAt) < TTL_MS) return false; // fresh: nothing to fetch
  const key = catalogKey(baseUrl, format);
  const last = lastTried.get(key);
  if (last !== undefined && now - last < CATALOG_RETRY_MS) return false;
  lastTried.delete(key);
  lastTried.set(key, now);
  if (lastTried.size > 1000) lastTried.delete(lastTried.keys().next().value as string);
  const attempt = load(baseUrl, format).catch(() => null);
  refreshing.set(key, attempt);
  void attempt.then(() => {
    if (refreshing.get(key) === attempt) refreshing.delete(key);
  });
  return true;
}

/** Serve stale names immediately. Only an editor with no usable names waits
 * for the first listing, sharing the refresh already started by another reader. */
export async function gatewayCompletions(baseUrl: string, fallback: { id: string; hint: string }[], format?: string | null) {
  const cached = catalogCompletions(readCatalog(baseUrl, format));
  refreshCatalogSoon(baseUrl, loadCatalog, Date.now(), format);
  if (cached.length) return cached;
  if (fallback.length) return fallback;
  const attempt = refreshing.get(catalogKey(baseUrl, format));
  if (!attempt) return fallback;
  // A fast first listing can fill the menu. A slow one warms the cache for
  // the next reader without holding up the rest of the project vocabulary.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([attempt, new Promise<void>((resolve) => { timer = setTimeout(resolve, 150); })]);
  } finally {
    clearTimeout(timer);
  }
  return catalogCompletions(readCatalog(baseUrl, format));
}

/** A preset reference — settings live in the gateway's dashboard, opaque to
 *  us on purpose. The catalogue offers no opinion on one. */
export const isPresetRef = (model: string) => model.startsWith("@preset/");

export function findModel(catalog: Catalog | null, id: string): CatalogModel | null {
  if (!catalog || isPresetRef(id)) return null;
  return catalog.models.find((m) => m.id === id) ?? null;
}

export interface ModelVerdict {
  ok: boolean;
  /** One line, naming the cause and the nearest fix. Only set when !ok. */
  reason?: string;
}

/**
 * The run-start gate. Only ever fails on *knowledge*: an id the catalogue
 * has, whose declared capabilities rule the step out. Unknown ids, preset
 * refs, tier names that resolved elsewhere, and an absent catalogue all
 * pass — the model call itself is the authority of last resort, and a gate
 * that blocks on ignorance would make offline development impossible.
 */
export function checkModel(
  catalog: Catalog | null,
  modelId: string,
  needs: { tools: boolean },
): ModelVerdict {
  const m = findModel(catalog, modelId);
  if (!m) return { ok: true };
  if (needs.tools && m.tools === false) {
    const alternative = nearestWithTools(catalog!, m);
    return {
      ok: false,
      reason:
        `model ${m.id} cannot call tools, and this agent declares some — the run would ` +
        `narrate tool use as text instead of doing it.` +
        (alternative ? ` Nearest model that can: ${alternative.id}.` : ""),
    };
  }
  return { ok: true };
}

/** Same family first (everything before the slash), then anything with
 *  tools — "use the provider's sibling" is advice people actually take. */
function nearestWithTools(catalog: Catalog, from: CatalogModel): CatalogModel | null {
  const vendor = from.id.split("/")[0];
  const candidates = catalog.models.filter((m) => m.tools === true);
  return candidates.find((m) => m.id.startsWith(vendor + "/")) ?? candidates[0] ?? null;
}

/** True when `effort:` will be silently ignored by this model — worth a
 *  trace line, never a failure: the step still runs, just without the depth
 *  the file asked for. */
export function effortIgnored(catalog: Catalog | null, modelId: string): boolean {
  const m = findModel(catalog, modelId);
  return m !== null && m.reasoning === false;
}

/**
 * The effort that will actually reach this model, and the sentence that
 * explains any difference. Three outcomes:
 *
 *   - the model takes this level        → unchanged, silent
 *   - it reasons, but not at this level → nearest supported level, said aloud
 *   - it does not reason at all         → null, said aloud
 *
 * "Nearest" prefers the highest supported level at or below the request —
 * someone who wrote `max` wanted the ceiling, and the ceiling here is
 * `xhigh` — falling back to the lowest above it. Unknown models and absent
 * catalogues pass the request through untouched: no knowledge, no opinion,
 * same as the gate.
 */
export function clampEffort(
  catalog: Catalog | null,
  modelId: string,
  effort: Effort | null,
): { effort: Effort | null; note: string | null } {
  if (!effort) return { effort: null, note: null };
  const m = findModel(catalog, modelId);
  if (!m) return { effort, note: null };
  if (m.reasoning === false && !m.efforts?.length) {
    return {
      effort: null,
      note: `model ${m.id} takes no reasoning parameter — effort: ${effort} will have no effect`,
    };
  }
  if (!m.efforts?.length) return { effort, note: null }; // reasons, levels unnamed
  const supported = EFFORT_LEVELS.filter((l) => m.efforts!.includes(l));
  if (!supported.length || supported.includes(effort)) return { effort, note: null };
  const want = EFFORT_LEVELS.indexOf(effort);
  const below = [...supported].reverse().find((l) => EFFORT_LEVELS.indexOf(l) < want);
  const clamped = below ?? supported[0];
  return {
    effort: clamped,
    note:
      `model ${m.id} supports effort ${supported.join(", ")} — ` +
      `effort: ${effort} runs as ${clamped}`,
  };
}

/**
 * What one step actually cost through this gateway, or null when the
 * catalogue can't say. The SDK's own costUsd is priced off Anthropic's
 * table, which is wrong for every routed model — so when the catalogue
 * knows better, its number wins.
 */
export function catalogCost(
  catalog: Catalog | null,
  modelId: string,
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number },
): number | null {
  const m = findModel(catalog, modelId);
  if (!m || m.promptPrice == null || m.completionPrice == null) return null;
  return costOf(usage, tokenPriceOf(m)!);
}

/** What a token costs on one model: input, output, and — when the gateway
 *  quotes them — reads from and writes to the prompt cache. */
export interface TokenPrice {
  input: number;
  output: number;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  /** A second rate card for a call whose prompt (all its input, cache reads
   *  and writes included) is over `overPromptTokens` tokens: the whole call,
   *  output too, is priced on it (Claude Haiku 5.5 over 100,000 tokens). */
  over?: PromptTokenPrice;
}

/** A longer prompt's prices, per token. */
export interface PromptTokenPrice {
  overPromptTokens: number;
  input: number;
  output: number;
  cacheRead?: number | null;
  cacheWrite?: number | null;
}

/** A catalogue entry's prices, or null when it has no input/output price. */
export function tokenPriceOf(m: CatalogModel | null | undefined): TokenPrice | null {
  if (!m || m.promptPrice == null || m.completionPrice == null) return null;
  return {
    input: m.promptPrice,
    output: m.completionPrice,
    ...(m.cacheReadPrice != null ? { cacheRead: m.cacheReadPrice } : {}),
    ...(m.cacheWritePrice != null ? { cacheWrite: m.cacheWritePrice } : {}),
  };
}

/**
 * The cost of a set of counts at a price. `inputTokens` is all input; the
 * cache fields are parts of it. Cached input is priced at the model's own
 * cache prices when the gateway quotes them, and only otherwise at
 * Anthropic's multipliers over the input price. Before the counts were
 * split (18 Oct 2026) every cached token was billed at the full rate.
 * A price with a longer prompt's card is read on the card this call's own
 * prompt falls on, so `usage` is one call's, never several added together.
 */
export function costOf(
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number },
  card: TokenPrice,
): number {
  const p = card.over && usage.inputTokens > card.over.overPromptTokens ? card.over : card;
  const read = usage.cacheReadTokens ?? 0;
  const written = usage.cacheWriteTokens ?? 0;
  const fresh = Math.max(0, usage.inputTokens - read - written);
  return (
    fresh * p.input +
    written * (p.cacheWrite ?? p.input * CACHE_WRITE_MULTIPLIER) +
    read * (p.cacheRead ?? p.input * CACHE_READ_MULTIPLIER) +
    usage.outputTokens * p.output
  );
}

/** Anthropic's cache multipliers over the input price: a write costs a
 *  quarter more than fresh input, a read a tenth of it. The fallback when a
 *  gateway quotes no cache price — for the mid-step ceiling (priceTurn) and
 *  the record's repricing (catalogCost) alike. */
export const CACHE_WRITE_MULTIPLIER = 1.25;
export const CACHE_READ_MULTIPLIER = 0.1;

/** Catalogue entries as completion items: price per MTok, context, and the
 *  one capability that decides agent-worthiness. Tool-capable models first —
 *  on an agent platform they are almost always what the author wants. */
export function catalogCompletions(catalog: Catalog | null): { id: string; hint: string }[] {
  if (!catalog) return [];
  const perMTok = (v: number | null) => (v == null ? "?" : `$${(v * 1_000_000).toFixed(2)}`);
  const ctx = (n: number | null) => (n == null ? "" : n >= 1000 ? ` · ${Math.round(n / 1000)}k ctx` : ` · ${n} ctx`);
  return [...catalog.models]
    .sort((a, b) => Number(b.tools === true) - Number(a.tools === true) || a.id.localeCompare(b.id))
    .map((m) => ({
      id: m.id,
      hint: `${perMTok(m.promptPrice)}/${perMTok(m.completionPrice)} MTok${ctx(m.contextLength)}${m.tools === false ? " · no tools" : ""}`,
    }));
}

// -------------------------------------------------------------- edit-time

/** What the lint needs to know about each agent: its own model, and whether
 *  it declares any tools at all. */
export interface AgentModelInfo {
  name: string;
  model?: unknown;
  usesTools: boolean;
}

/**
 * The run-start gate's veto, raised while the file is still open. Same
 * knowledge, earlier moment: a step whose resolved model the catalogue says
 * cannot call tools — run by an agent that declares some — gets a warning in
 * the editor instead of a failed step tomorrow morning. Advisory like every
 * flow lint; the run-start gate stays the enforcement.
 */
export function lintFlowModels(
  flow: FlowInfo,
  agents: AgentModelInfo[],
  catalog: Catalog | null,
  providerModels: Partial<Record<ClaudeFamily, string>> = {},
): FlowWarning[] {
  if (!catalog) return [];
  const warnings: FlowWarning[] = [];
  const byName = new Map(agents.map((a) => [a.name, a]));

  // The same remap the runner applies on the wire: a family's latest the
  // provider block renames is checked as the gateway's id.
  const wire = (value: string): string => {
    const resolved = resolveModel(value);
    const family = isLatestFamily(resolved) ? claudeFamily(resolved) : null;
    return (family && providerModels[family]) || resolved;
  };

  flow.steps.forEach((step, i) => {
    if (step.subflow || step.run !== undefined) return; // the subflow's own lint covers its steps
    const agent = byName.get(step.agent);
    if (!agent?.usesTools) return;
    const legacy = step.retryModels ? undefined : step.models;
    const retries = step.retry ?? 0;
    const agentModel = typeof agent.model === "string" ? agent.model.trim() : undefined;
    const initial = legacy?.[0] ?? (step.model || agentModel || step.flowModel || flow.model || resolveModel());
    const reach = [initial, ...(step.retryModels?.slice(0, retries) ?? legacy?.slice(1, retries + 1) ?? [])];
    for (const model of new Set(reach.map(wire))) {
      const verdict = checkModel(catalog, model, { tools: true });
      if (!verdict.ok) {
        warnings.push({
          step: i,
          line: step.line,
          message: `"${step.agent}" would run on ${model}, which cannot call tools`,
          detail: verdict.reason!,
        });
      }
    }
  });
  return warnings;
}
