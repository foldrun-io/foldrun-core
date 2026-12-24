// Per-step call limits: how many times a step may call a tool before the
// next call is refused.
//
//   limits:
//     web.search: 40      # one action of the web tool
//     web: 150            # every web action together
//     crm: 20             # an API, script or MCP tool, by the name it is granted as
//     a2a: 10             # messages to outside agents (a2a_send and a2a_reply)
//     a2a.status: 30      # polls of them, apart from the sends
//     calls: 300          # every tool call in the step, whatever the tool
//     repeat: 5           # the same call — one tool, the same input — at most this often
//
// Counted per step and enforced in step-exec.ts's PreToolUse hook — the one
// place every call passes, the step's own and its sub-agents', on the
// in-process path and inside a run container alike. A call past a limit is
// refused before it runs: the tool never sees it, so a paid search API is
// never asked and the cost is capped exactly. The refusal counts toward
// nothing. A retry of the step starts from zero; so does each fan-out
// instance, which is its own step.
//
// The lowest declared count wins per key across all applicable files.

import { GENERATE_FORMATS } from "./frontmatter-fields.ts";
import crypto from "node:crypto";
import { SECOND_MODEL_TOOLS } from "./tool-names.ts";
import { resolveCaps, type CapLayer } from "./caps.ts";
import { WEB_ACTIONS } from "./providers.ts";
import { DELEGATE_TOOLS } from "./subagents.ts";
import { A2A_SERVER, A2A_LIMIT_KEY, A2A_LIMIT_ACTIONS } from "./a2a-remotes.ts";

export type Limits = Record<string, number>;

/** Every step's limits unless the account, workspace, agent or step sets the
 *  key itself (13 Nov 2026, owner): a model that keeps calling — the same
 *  call, or anything at all — is stopped, not paid for until its timeout.
 *  Seen on prod: one stuck step made 2,008 calls in 3.5 minutes. */
export const DEFAULT_STEP_LIMITS: Limits = { calls: 1000, repeat: 25 };

/** Refused calls after which the step is ended as failed: a model that is
 *  told "no" this often is not going to stop by itself. */
export const REFUSALS_BEFORE_STOP = 20;

/** The key that caps every call in the step. */
export const TOTAL_KEY = "calls";

/** The key that caps one identical call: a model asking the same tool the
 *  same thing over and over is stuck, and every repeat is spend. Each call
 *  also counts under `repeat:<hash of tool and input>`; `repeat: N` caps
 *  every one of those. */
export const REPEAT_KEY = "repeat";

/** JSON with its keys sorted, so `{a,b}` and `{b,a}` are the same call. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

function repeatKey(toolName: string, input: Record<string, unknown> | undefined): string {
  return `${REPEAT_KEY}:${crypto.createHash("sha1").update(`${toolName}\0${stable(input ?? {})}`).digest("hex").slice(0, 16)}`;
}

/** SDK built-ins, counted under the foldrun group that grants them — and
 *  under their own SDK name, so `Bash: 5` works for a Claude Code file. */
const BUILTIN_GROUP: Record<string, string> = {
  Read: "read", Glob: "read", Grep: "read",
  Write: "write", Edit: "write", MultiEdit: "write", NotebookEdit: "write",
  Bash: "code", BashJob: "code",
};

/** Retired spellings an author may still write as a key. */
const KEY_ALIASES: Record<string, string> = { files: "write", bash: "code" };

/** The platform's own in-process servers and the name each is granted as. */
const PLATFORM_SERVERS: Record<string, string> = {
  foldrun_search: "search",
  foldrun_history: "history",
  foldrun_desks: "desks",
  foldrun_ask: "ask",
  foldrun_peers: "peers",
  foldrun_generate: "generate",
  foldrun_text: "text",
};

/** One spelling for comparing: `desk-email` and `desk_email` are the same
 *  tool (a script tool's SDK name has its dashes made underscores). */
export function normKey(key: string): string {
  const k = key.trim();
  return (KEY_ALIASES[k] ?? k).replace(/-/g, "_");
}

// Translate only configured restrictions, never tool names from grants or calls.
function capKey(key: string): string {
  // Old tool names map only in deny lists (tool-names.ts): here a project
  // tool may be called foldrun-review, and its cap must stay its own.
  return normKey(key);
}

const KEY_RE = /^[A-Za-z0-9_-]+(\.[a-z]+)?$/;

/**
 * A `limits:` block as written: the values that can be read, and a sentence
 * for each that cannot. Shape only — whether a key names a tool this agent
 * has is `limitKeyProblems`, which needs the grants.
 */
export function readLimits(raw: unknown, where = "limits"): { limits: Limits; problems: string[] } {
  const limits: Limits = {};
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { limits, problems };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${where}: is a block of tool: count, e.g. \`limits: {web.search: 40, calls: 300}\`.`);
    return { limits, problems };
  }
  // A YAML block written `web: {search: 40}` arrives nested; read it as the
  // dotted keys it means rather than refusing a natural spelling.
  const flat: [string, unknown][] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [sub, n] of Object.entries(v as Record<string, unknown>)) flat.push([`${k}.${sub}`, n]);
    } else flat.push([k, v]);
  }
  for (const [key, value] of flat) {
    const k = key.trim();
    if (!KEY_RE.test(k)) {
      problems.push(`${where}: "${k}" is not a key — a tool's name, web.<action>, calls, or repeat.`);
      continue;
    }
    if (k.includes(".")) {
      const [head, action] = k.split(".");
      const web = head === "web" && (WEB_ACTIONS as readonly string[]).includes(action);
      const a2a = head === A2A_LIMIT_KEY && (A2A_LIMIT_ACTIONS as readonly string[]).includes(action);
      const generate = head === "generate" && GENERATE_FORMATS.some(f => f === action);
      if (!web && !a2a && !generate) {
        problems.push(
          `${where}: "${k}" is not a key — the dotted keys are generate.<format>, web.<action>: ${WEB_ACTIONS.map((a) => `web.${a}`).join(", ")}, ` +
            `and ${A2A_LIMIT_ACTIONS.map((a) => `${A2A_LIMIT_KEY}.${a}`).join(", ")}.`,
        );
        continue;
      }
    }
    const n = typeof value === "number" ? value : typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN;
    if (!Number.isInteger(n) || n < 1) {
      problems.push(`${where}: ${k}: ${String(value)} — a whole number of calls, 1 or more. To withhold a tool, leave it out of tools:.`);
      continue;
    }
    limits[k] = n;
  }
  return { limits, problems };
}

/** Normalize aliases before comparing, including duplicate spellings in a block. */
export function callCapLayer(source: string, raw: unknown, prefix = ""): CapLayer {
  const values = new Map<string, number>();
  for (const [key, value] of Object.entries(readLimits(raw).limits)) {
    const name = prefix + capKey(key);
    values.set(name, Math.min(value, values.get(name) ?? value));
  }
  return { source, values: Object.fromEntries(values) };
}

export function cascadeLimits(levels: unknown[], defaults: Limits = {}): Limits {
  return resolveCaps(levels.map((level, i) => callCapLayer(String(i), level)), defaults).values;
}

/** SDK tool name → the foldrun name it is granted as, for the tools whose
 *  SDK name does not say (an openapi tool's operations, a script whose name
 *  was made safe). `apiOwners` is api-tools' own record of which API each
 *  tool was built for — not guessed from the name, which cannot tell `crm`'s
 *  operation `admin_list` from `crm_admin`'s `list`. Built host-side; plain
 *  JSON so it crosses into a pod. */
export function toolOwners(apiOwners: Record<string, string>, scripts: { name: string }[]): Record<string, string> {
  const out: Record<string, string> = { ...apiOwners };
  for (const s of scripts) out[`mcp__foldrun_scripts__${s.name}`] = s.name;
  return out;
}

/**
 * Every key one call counts under, `calls` included. Pure: the SDK's tool
 * name, its input, and the owners map.
 */
export function limitKeysFor(toolName: string, input: Record<string, unknown> | undefined, owners: Record<string, string> = {}): string[] {
  const keys = [TOTAL_KEY];
  const webAction = (action: unknown) => {
    keys.push("web");
    const a = typeof action === "string" ? action.trim().toLowerCase() : "";
    if (a) keys.push(`web.${a}`);
  };
  // A model provider's own search or fetch, standing in for the web tool's.
  if (toolName === "WebSearch") { webAction("search"); return keys; }
  if (toolName === "WebFetch") { webAction("fetch"); return keys; }
  if ((DELEGATE_TOOLS as readonly string[]).includes(toolName)) return keys;
  // remotes: — a message to an outside agent (a2a_send, a2a_reply) counts
  // under `a2a`; every tool also under its own `a2a.<action>`, so polling
  // (`a2a.status`) is capped apart from sending.
  const a2a = new RegExp(`^mcp__${A2A_SERVER}__a2a_([a-z]+)$`).exec(toolName);
  if (a2a) {
    if (a2a[1] === "send" || a2a[1] === "reply") keys.push(A2A_LIMIT_KEY);
    keys.push(`${A2A_LIMIT_KEY}.${a2a[1]}`);
    return keys;
  }
  const owner = owners[toolName];
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  const name = owner
    ?? (mcp
      ? mcp[1] === "foldrun_scripts" ? mcp[2]
        : mcp[1] === "foldrun_apis" ? mcp[2].replace(/^call_/, "")
        : mcp[1] === "foldrun_agents" ? mcp[2].replace(/^consult_/, "")
        : mcp[1] === "foldrun_second" ? mcp[2]
        : PLATFORM_SERVERS[mcp[1]] ?? mcp[1]
      : toolName === "generate" || toolName === "file_generate" ? "generate" : null);
  if (name !== null) {
    if (normKey(name) === "web") webAction(input?.action);
    else if (name === "generate") keys.push(name, `generate.${input?.format}`);
    else keys.push(name);
    return keys;
  }
  const group = BUILTIN_GROUP[toolName];
  if (group) keys.push(group);
  keys.push(toolName);
  return keys;
}

/** What step-exec counts one call under: limitKeysFor's keys and the
 *  call's own `repeat:` key, for `limits: repeat`. */
export function callKeysFor(toolName: string, input: Record<string, unknown> | undefined, owners: Record<string, string> = {}): string[] {
  const keys = limitKeysFor(toolName, input, owners);
  // Sandbox calls count against the same server-tool cap as gateway calls.
  if (toolName === "mcp__foldrun_second__debate") keys.push(SECOND_MODEL_TOOLS.debate.name);
  if (toolName === "mcp__foldrun_second__review") keys.push(SECOND_MODEL_TOOLS.review.name);
  return [...keys, repeatKey(toolName, input)];
}

export interface LimitRefusal {
  key: string;
  used: number;
  limit: number;
  message: string;
}

/**
 * One step's counts. `take` checks every key the call counts under and
 * either refuses — counting nothing — or counts it under all of them.
 */
/** One key's uses kept outside the counter, where a program the step runs reserves them too (script-tools.ts). */
export interface UseSlots { used: () => number; take: () => boolean; give: () => void }

export class CallCounter {
  private shared: { key: string; slots: UseSlots } | null = null;
  private readonly limits = new Map<string, { key: string; limit: number }>();
  private readonly used = new Map<string, number>();
  refused = 0;

  constructor(limits: Limits | undefined | null) {
    for (const [key, limit] of Object.entries(limits ?? {})) {
      const name = capKey(key);
      const existing = this.limits.get(name);
      if (!existing || limit < existing.limit) this.limits.set(name, { key, limit });
    }
  }

  get active(): boolean {
    return this.limits.size > 0;
  }

  take(keys: string[]): LimitRefusal | null {
    // The shared key last: checking it reserves it, and nothing after may refuse.
    const isShared = (k: string) => this.shared?.key === k;
    const norm = [...new Set(keys.map(normKey))].sort((a, b) => Number(isShared(a)) - Number(isShared(b)));
    for (const k of norm) {
      const repeat = k.startsWith(`${REPEAT_KEY}:`);
      const l = this.limits.get(repeat ? REPEAT_KEY : k);
      if (!l) continue;
      const used = this.count(k);
      if (isShared(k) ? !this.shared!.slots.take() : used >= l.limit) {
        this.refused++;
        return {
          key: l.key, used, limit: l.limit,
          message: repeat
            ? `limit reached: this exact call (same tool, same input) ${used} of ${l.limit} times this time the agent ran — repeating it will not change the answer; try something different, or say what is stuck`
            : `limit reached: ${l.key} ${used} of ${l.limit} this time the agent ran — work with what you have, or say what more you would need`,
        };
      }
    }
    for (const k of norm) if (!isShared(k)) this.used.set(k, (this.used.get(k) ?? 0) + 1);
    return null;
  }

  /** Give back a call that was counted and then refused by a later check. */
  refund(keys: string[]): void {
    for (const k of new Set(keys.map(normKey))) {
      if (this.shared?.key === k) { this.shared.slots.give(); continue; }
      const n = this.used.get(k) ?? 0;
      if (n > 0) this.used.set(k, n - 1);
    }
  }

  /** Keep a limited key's uses in slots others reserve too: a fetch that opens the browser. Before the first call. */
  share(key: string, make: (limit: number) => UseSlots | undefined): void {
    const k = normKey(key);
    const l = this.limits.get(k);
    const slots = l && make(l.limit);
    if (slots) this.shared = { key: k, slots };
  }

  count(key: string): number {
    const k = normKey(key);
    return this.shared?.key === k ? this.shared.slots.used() : this.used.get(k) ?? 0;
  }

  /** `limits: web.search 40/40, crm 3/20` — null when no limits are set. */
  summary(): string | null {
    if (!this.active) return null;
    // repeat: the most any one call was made, against its cap.
    const most = (k: string) => k === REPEAT_KEY
      ? Math.max(0, ...[...this.used.entries()].filter(([u]) => u.startsWith(`${REPEAT_KEY}:`)).map(([, n]) => n))
      : this.count(k);
    const parts = [...this.limits.entries()].map(([k, l]) => `${l.key} ${most(k)}/${l.limit}`);
    return `limits: ${parts.join(", ")}${this.refused ? ` — ${this.refused} call${this.refused === 1 ? "" : "s"} refused` : ""}`;
  }
}

/**
 * Keys an agent's `limits:` names that it cannot use. `known` is every tool
 * name in reach (built-ins, the workspace's and library's tools, this
 * agent's APIs, scripts and MCP servers); `granted` is what this agent's
 * `tools:` (and `apis:`, `mcpServers:`) gives it. A key that
 * names nothing is an error; a real tool this agent does not hold is a
 * warning — the limit is harmless, and probably a leftover.
 */
export function limitKeyProblems(
  limits: Limits,
  ctx: { known: Iterable<string>; granted: Iterable<string> },
): { level: "error" | "warn"; message: string }[] {
  const out: { level: "error" | "warn"; message: string }[] = [];
  const builtinKeys = ["read", "write", "code", ...Object.keys(BUILTIN_GROUP), "TodoWrite", "search", "history", "desks", "ask", "text", "generate", "web", A2A_LIMIT_KEY];
  const known = new Set([...builtinKeys, ...ctx.known].map(normKey));
  const granted = new Set([...ctx.granted].flatMap((g) => {
    const n = normKey(g);
    // A group grants its members' keys, and `write` holds Read too.
    if (n === "write") return [n, "read", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep"];
    if (n === "read") return [n, "Read", "Glob", "Grep"];
    if (n === "code") return [n, "Bash", "BashJob"];
    if (BUILTIN_GROUP[g]) return [n, BUILTIN_GROUP[g]];
    return [n];
  }).map(normKey));
  for (const key of Object.keys(limits)) {
    if (key === TOTAL_KEY || key === REPEAT_KEY) continue;
    const base = key.startsWith("generate.") ? "generate" : key.startsWith("web.") ? "web" : key.startsWith(`${A2A_LIMIT_KEY}.`) ? A2A_LIMIT_KEY : key;
    const n = capKey(base);
    if (!known.has(n)) {
      const valid = [TOTAL_KEY, "web", ...WEB_ACTIONS.map((a) => `web.${a}`), ...[...new Set([...ctx.granted].map(String))].filter((g) => g !== "web")];
      if ([...ctx.granted].map(String).includes(A2A_LIMIT_KEY)) valid.push(...A2A_LIMIT_ACTIONS.map((a) => `${A2A_LIMIT_KEY}.${a}`));
      out.push({ level: "error", message: `limits: ${key} — not a tool this agent could call. The keys: ${[...new Set(valid)].join(", ")}.` });
    } else if (!granted.has(n)) {
      out.push({ level: "warn", message: `limits: ${key} — this agent is not granted ${base}, so the limit never applies` });
    }
  }
  return out;
}

/**
 * A flow step's `limits:` option, written on one line:
 * `limits: {web.search: 10, calls: 50}` (the braces are optional). Read by
 * hand rather than as YAML, because `web.search` is a plain key here and one
 * line is all a step option has.
 */
export function parseStepLimits(text: string): { limits: Limits; problems: string[] } {
  const body = text.trim().replace(/^\{/, "").replace(/\}$/, "").trim();
  if (!body) return { limits: {}, problems: ["a block of tool: count on one line, e.g. {web.search: 10, calls: 50}"] };
  const raw: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const part of body.split(",")) {
    const m = /^\s*([^:\s]+)\s*:\s*(\S+)\s*$/.exec(part);
    if (!m) {
      problems.push(`"${part.trim()}" is not tool: count`);
      continue;
    }
    raw[m[1]] = m[2];
  }
  const read = readLimits(raw, "limits");
  return { limits: read.limits, problems: [...problems, ...read.problems.map((p) => p.replace(/^limits: /, ""))] };
}
