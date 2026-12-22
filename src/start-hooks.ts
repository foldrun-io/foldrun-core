// Start hooks (`on: run.before`, In/Out S3): the customer's own code asked, before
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
import { accountDir, isOneSegment, workspaceDir } from "./store.ts";
import { libraryDir } from "./library.ts";

/** rest, mcp, socket (the run socket a program opens), a2a, webhook, email,
 *  and stream: a WebSocket or SSE connection the platform holds open for a
 *  flow (`trigger: websocket`), each message a delivery. The automatic
 *  starts (FOL-796): schedule (`trigger: schedule` and `once`), watch (a
 *  watched page that changed), flow (a flow chained on a run that ended),
 *  storage (files that landed under a flow's `path:`), and eval (each case
 *  of an eval, its own run). */
export type StartDoor = "rest" | "mcp" | "socket" | "a2a" | "webhook" | "email" | "stream" | "schedule" | "watch" | "flow" | "storage" | "eval";
export const START_DOORS: readonly StartDoor[] = ["rest", "mcp", "socket", "a2a", "webhook", "email", "stream", "schedule", "watch", "flow", "storage", "eval"];

/** FOL-796: an automatic start (nobody on the line) whose run.before hooks are
 *  asked where the run is admitted: the platform's queue, after its own
 *  refusals and before the record is written, or here on a laptop. The
 *  caller is `unattributed`; `test` is the run's own. */
export interface AutoStart {
  door: Extract<StartDoor, "schedule" | "watch" | "flow" | "storage" | "eval">;
  target: { kind: "flow" | "agent"; name: string };
  /** The flow's or agent's own `hooks:` (flowStartHooks, agentHooks). */
  targetHooks?: unknown;
  /** What the run is told: the watched page, the chained run, the files, the case. */
  task?: string;
  /** A debounced burst: how many events it collapsed. */
  collapsed?: number;
}

/** A start the run.before hooks did not allow, as an error with a status:
 *  403 `start_refused` (a refusal, or a hook that failed), 503
 *  `start_hooks_busy` (not asked: too many hooks at once — try again). */
export function startRefusal(a: Pick<StartAnswer, "busy" | "refuse" | "hook" | "failure">): Error & { status: number; code: string } {
  if (a.busy) return Object.assign(new Error("too many run.before hooks are running at once — nothing was started"), { status: 503, code: "start_hooks_busy" });
  const hook = a.refuse?.hook ?? a.hook ?? "(start)";
  const reason = a.refuse?.reason ?? `it failed (${a.failure ?? "no answer"}), so the start is refused`;
  return Object.assign(new Error(`refused by the run.before hook ${hook}: ${reason} — nothing was started`), { status: 403, code: "start_refused" });
}

/** Is this error a start the run.before hooks were too busy to ask about? */
export function startHooksBusy(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "start_hooks_busy";
}

/** An automatic start asked here, with no platform to admit it (a laptop:
 *  the local runner, a local eval). Throws startRefusal when it may not go. */
export async function checkStartHere(tenant: string, workspace: string, start: AutoStart, test: boolean): Promise<void> {
  const { hooks, problems } = resolveStartHooks({ tenant, workspace, targetHooks: start.targetHooks });
  if (problems.length) throw startRefusal({ hook: "(unreadable)", failure: `hooks: ${problems.join("; ")}` });
  if (!hooks.length) return;
  const { task, taskTruncated } = startTask(start.task ?? "");
  const a = await runStartHooks(hooks, {
    door: start.door,
    account: tenant,
    project: workspace,
    target: start.target,
    caller: { kind: "unattributed" },
    task,
    taskTruncated,
    inputs: [],
    test,
    ...(start.collapsed !== undefined ? { collapsed: start.collapsed } : {}),
  });
  if (!a.allow) throw startRefusal(a);
}

/** Who is starting it, as the door authenticated them. */
export interface StartCaller {
  /** person: signed in or their own `foldrun login` key; api-key: a key made by hand;
   *  app: an OAuth app's token; service-account / a2a-key: an A2A key (owned by a
   *  service account, or by a person); flow-token: a webhook's or inbox's token
   *  (no person); unattributed: a debounced burst firing later, a message on a
   *  held stream, or an automatic start (a schedule, a watch, a chained or
   *  storage run, an eval case). */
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
  // Back to a character boundary in bytes: never a half character, and a real U+FFFD in the text is kept.
  let end = START_LIMITS.taskBytes;
  while (end > 0 && (b[end]! & 0xc0) === 0x80) end--;
  return { task: b.subarray(0, end).toString("utf8"), taskTruncated: true };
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
  // One absolute deadline for the chain: the engine's start-up, every hook and the last answer all count.
  const deadline = started + budget;
  const late = (hook: string): StartAnswer => ({ ok: false, allow: false, failure: `the run.before hooks took longer than ${budget / 1000} s together`, hook, logs, ms: Date.now() - started });
  // Held to the account's share of the engine unless told otherwise.
  const key = opts.key ?? input.account;
  for (const def of defs) {
    const left = deadline - Date.now();
    if (left <= 0) return late(def.name);
    // The wait itself is held to the deadline: an engine slow to start (or a
    // worker past its own timer) never keeps the caller past the budget; the
    // worker is ended by runInEngine's own timer moments later (Codex S3 r2).
    let timer: NodeJS.Timeout | undefined;
    const r = await Promise.race([
      runInEngine(def, payload, { key, plain: true, timeoutMs: left, deadline }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), left); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
    if (r === null) return late(def.name);
    logs.push(...r.logs);
    if (r.ok && Date.now() > deadline) return late(def.name);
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
  return resolveRunHooks({ ...args, on: "run.before" });
}

/** The runner's hooks of one event (`run.before`, `run.after`, `failure.before`)
 *  that apply here, in order: the account's AGENTS.md `hooks:`, the project's,
 *  the flow's or the agent's own (`targetHooks`), then `moreHooks` (the failing
 *  agent's own `hooks:`, for failure.before), each name once. Resolved as
 *  start hooks are. */
const UNREADABLE = Symbol.for("foldrun.unreadableHooks");

export function resolveRunHooks(args: { tenant: string; workspace: string; targetHooks?: unknown; moreHooks?: unknown; on: "run.before" | "run.after" | "failure.before" | import("./platform-hooks.ts").PlatformHookEvent }): { hooks: HookDef[]; problems: string[]; readable?: HookDef[] } {
  // An AGENTS.md that is there but cannot be read is a problem, never "no policy" (fail closed, Codex S3 r1).
  const account = agentsMdHooks(accountDir(args.tenant), "the organization's");
  const project = agentsMdHooks(workspaceDir(args.tenant, args.workspace), "the project's");
  const unreadable = [account, project].flatMap((x) => ("error" in x ? [x.error] : []));
  if (isUnreadableHooks(args.targetHooks)) unreadable.push(args.targetHooks.message);
  if (isUnreadableHooks(args.moreHooks)) unreadable.push(args.moreHooks.message);
  // An account's or project's hooks: is a name or a list of names; anything else is an error, never "none".
  for (const [where, x] of [["the organization's AGENTS.md", account], ["the project's AGENTS.md", project]] as const) {
    const h = "hooks" in x ? x.hooks : undefined;
    // A name, `[[name]]` (YAML reads it as a nested list), or a list of either — as hookNames reads them.
    const nameLike = (n: unknown): boolean => typeof n === "string" || (Array.isArray(n) && n.length > 0 && n.every((x) => typeof x === "string" || (Array.isArray(x) && x.every((y) => typeof y === "string"))));
    if (h !== undefined && h !== null && typeof h !== "string" && !(Array.isArray(h) && h.every(nameLike))) unreadable.push(`${where}: hooks: is a name or a list of names, so its ${args.on} hooks are unknown`);
  }
  // A scope whose hooks: cannot be read adds no names; the others still do.
  const listed = (x: typeof account, where: string) =>
    "hooks" in x && !unreadable.some((u) => u.startsWith(where)) ? hookNames(x.hooks) : [];
  const names = [...new Set([
    ...listed(account, "the organization's AGENTS.md"),
    ...listed(project, "the project's AGENTS.md"),
    ...(isUnreadableHooks(args.targetHooks) ? [] : hookNames(args.targetHooks)),
    ...(isUnreadableHooks(args.moreHooks) ? [] : hookNames(args.moreHooks)),
  ])];
  const r = names.length
    ? resolveHooks({ workspaceRoot: path.resolve(workspaceDir(args.tenant, args.workspace)), libraryRoot: libraryDir(args.tenant), names, teamNames: listed(account, "the organization's AGENTS.md") })
    : { hooks: [] as HookDef[], missing: [] as string[], errors: [] as string[], teamShadowed: [] as HookDef[] };
  const found = r.hooks.filter((h) => h.on === args.on);
  // A team hook a project hook shadows (refused below) is still the team's
  // to ask, once a deploy removes the project's copy.
  // In the order the names were listed, so the team's hooks are still asked first.
  const inOrder = (hs: HookDef[]) => hs.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
  const shadowed = r.teamShadowed.filter((h) => h.on === args.on);
  const problems = [...r.missing.map((n) => `no hook named ${n} in hooks/ or the library`), ...r.errors];
  // Unknown hooks: none is asked (the caller refuses on problems). `readable`
  // are the hooks of every scope that does read — for a caller that excuses
  // one broken scope (a deploy mending it) and must still ask the rest
  // (Codex r2, 13 Dec 2026).
  if (unreadable.length) return { hooks: [], problems: [...unreadable, ...problems], readable: inOrder([...found, ...shadowed]) };
  return { hooks: found, problems, ...(shadowed.length ? { readable: inOrder([...found, ...shadowed]) } : {}) };
}

/** An agent.md or AGENTS.md whose frontmatter cannot be read: its hooks are unknown, so a start is refused. */
export class UnreadableHooks extends Error {
  /** Branded, not told apart by class: Next gives each route bundle its own
   *  copy of this module, and one made in another bundle must still read as
   *  unknown hooks, never as "none" (Codex, 14 Dec 2026). */
  readonly [UNREADABLE] = true;
}
/** Hooks that could not be read, whichever copy of this module made them. */
export function isUnreadableHooks(x: unknown): x is UnreadableHooks {
  return x instanceof Error && (x as unknown as Record<symbol, unknown>)[UNREADABLE] === true;
}

/** An agent's own `hooks:` as written in its agent.md (for its direct runs);
 *  undefined when it has no agent.md, an UnreadableHooks when it has one that
 *  does not parse (resolveStartHooks refuses then). */
export function agentHooks(tenant: string, workspace: string, agent: string): unknown {
  // One path segment, as the runner holds a direct run's agent: never another project's agent.md (Codex S3 r2).
  if (!isOneSegment(agent)) return new UnreadableHooks(`${JSON.stringify(agent)} is not an agent's name`);
  const r = readHooksOf(path.join(workspaceDir(tenant, workspace), "agents", agent, "agent.md"), `agents/${agent}/agent.md`);
  return "error" in r ? new UnreadableHooks(r.error) : r.missing ? undefined : r.hooks;
}

/** A flow's own `hooks:` for the start check: an UnreadableHooks when its
 *  frontmatter did not parse (its hooks are unknown, so its starts are
 *  refused), else what it wrote. */
export function flowStartHooks(flow: { hooks?: unknown; frontUnreadable?: true; frontProblems?: string[] }): unknown {
  return flow.frontUnreadable ? new UnreadableHooks(`the flow's frontmatter cannot be read (${flow.frontProblems?.[0] ?? "it does not parse"}), so its run.before hooks are unknown`) : flow.hooks;
}

/** One file's frontmatter `hooks:`: missing only when the file is not there
 *  (ENOENT); any other failure to read or parse it is an error (Codex S3 r2:
 *  existsSync says false for a file it may not look at). */
function readHooksOf(file: string, label: string): { hooks: unknown; missing?: false } | { missing: true } | { error: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return { missing: true };
    return { error: `${label} cannot be read (${(err as Error).message}), so its run.before hooks are unknown` };
  }
  try {
    return { hooks: (configMatter(raw).data as Record<string, unknown> | undefined)?.hooks };
  } catch (err) {
    return { error: `${label} cannot be read (${(err as Error).message}), so its run.before hooks are unknown` };
  }
}

/** The `hooks:` of a directory's AGENTS.md: none when there is no file, an error when it does not parse. */
function agentsMdHooks(dir: string, whose: "the organization's" | "the project's"): { hooks: unknown } | { error: string } {
  // The same files, in the same order, as readAgentsMdKeys; only a parse error is told apart.
  // Labelled by whose it is, never by folder name: an account and a project may share a name.
  for (const name of ["AGENTS.md", "project.md"]) {
    const r = readHooksOf(path.join(/*turbopackIgnore: true*/ dir, name), `${whose} ${name}`);
    if ("error" in r) return r;
    if (!r.missing) return { hooks: r.hooks };
  }
  return { hooks: undefined };
}

// ---- The runner's own hooks: `run.after` and `failure.before`.
//
// Asked by the runner about what happened, where start hooks run (the
// engine: no filesystem, network, process or secrets), never inside an
// agent's sandbox. A run.after hook watches: what it answers never changes
// how the run ended. A failure.before hook may stop the retry or the rescue
// the flow wrote; one that fails is recorded and the retry or rescue goes on.

/** What a run.after hook reads. */
export interface RunAfterInput {
  account: string;
  project: string;
  run_id: string;
  target: { kind: "flow" | "agent"; name: string };
  /** completed | failed — a stop or a refused start is failed, with `stopped`. */
  status: string;
  stopped: boolean;
  test: boolean;
  /** The run's one-line conclusion, when it has one. */
  summary: string | null;
  startedAt: string;
  finishedAt: string;
  costUsd: number | null;
  /** Each agent that ran, in order: its name, status and attempts. */
  agents: { agent: string; status: string; attempts?: number }[];
}

/** What a failure.before hook reads. */
export interface FailureInput {
  account: string;
  project: string;
  run_id: string;
  target: { kind: "flow" | "agent"; name: string };
  /** The agent that failed, and its place in the flow (1 is the first). */
  agent: string;
  at: number;
  /** The attempt that failed, and how many the flow allows. */
  attempt: number;
  attempts: number;
  /** What comes next unless the hook refuses it. */
  next: "retry" | "rescue";
  /** With next: rescue, the agent the flow hands the failure to. */
  rescuer?: string;
  /** The agent's last error line, at most 1,000 characters. */
  error: string;
  test: boolean;
}

/** One runner hook's effect, as the trail keeps it. */
export interface RunHookResult {
  hook: string;
  /** note: it left a line; refuse: it stopped what came next; error: it failed or was busy; none: it said nothing. */
  did: "note" | "refuse" | "error" | "none";
  text?: string;
  ms: number;
}

/** A run.after answer: nothing, `{}` or `{ note: "…" }`. */
export function readWatchAnswer(raw: unknown): { note?: string } | { bad: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return { bad: "answered something other than an object — return {} or { note: \"…\" }" };
  const note = (raw as Record<string, unknown>).note;
  if (note === undefined) return {};
  if (typeof note !== "string") return { bad: "answered a note that is not text" };
  return note.trim() ? { note: note.trim().slice(0, START_LIMITS.reasonChars) } : {};
}

/** A failure.before answer: nothing, `{}` or `{ allow: true }` lets the retry or
 *  rescue go ahead; `{ refuse: "why" }` stops it; a note may ride along. */
export function readFailureAnswer(raw: unknown): { allow: true; note?: string } | { refuse: string } | { bad: string } {
  if (raw === undefined || raw === null) return { allow: true };
  if (typeof raw !== "object" || Array.isArray(raw)) return { bad: "answered something other than an object — return {} or { refuse: \"why\" }" };
  const a = raw as Record<string, unknown>;
  if (a.refuse !== undefined) {
    if (typeof a.refuse !== "string" || !a.refuse.trim()) return { bad: "answered a refuse that is not a sentence" };
    return { refuse: a.refuse.trim().slice(0, START_LIMITS.reasonChars) };
  }
  if (a.allow !== undefined && a.allow !== true) return { bad: "answered allow: false without a reason — return { refuse: \"why\" }" };
  const w = readWatchAnswer({ note: a.note });
  if ("bad" in w) return w;
  return { allow: true, ...(w.note ? { note: w.note } : {}) };
}

/**
 * Every runner hook of one event, in order, each held to its own timeout
 * (1 to 3 s). failure.before: the first refusal ends the chain. Never
 * throws: a hook that fails or is busy is a result of its own.
 */
export async function runRunHooks(
  defs: Pick<HookDef, "name" | "code" | "timeoutSec" | "on">[],
  input: RunAfterInput | FailureInput,
  opts: { key?: string } = {},
): Promise<RunHookResult[]> {
  const out: RunHookResult[] = [];
  let payload: string;
  try {
    payload = JSON.stringify(input);
  } catch (err) {
    return defs.map((d) => ({ hook: d.name, did: "error" as const, text: `it could not be handed what happened (${(err as Error).message})`, ms: 0 }));
  }
  for (const def of defs) {
    const r = await runInEngine(def, payload, { key: opts.key ?? input.account, plain: true });
    if (!r.ok) {
      out.push({ hook: def.name, did: "error", text: r.busy ? "not asked: too many hooks running at once" : `it failed (${r.failure})`, ms: r.ms });
      continue;
    }
    if (def.on === "failure.before") {
      const a = readFailureAnswer(r.answer);
      if ("bad" in a) out.push({ hook: def.name, did: "error", text: `it failed (${a.bad})`, ms: r.ms });
      else if ("refuse" in a) {
        out.push({ hook: def.name, did: "refuse", text: a.refuse, ms: r.ms });
        break;
      } else out.push({ hook: def.name, did: a.note ? "note" : "none", ...(a.note ? { text: a.note } : {}), ms: r.ms });
      continue;
    }
    const a = readWatchAnswer(r.answer);
    if ("bad" in a) out.push({ hook: def.name, did: "error", text: `it failed (${a.bad})`, ms: r.ms });
    else out.push({ hook: def.name, did: a.note ? "note" : "none", ...(a.note ? { text: a.note } : {}), ms: r.ms });
  }
  return out;
}

/** The target a run's `flow` names: a flow, or `adhoc:<agent>` for a direct run. */
export function runTarget(flow: string): { kind: "flow" | "agent"; name: string } {
  return flow.startsWith("adhoc:") ? { kind: "agent", name: flow.slice("adhoc:".length) } : { kind: "flow", name: flow };
}
