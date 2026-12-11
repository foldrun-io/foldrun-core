// Start hooks (`on: start`, In/Out S3): the customer's own code asked, before
// any NEW run is made at a door — REST, MCP, the run socket, A2A, a webhook,
// an email, a held stream — whether this start may happen. After the door's own checks
// (who is calling, which flow or agent), before the run exists; a replay of a
// start already accepted is answered by the door before this, so it never
// runs twice for one start. The answer is `{ allow: true }` or
// `{ refuse: "why" }`; anything else, a throw or a timeout refuses
// (fail-closed). Too many hooks running at once is `busy`: try again, not a
// refusal.
//
// It runs where delivery hooks do (door.ts): QuickJS in a worker thread, no
// filesystem, no network, no process, no secrets — a start hook decides from
// the start itself. One budget covers the whole chain (account, project,
// flow or agent), so a caller never waits past START_LIMITS.budgetMs.

import fs from "node:fs";
import path from "node:path";
import { configMatter } from "./matter.ts";
import { runInEngine } from "./door.ts";
import { hookNames, resolveHooks, type HookDef } from "./hooks.ts";
import { readAgentsMdKeys } from "./agents-md.ts";
import { accountDir, workspaceDir } from "./store.ts";
import { libraryDir } from "./library.ts";

/** rest, mcp, socket (the run socket a program opens), a2a, webhook, email,
 *  and stream: a WebSocket or SSE connection the platform holds open for a
 *  flow (`trigger: websocket`), each message a delivery. */
export type StartDoor = "rest" | "mcp" | "socket" | "a2a" | "webhook" | "email" | "stream";
export const START_DOORS: readonly StartDoor[] = ["rest", "mcp", "socket", "a2a", "webhook", "email", "stream"];

/** Who is starting it, as the door authenticated them. */
export interface StartCaller {
  /** person: signed in or their own `foldrun login` key; api-key: a key made by hand;
   *  app: an OAuth app's token; service-account / a2a-key: an A2A key (owned by a
   *  service account, or by a person); flow-token: a webhook's or inbox's token
   *  (no person); unattributed: a debounced burst firing later, or a message on a held stream. */
  kind: "person" | "api-key" | "app" | "service-account" | "a2a-key" | "flow-token" | "unattributed";
  /** The key's or person's id, when there is one. */
  id?: string;
  email?: string;
  label?: string;
  /** For a service account's key: the account's id. */
  serviceAccount?: string;
}

/** What a start hook is handed as its first argument. */
export interface StartInput {
  door: StartDoor;
  account: string;
  project: string;
  target: { kind: "flow" | "agent"; name: string };
  caller: StartCaller;
  /** The task as the run will see it: the first START_LIMITS.taskBytes bytes. */
  task: string;
  /** True when `task` was cut: a hook that needs all of it may refuse. */
  taskTruncated: boolean;
  /** Storage paths the run is handed (REST `inputs`). */
  inputs: string[];
  test: boolean;
  /** Its end customer (FOL-168), when the caller named one. */
  customer?: string;
  /** A rerun: the run it repeats, and the step group it starts at. */
  rerunOf?: string;
  from?: number;
  /** A debounced burst: how many deliveries it collapsed. */
  collapsed?: number;
}

export interface StartAnswer {
  ok: boolean;
  /** Every hook allowed it. */
  allow: boolean;
  /** The refusal: the hook that refused and why (said to the caller). */
  refuse?: { hook: string; reason: string };
  /** Not run: too many hooks running at once — try again (503). */
  busy?: boolean;
  /** Why a hook failed (a failure refuses). */
  failure?: string;
  hook?: string;
  logs: string[];
  ms: number;
}

export const START_LIMITS = {
  /** The whole chain, every hook together: the caller is waiting. */
  budgetMs: 3000,
  timeoutDefaultSec: 1,
  timeoutMaxSec: 3,
  taskBytes: 16 * 1024,
  reasonChars: 300,
} as const;

/** A task cut to START_LIMITS.taskBytes bytes, never through a character. */
export function startTask(text: string): { task: string; taskTruncated: boolean } {
  const b = Buffer.from(text ?? "", "utf8");
  if (b.length <= START_LIMITS.taskBytes) return { task: text ?? "", taskTruncated: false };
  let cut = b.subarray(0, START_LIMITS.taskBytes).toString("utf8");
  if (cut.endsWith("�")) cut = cut.slice(0, -1);
  return { task: cut, taskTruncated: true };
}

/** A start hook's answer: exactly `{ allow: true }` or `{ refuse: "why" }`. */
export function readStartAnswer(raw: unknown): { allow: true } | { refuse: string } | { bad: string } {
  const how = "return { allow: true } or { refuse: \"why\" }";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { bad: `answered nothing usable — ${how}` };
  const a = raw as Record<string, unknown>;
  if (a.refuse !== undefined) {
    if (typeof a.refuse !== "string" || !a.refuse.trim()) return { bad: `answered a refuse that is not a sentence — ${how}` };
    return { refuse: a.refuse.trim().slice(0, START_LIMITS.reasonChars) };
  }
  if (a.allow === true) return { allow: true };
  return { bad: `answered ${a.allow === false ? "allow: false without a reason" : "neither allow nor refuse"} — ${how}` };
}

/** Every start hook, in order, within one budget: the first refusal, failure
 *  or busy ends it; the start is allowed only if every hook allowed it. */
export async function runStartHooks(
  defs: Pick<HookDef, "name" | "code" | "timeoutSec">[],
  input: StartInput,
  opts: { key?: string; budgetMs?: number } = {},
): Promise<StartAnswer> {
  const started = Date.now();
  const budget = opts.budgetMs ?? START_LIMITS.budgetMs;
  const logs: string[] = [];
  const payload = JSON.stringify(input);
  for (const def of defs) {
    const left = budget - (Date.now() - started);
    if (left <= 0) return { ok: false, allow: false, failure: `the start hooks took longer than ${budget / 1000} s together`, hook: def.name, logs, ms: Date.now() - started };
    const r = await runInEngine(def, payload, { key: opts.key, plain: true, timeoutMs: left });
    logs.push(...r.logs);
    if (!r.ok) return { ok: false, allow: false, failure: r.failure, hook: def.name, ...(r.busy ? { busy: true } : {}), logs, ms: Date.now() - started };
    const a = readStartAnswer(r.answer);
    if ("bad" in a) return { ok: false, allow: false, failure: a.bad, hook: def.name, logs, ms: Date.now() - started };
    if ("refuse" in a) return { ok: true, allow: false, refuse: { hook: def.name, reason: a.refuse }, hook: def.name, logs, ms: Date.now() - started };
  }
  return { ok: true, allow: true, logs, ms: Date.now() - started };
}

/** The start hooks that apply to one start, in order: the account's AGENTS.md
 *  `hooks:`, the project's, then the flow's or the agent's own, each name once,
 *  resolved as step hooks are (the project's hooks/ first, then the library).
 *  Names there of another event (a step hook, a delivery hook) are not start
 *  hooks and are left out. A name that resolves to nothing or does not parse
 *  is in `problems`: the start is refused rather than let through unchecked,
 *  as a step is. The runtime, `foldrun check`, the hook test and the
 *  dashboard read the same list. */
export function resolveStartHooks(args: { tenant: string; workspace: string; targetHooks?: unknown }): { hooks: HookDef[]; problems: string[] } {
  const names = [...new Set([
    ...hookNames(readAgentsMdKeys(accountDir(args.tenant)).hooks),
    ...hookNames(readAgentsMdKeys(workspaceDir(args.tenant, args.workspace)).hooks),
    ...hookNames(args.targetHooks),
  ])];
  if (!names.length) return { hooks: [], problems: [] };
  const r = resolveHooks({ workspaceRoot: path.resolve(workspaceDir(args.tenant, args.workspace)), libraryRoot: libraryDir(args.tenant), names });
  return {
    hooks: r.hooks.filter((h) => h.on === "start"),
    problems: [...r.missing.map((n) => `no hook named ${n} in hooks/ or the library`), ...r.errors],
  };
}

/** An agent's own `hooks:` as written in its agent.md (for its direct runs), or undefined. */
export function agentHooks(tenant: string, workspace: string, agent: string): unknown {
  try {
    const file = path.join(workspaceDir(tenant, workspace), "agents", agent, "agent.md");
    return (configMatter(fs.readFileSync(file, "utf8")).data as Record<string, unknown> | undefined)?.hooks;
  } catch {
    return undefined;
  }
}
