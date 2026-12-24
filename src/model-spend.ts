// What a model session used, by the model that answered, and what that costs.
//
// The Agent SDK prices its sessions from a table of its own, which knows no
// model newer than itself: it priced Sonnet 5.6 at twice its list price and
// Haiku 5.5 at about 38 times. So the tokens are kept per call and per model,
// and priced from the list the wallet charge uses (list-price.ts, or a
// gateway's own catalogue). No price lives here. Pure: it runs in the step's
// sandbox too, whose driver hands the counts to the host to price.
import { costOf, type TokenPrice } from "./catalog.ts";

/** One call's counts: all input (cache included), output, cache read, cache written. */
export type CallTokens = [input: number, output: number, cacheRead: number, cacheWrite: number];

export interface ModelSpend {
  /** The model the calls say answered. */
  model: string | null;
  /** The step's own model, not a sub-agent's: priced by the id it was sent as first. */
  own?: true;
  /** What a sub-agent's or colleague's file names, for calls that name no priced model. */
  declared?: string;
  /** Each call apart: a long prompt's price goes by the one call's prompt. */
  calls: CallTokens[];
  /** Tokens only the session's closing totals show (the SDK's own helper calls, output it reported late). */
  rest?: CallTokens;
}

/** One call as it was seen. `u`: the usage in the API's names. */
export interface SeenCall { u: Record<string, number | undefined>; model?: string | null; own?: boolean; declared?: string }
/** The SDK's closing per-model totals (result.modelUsage); its input leaves the cache out. */
export type ClosingTotals = Record<string, { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number }>;

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const plus = (a: CallTokens, b: CallTokens) => a.map((v, i) => v + b[i]) as CallTokens;
const minus = (a: CallTokens, b: CallTokens) => a.map((v, i) => Math.max(0, v - b[i])) as CallTokens;
const none = (t: CallTokens) => t.every((v) => v === 0);
const ZERO: CallTokens = [0, 0, 0, 0];
/** `claude-x[1m]` and `claude-x` are one model. */
const plainId = (id: string) => id.replace(/\[1m\]$/i, "");

/** The calls by model, and what the closing totals have beyond them. */
export function modelSpend(calls: Iterable<SeenCall>, closing?: ClosingTotals | null): ModelSpend[] {
  const groups = new Map<string, ModelSpend>();
  for (const c of calls) {
    const read = n(c.u.cache_read_input_tokens), write = n(c.u.cache_creation_input_tokens);
    const t: CallTokens = [n(c.u.input_tokens) + read + write, n(c.u.output_tokens), read, write];
    if (none(t)) continue;
    const model = c.model ? plainId(c.model) : null;
    const key = JSON.stringify([!!c.own, model, c.declared ?? null]);
    const g = groups.get(key) ?? { model, ...(c.own ? { own: true as const } : {}), ...(c.declared ? { declared: c.declared } : {}), calls: [] };
    g.calls.push(t);
    groups.set(key, g);
  }
  const out = [...groups.values()];
  const totals = new Map<string, CallTokens>();
  for (const [id, m] of Object.entries(closing ?? {})) {
    const read = n(m.cacheReadInputTokens), write = n(m.cacheCreationInputTokens);
    totals.set(plainId(id), plus(totals.get(plainId(id)) ?? ZERO, [n(m.inputTokens) + read + write, n(m.outputTokens), read, write]));
  }
  const seenOf = (gs: ModelSpend[]) => gs.flatMap((g) => g.calls).reduce(plus, ZERO);
  // One model called and one closed: the same one, whatever each calls it.
  const oneModel = totals.size === 1 && new Set(out.map((g) => g.model)).size === 1;
  let unseen = minus([...totals.values()].reduce(plus, ZERO), seenOf(out));
  const give = (id: string, more: CallTokens, to?: ModelSpend, only = false) => {
    if (none(more)) return;
    unseen = minus(unseen, more);
    if (!to) out.push({ model: id, calls: [], rest: more });
    else if (only) to.calls[0] = plus(to.calls[0], more); // the one call's own late counts
    else to.rest = more;
  };
  const strangers: [string, CallTokens][] = [];
  for (const [id, total] of totals) {
    const mine = oneModel ? [...out] : out.filter((g) => g.model === id);
    if (!mine.length) strangers.push([id, total]);
    else give(id, minus(total, seenOf(mine)), mine[0], mine.length === 1 && mine[0].calls.length === 1);
  }
  // A model never seen answering, unless its totals are calls already counted under another name.
  for (const [id, total] of strangers) if (total.every((v, i) => v <= unseen[i])) give(id, total);
  return out;
}

/** What it costs at list price, or null when any model in it has no known
 *  price: part of a cost is not the cost. `sentAs`: the id the step's own
 *  model was sent as. */
export function spendCost(spend: ModelSpend[], sentAs: string | null, priceOf: (model: string) => TokenPrice | null): number | null {
  let usd = 0;
  for (const g of spend) {
    let price: TokenPrice | null = null;
    for (const id of g.own ? [sentAs, g.model] : [g.model, g.declared]) if (id) price ??= priceOf(id);
    if (!price) return null;
    const one = (t: CallTokens, card: TokenPrice) => costOf({ inputTokens: t[0], outputTokens: t[1], cacheReadTokens: t[2], cacheWriteTokens: t[3] }, card);
    for (const t of g.calls) usd += one(t, price);
    // Several calls added up: no one prompt to read a long prompt's card by.
    if (g.rest) usd += one(g.rest, { ...price, over: undefined });
  }
  return usd;
}

/** Spend read back from a sandbox's closing line: counts and names only. */
export function parseSpend(raw: unknown): ModelSpend[] | undefined {
  if (!Array.isArray(raw) || raw.length > 200) return undefined;
  const tokens = (v: unknown): v is CallTokens => Array.isArray(v) && v.length === 4 && v.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0);
  const name = (v: unknown) => (typeof v === "string" && v.length <= 200 ? v : null);
  const out: ModelSpend[] = [];
  for (const g of raw as Partial<ModelSpend>[]) {
    if (!g || !Array.isArray(g.calls) || !g.calls.every(tokens) || (g.rest !== undefined && !tokens(g.rest))) return undefined;
    out.push({ model: name(g.model), ...(g.own === true ? { own: true as const } : {}), ...(name(g.declared) ? { declared: name(g.declared)! } : {}), calls: g.calls, ...(g.rest ? { rest: g.rest } : {}) });
  }
  return out;
}

/** Collects a session's calls from the SDK's messages, for a caller with no
 *  step around it (a judge, the assistant's loop). */
export function spendReader(): { read: (message: unknown) => void; spend: () => ModelSpend[] } {
  const calls = new Map<string, SeenCall>();
  const late = new Map<string, number>();
  let streaming = "";
  let closing: ClosingTotals | null = null;
  return {
    read: (message) => {
      const m = message as { type?: string; parent_tool_use_id?: string | null; message?: { id?: string; model?: string; usage?: SeenCall["u"] }; modelUsage?: ClosingTotals; event?: { type?: string; message?: { id?: string }; usage?: { output_tokens?: number } } };
      if (m.type === "assistant" && m.message?.usage) calls.set(m.message.id ?? `call-${calls.size}`, { u: m.message.usage, model: m.message.model, own: !m.parent_tool_use_id });
      else if (m.type === "stream_event" && m.event?.type === "message_start") streaming = m.event.message?.id ?? "";
      else if (m.type === "stream_event" && m.event?.type === "message_delta" && typeof m.event.usage?.output_tokens === "number") late.set(streaming, m.event.usage.output_tokens);
      else if (m.type === "result") closing = m.modelUsage ?? null;
    },
    spend: () => modelSpend([...calls].map(([id, c]) => (late.has(id) ? { ...c, u: { ...c.u, output_tokens: late.get(id) } } : c)), closing),
  };
}
