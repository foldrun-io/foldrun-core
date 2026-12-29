// FOL-436. The foldrun engine handles discovery itself, using an ordinary
// client tool across Messages, Chat, Responses and Converse.
import { setImmediate } from "node:timers/promises";
import { grantedServer } from "./mcp-specs.ts";

type Json = Record<string, unknown>;
export interface Definition { name: string; description?: string; input_schema?: Json }

// Saving 20 or fewer definitions rarely pays for an extra model turn.
// Count only the definitions search would actually remove.
export const SEARCH_THRESHOLD = 20;
export const SEARCH_NAME = "tool_search";
export const SEARCH_DESCRIPTION = "Find and load tools before calling them, including MCP servers, APIs and platform tools. Search by server, tool name, purpose or argument. Matches are available next turn for the rest of this step.";
export const SEARCH_SCHEMA = {
  type: "object", required: ["query"], additionalProperties: false,
  properties: {
    query: { type: "string", description: "Keywords or an exact tool name" },
    limit: { type: "integer", minimum: 1, maximum: 20, description: "Number of matches (default 5)" },
  },
};

// The always-loaded in-process servers from runner.ts and run-container.ts.
// Customers can also use the foldrun_ prefix. APIs, second opinions and
// text extraction are searchable like customer servers.
const alwaysLoaded = [
  "foldrun_scripts", "foldrun_agents", "foldrun_search", "foldrun_history", "foldrun_desks",
  "foldrun_ask", "foldrun_peers", "foldrun_symbols", "foldrun_delegate", "foldrun_a2a", "foldrun_install",
];
// Companion tools inherit their parent's grant only in the foldrun engine.
export function engineToolsWithCompanions(names: string[], denied: string[] = []): string[] {
  const tools = new Set(names.filter(name => !denied.includes(name)));
  if (tools.has("Edit") && !denied.includes("MultiEdit")) tools.add("MultiEdit");
  if (tools.has("Bash") && !denied.includes("BashJob")) tools.add("BashJob");
  return [...tools];
}

export const deferredCore = new Set(["MultiEdit", "BashJob", "Symbols", "symbols", "mcp__foldrun_symbols__symbols"]);
const searchable = new Set([
  "debate", "review", "model_debate", "code_review", "extract", "extract_text", "file_extract", "generate", "file_generate",
  "browse", "web_browse", "docs", "docs_read", "code_run", "code_execution",
]);

export function deferred(name: string, servers: string[] = []): boolean {
  if (deferredCore.has(name)) return true;
  if (!name.startsWith("mcp__")) return searchable.has(name);
  // A host may also supply platform tools directly, without an MCP connection.
  const owner = grantedServer(name, servers) ?? grantedServer(name, alwaysLoaded);
  return !owner || !alwaysLoaded.includes(owner.server);
}

function words(text: string): string[] {
  return text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

// Only schema vocabulary, never example values or defaults.
function argumentsOf(schema: unknown, out: string[], depth = 0): void {
  if (!schema || typeof schema !== "object" || depth > 24) return;
  const s = schema as Json;
  if (typeof s.description === "string") out.push(s.description);
  for (const key of ["properties", "$defs", "definitions"]) {
    if (s[key] && typeof s[key] === "object") for (const [name, child] of Object.entries(s[key] as Json)) {
      out.push(name);
      argumentsOf(child, out, depth + 1);
    }
  }
  for (const key of ["items", "additionalProperties", "oneOf", "anyOf", "allOf", "prefixItems"]) {
    const value = s[key];
    if (Array.isArray(value)) for (const child of value) argumentsOf(child, out, depth + 1);
    else argumentsOf(value, out, depth + 1);
  }
}

export class ToolSearch {
  readonly loaded = new Set<string>();
  readonly hidden: Map<string, Definition>;
  private postings = new Map<string, Map<string, number>>();
  private lengths = new Map<string, number>();
  private mean = 0;
  private indexed?: Promise<void>;
  private pending: { matches?: string[] }[] = [];

  constructor(tools: Definition[], servers: string[] = [], threshold = 0) {
    const candidates = tools.filter(t => deferred(t.name, servers));
    const optional = candidates.filter(t => !deferredCore.has(t.name)).length;
    this.hidden = new Map(candidates.filter(t => optional > threshold || deferredCore.has(t.name)).map(t => [t.name, t]));
  }

  // Built once, only on the first search. Yield between chunks even on a
  // server with thousands of tools. Later queries visit matching terms only.
  private async index() {
    let total = 0;
    for (const t of this.hidden.values()) {
      const args: string[] = [];
      argumentsOf(t.input_schema, args);
      const name = words(t.name.replace(/^mcp__/, ""));
      const terms = [...name, ...words(t.description ?? ""), ...words(args.join(" "))];
      this.lengths.set(t.name, terms.length);
      total += terms.length;
      // A name match weighs more than a passing mention in the description.
      for (const term of [...name, ...name, ...terms]) {
        let hits = this.postings.get(term);
        if (!hits) {
          hits = new Map();
          this.postings.set(term, hits);
        }
        hits.set(t.name, (hits.get(t.name) ?? 0) + 1);
      }
      if (this.lengths.size % 64 === 0) await setImmediate();
    }
    this.mean = total / this.hidden.size || 1;
  }

  async run(input: Json) {
    const query = typeof input.query === "string" ? input.query.trim().slice(0, 512) : "";
    const terms = new Set(words(query));
    const exact = this.hidden.has(query);
    if (!terms.size && !exact) return { text: "Give search keywords or a tool name.", isError: true };
    // Reserve the call's place before indexing yields to another search.
    const call: { matches?: string[] } = {};
    this.pending.push(call);
    try {
      const loaded = exact ? [query] : await this.rank(query, terms, input.limit);
      call.matches = loaded;
      return { text: JSON.stringify({ loaded }) };
    } finally {
      call.matches ??= [];
    }
  }

  // Publish after the batch in call order, even if a later call finished first.
  commit() {
    let count = 0;
    for (const call of this.pending) {
      if (!call.matches) break;
      for (const name of call.matches) this.loaded.add(name);
      count++;
    }
    this.pending.splice(0, count);
  }

  private async rank(query: string, terms: Set<string>, requested: unknown) {
    const limit = typeof requested === "number" && Number.isFinite(requested) ? Math.max(1, Math.min(20, Math.floor(requested))) : 5;
    await (this.indexed ??= this.index());
    const scores = new Map<string, number>();
    // BM25, k1 = 1.2, b = 0.75. Full names include the MCP server.
    for (const term of terms) {
      const hits = this.postings.get(term);
      if (!hits) continue;
      const idf = Math.log(1 + (this.hidden.size - hits.size + 0.5) / (hits.size + 0.5));
      for (const [name, tf] of hits) {
        const norm = 0.25 + 0.75 * this.lengths.get(name)! / this.mean;
        scores.set(name, (scores.get(name) ?? 0) + idf * tf * 2.2 / (tf + 1.2 * norm));
      }
    }
    const exact = query.toLowerCase();
    for (const [name, score] of scores) {
      const full = name.toLowerCase();
      if (full === exact || full.endsWith(`__${exact}`)) scores.set(name, score + 1000);
    }
    return [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!).slice(0, limit);
  }

  // History holds actual successful results, not guesses in tool_use blocks.
  // The compact boundary keeps the same ordered names outside model content.
  restore(history: { role: string; content: Json[] }[], checkpoint: unknown) {
    const add = (names: unknown) => {
      if (Array.isArray(names)) for (const name of names) if (this.hidden.has(name)) this.loaded.add(name);
    };
    add(checkpoint);
    for (let i = 1; i + 1 < history.length; i += 2) {
      const ids = new Set(history[i].content.filter((b) => b.type === "tool_use" && b.name === SEARCH_NAME).map((b) => b.id));
      for (const b of history[i + 1].content) {
        if (b.type !== "tool_result" || b.is_error || !ids.has(b.tool_use_id) || typeof b.content !== "string") continue;
        try { add(JSON.parse(b.content).loaded); } catch { /* no search result */ }
      }
    }
  }
}
