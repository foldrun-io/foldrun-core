// The platform's own hooks: the customer's code asked where something
// happens outside any run's sandbox (five-parts plan, "Hooks: one rule").
//
//   approval.before / approval.after   a person decides a gate: approve or
//                                      reject of a `!` or `ask:` gate, a
//                                      budget gate, a tool.before hook's ask,
//                                      the answer to an agent's question
//   secret.before                      the egress proxy is about to fill a
//                                      secret into a request (its name, the
//                                      site, method and path — never its value)
//   network.before                     the sandbox reaches a site through the
//                                      egress proxy
//   notify.before                      an alert or a `notify:` message is
//                                      about to leave
//   deploy.before / deploy.after       a project is deployed as a whole
//
// Every one runs where run.before, run.after and failure.before run: QuickJS
// in a worker thread (door.ts runInEngine) — no filesystem, network, process
// or secrets, 1 to 3 s each, a 3 s budget for a chain someone waits on. A
// `.before` hook answers `{}` / `{ allow: true }` to let it happen,
// `{ refuse: "why" }` to stop it, and may add `{ note: "…" }` for the trail;
// notify.before may also answer `{ body: {…} }` to send other words. An
// `.after` hook watches: `{}` or `{ note }`, and nothing it says changes
// what happened.
//
// A `.before` hook that fails (throws, times out, answers the wrong shape, or
// the engine is too busy for it) refuses, as every gate does, with three
// exceptions written where they are decided: a reject of a gate (stopping is
// always safe), and a deploy that changes the failing hook's own folder (the
// way to mend a broken hook is to deploy the mend).

import { runInEngine } from "./door.ts";
import { resolveRunHooks, agentHooks, flowStartHooks, readWatchAnswer, runTarget, START_LIMITS, UnreadableHooks } from "./start-hooks.ts";
import { hookNames, isHookName, teamHookShadowed, type HookDef, type HookEvent } from "./hooks.ts";
import { configMatter } from "./matter.ts";
import { libraryDir } from "./library.ts";
import fs from "node:fs";
import path from "node:path";
import { accountDir, workspaceDir } from "./places.ts";
import { readFlow, readRunStamped, writeRunIfUnchanged, type RunEvent, type RunRecord } from "./store.ts";
import { opsLog } from "./ops-log.ts";

export type PlatformHookEvent =
  | "approval.before" | "approval.after"
  | "secret.before" | "network.before"
  | "notify.before"
  | "deploy.before" | "deploy.after";

export const PLATFORM_LIMITS = {
  /** A chain someone waits on (a decision, a deploy, a request), every hook together. */
  get budgetMs() { return START_LIMITS.budgetMs; },
  /** How often a hook the engine had no room for is asked again, and how long between. */
  busyRetries: 3,
  busyWaitMs: 100,
  /** The most of a text (a note, an answer, an error) a hook is handed. */
  textChars: 1_000,
  /** The most paths of each kind a deploy hook is handed. */
  deployPaths: 500,
  /** The largest body notify.before may answer, as JSON. */
  bodyBytes: 64 * 1024,
} as const;

/** One platform hook's effect, as the trail keeps it. */
export interface PlatformHookResult {
  hook: string;
  /** note: it left a line; refuse: it stopped it; rewrite: it changed the body; error: it failed; none: it said nothing. */
  did: "note" | "refuse" | "rewrite" | "error" | "none";
  text?: string;
  ms: number;
}

export interface PlatformVerdict {
  /** It may happen: no hook refused, and no gate that failed was held closed. */
  allow: boolean;
  /** Why not: the hook that refused (or failed, held closed) and its words. */
  refuse?: { hook: string; reason: string; failed?: boolean };
  /** notify.before: the body to send instead, when a hook rewrote it. */
  body?: Record<string, unknown>;
  results: PlatformHookResult[];
}

/** A gate's answer: nothing, `{}` or `{ allow: true }` lets it happen;
 *  `{ refuse: "why" }` stops it; a note may ride along; notify.before only:
 *  `{ body: {…} }`, what is sent instead. */
export function readGateAnswer(raw: unknown, opts: { body?: boolean } = {}): { allow: true; note?: string; body?: Record<string, unknown> } | { refuse: string } | { bad: string } {
  if (raw === undefined || raw === null) return { allow: true };
  if (typeof raw !== "object" || Array.isArray(raw)) return { bad: "answered something other than an object — return {} or { refuse: \"why\" }" };
  const a = raw as Record<string, unknown>;
  if (a.refuse !== undefined) {
    if (typeof a.refuse !== "string" || !a.refuse.trim()) return { bad: "answered a refuse that is not a sentence" };
    return { refuse: a.refuse.trim().slice(0, START_LIMITS.reasonChars) };
  }
  if (a.allow !== undefined && a.allow !== true) return { bad: "answered allow: false without a reason — return { refuse: \"why\" }" };
  let body: Record<string, unknown> | undefined;
  if (a.body !== undefined) {
    if (!opts.body) return { bad: "answered a body, which only a notify.before hook may change" };
    if (!a.body || typeof a.body !== "object" || Array.isArray(a.body)) return { bad: "answered a body that is not an object" };
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(a.body));
    } catch {
      return { bad: "answered a body that is not plain data" };
    }
    if (size > PLATFORM_LIMITS.bodyBytes) return { bad: `answered a body of ${Math.round(size / 1024)} KB — at most ${PLATFORM_LIMITS.bodyBytes / 1024} KB` };
    body = a.body as Record<string, unknown>;
  }
  const w = readWatchAnswer({ note: a.note });
  if ("bad" in w) return w;
  return { allow: true, ...(w.note ? { note: w.note } : {}), ...(body ? { body } : {}) };
}

const isAfter = (on: PlatformHookEvent): boolean => on.endsWith(".after");

/**
 * Every hook of one platform event, in order, within one budget. A `.before`
 * chain ends at the first refusal; `failClosed` says what a hook that fails
 * does (true: refuses, as a gate; false: a line, and the chain goes on). An
 * `.after` chain only watches. Never throws.
 */
export async function runPlatformHooks(
  defs: Pick<HookDef, "name" | "code" | "timeoutSec">[],
  on: PlatformHookEvent,
  input: object,
  opts: { key?: string; failClosed: boolean; budgetMs?: number; account?: string },
): Promise<PlatformVerdict> {
  const results: PlatformHookResult[] = [];
  if (!defs.length) return { allow: true, results };
  let payload: string;
  try {
    payload = JSON.stringify({ event: on, ...input });
  } catch (err) {
    const text = `it could not be handed what happened (${(err as Error).message})`;
    const all = defs.map((d) => ({ hook: d.name, did: "error" as const, text, ms: 0 }));
    return isAfter(on) || !opts.failClosed ? { allow: true, results: all } : { allow: false, refuse: { hook: defs[0]!.name, reason: text, failed: true }, results: all.slice(0, 1) };
  }
  const deadline = Date.now() + (opts.budgetMs ?? PLATFORM_LIMITS.budgetMs);
  const key = opts.key ?? opts.account;
  let body: Record<string, unknown> | undefined;
  for (const def of defs) {
    const started = Date.now();
    let r: Awaited<ReturnType<typeof runInEngine>> | null = null;
    for (let tries = 0; ; tries++) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      r = await runInEngine(def, body ? JSON.stringify({ ...JSON.parse(payload), body }) : payload, { key, plain: true, timeoutMs: left, deadline });
      if (!(r && !r.ok && r.busy) || tries >= PLATFORM_LIMITS.busyRetries) break;
      await new Promise((res) => setTimeout(res, PLATFORM_LIMITS.busyWaitMs));
    }
    const ms = Date.now() - started;
    let failure: string | null = null;
    if (r === null) failure = `the ${on} hooks took longer than ${(opts.budgetMs ?? PLATFORM_LIMITS.budgetMs) / 1000} s together`;
    else if (!r.ok) failure = r.busy ? "not asked: too many hooks running at once" : `it failed (${r.failure})`;
    if (failure === null && r?.ok) {
      if (isAfter(on)) {
        const a = readWatchAnswer(r.answer);
        if ("bad" in a) failure = `it failed (${a.bad})`;
        else results.push({ hook: def.name, did: a.note ? "note" : "none", ...(a.note ? { text: a.note } : {}), ms });
      } else {
        const a = readGateAnswer(r.answer, { body: on === "notify.before" });
        if ("bad" in a) failure = `it failed (${a.bad})`;
        else if ("refuse" in a) {
          results.push({ hook: def.name, did: "refuse", text: a.refuse, ms });
          return { allow: false, refuse: { hook: def.name, reason: a.refuse }, results, ...(body ? { body } : {}) };
        } else {
          if (a.body) {
            body = a.body;
            results.push({ hook: def.name, did: "rewrite", ...(a.note ? { text: a.note } : {}), ms });
          } else results.push({ hook: def.name, did: a.note ? "note" : "none", ...(a.note ? { text: a.note } : {}), ms });
        }
      }
    }
    if (failure !== null) {
      results.push({ hook: def.name, did: "error", text: failure, ms });
      if (!isAfter(on) && opts.failClosed) return { allow: false, refuse: { hook: def.name, reason: failure, failed: true }, results };
    }
  }
  return { allow: true, results, ...(body ? { body } : {}) };
}

/**
 * The hooks of one platform event that apply here, in order: the account's
 * AGENTS.md `hooks:`, the project's, the flow's own (or, for a direct run,
 * the agent's), then `agent`'s own `hooks:` — each name once, resolved as
 * every hook is (the project's hooks/ first, then the library). Names of
 * another event are left out; a name that resolves to nothing, or a file
 * whose hooks cannot be read, is in `problems`.
 */
export function platformHooksFor(args: { tenant: string; workspace: string; on: PlatformHookEvent; flow?: string; agent?: string }): { hooks: HookDef[]; problems: string[]; readable?: HookDef[] } {
  try {
    let target: unknown;
    let targetAgent: string | undefined;
    if (args.flow !== undefined) {
      const t = runTarget(args.flow);
      if (t.kind === "agent") {
        targetAgent = t.name;
        target = agentHooks(args.tenant, args.workspace, t.name);
      } else {
        try {
          const f = readFlow(args.tenant, args.workspace, t.name);
          target = f ? flowStartHooks(f) : undefined;
        } catch (err) {
          target = new UnreadableHooks(`flows/${t.name}.md cannot be read (${err instanceof Error ? err.message : String(err)})`);
        }
      }
    }
    const more = args.agent && args.agent !== targetAgent ? agentHooks(args.tenant, args.workspace, args.agent) : undefined;
    return resolveRunHooks({ tenant: args.tenant, workspace: args.workspace, targetHooks: target, moreHooks: more, on: args.on });
  } catch (err) {
    return { hooks: [], problems: [err instanceof Error ? err.message : String(err)] };
  }
}

/** A platform hook's result as a line on a trail, with its record for the run page. */
export function platformHookEvent(r: PlatformHookResult, on: PlatformHookEvent, what: string): RunEvent | null {
  const t = new Date().toISOString();
  const rec = (did: string) => ({ hook: r.hook, event: on, did, ...(r.text ? { reason: r.text } : {}), ms: r.ms });
  if (r.did === "note") return { t, type: "info", text: `hook ${r.hook} (${on}): ${r.text}`, hook: rec("note") };
  if (r.did === "refuse") return { t, type: "info", text: `hook ${r.hook} refused ${what}: ${r.text}`, hook: rec("deny") };
  if (r.did === "rewrite") return { t, type: "info", text: `hook ${r.hook} (${on}) changed ${what}${r.text ? `: ${r.text}` : ""}`, hook: rec("rewrite") };
  if (r.did === "error") return { t, type: "info", text: `hook ${r.hook} failed on ${on}: ${r.text}`, hook: rec("error") };
  return null;
}

/** Cut a text a hook is handed. */
export function hookText(s: string | null | undefined): string {
  return (s ?? "").slice(0, PLATFORM_LIMITS.textChars);
}

/**
 * Lines on a run that another process may own: written only over the copy
 * they were read with (writeRunIfUnchanged), a few times, then given up and
 * said in the ops log — a watcher's line is never worth overwriting what the
 * runner wrote. `at` picks the agent's entry (an index in run.steps); else
 * the last one that ran.
 */
export async function noteOnRun(tenant: string, workspace: string, runId: string, events: RunEvent[], at?: number): Promise<boolean> {
  if (!events.length) return true;
  for (let i = 0; i < 4; i++) {
    const got = await readRunStamped(tenant, workspace, runId).catch(() => null);
    if (!got) break;
    const run: RunRecord = got.run;
    const s = (typeof at === "number" ? run.steps[at] : undefined)
      ?? run.steps.findLast((x) => x.status !== "pending" && x.status !== "skipped")
      ?? run.steps[0];
    if (!s) break;
    s.events.push(...events);
    if (await writeRunIfUnchanged(tenant, workspace, run, got.stamp).catch(() => false)) return true;
  }
  for (const e of events) opsLog("info", "hooks.line_unrecorded", { tenant, workspace, runId, text: e.text.slice(0, 300) });
  return false;
}

// ---- approval.before / approval.after

/** What an approval hook reads. */
export interface ApprovalHookInput {
  account: string;
  project: string;
  run_id: string;
  target: { kind: "flow" | "agent"; name: string };
  /** approve: a `!` / `approve: true` gate; ask: a gate with a question
   *  (`ask:`); budget: a budget gate; hook: a tool.before hook asked a person
   *  about one call (`tool`), or an agent.before hook about an agent's start; question: an agent asked a person mid-way (tools: [ask]). */
  gate: { kind: "approve" | "ask" | "budget" | "hook" | "question"; agent: string | null; at: number | null; id?: string; question?: string; tool?: string };
  /** approve | reject; answer for a question. */
  decision: "approve" | "reject" | "answer";
  /** Who decided, as the door knew them: a person's address (or a key's
   *  name), their role, and the door ("by a human", "via emailed link"). */
  by: { email: string | null; role: string | null; via: string };
  /** Who started the run, when a person did. */
  startedBy: string | null;
  /** The guidance or reason given with it; a question's answer. */
  note?: string;
  answer?: string;
  /** A budget gate continued with this many USD more. */
  raise?: number;
  test: boolean;
}

/** A decision's base input from its run. */
export function approvalInput(tenant: string, workspace: string, run: RunRecord, rest: Omit<ApprovalHookInput, "account" | "project" | "run_id" | "target" | "startedBy" | "test">): ApprovalHookInput {
  return {
    account: tenant,
    project: workspace,
    run_id: run.id,
    target: runTarget(run.flow),
    startedBy: run.startedBy ?? null,
    test: run.test === true,
    ...rest,
    ...(rest.note !== undefined ? { note: hookText(rest.note) } : {}),
    ...(rest.answer !== undefined ? { answer: hookText(rest.answer) } : {}),
  };
}

/**
 * approval.before: may this decision stand? Asked after the door's own
 * checks (who may decide, what is waiting), before it is written. A refusal
 * is the decider's answer, said back to them (403). A hook that fails, or a
 * hooks: list that cannot be read, refuses an approve or an answer — never a
 * reject: stopping a run needs no hook's leave, as a clock's rejection needs
 * none.
 */
export async function askApprovalBefore(tenant: string, workspace: string, run: RunRecord, input: ApprovalHookInput): Promise<PlatformVerdict & { events: RunEvent[] }> {
  const { hooks, problems } = platformHooksFor({ tenant, workspace, on: "approval.before", flow: run.flow, ...(input.gate.agent ? { agent: input.gate.agent } : {}) });
  const failClosed = input.decision !== "reject";
  const events: RunEvent[] = [];
  const t = new Date().toISOString();
  if (problems.length) {
    for (const p of problems) events.push({ t, type: "info", text: `approval.before hooks: ${p}${failClosed ? " — the decision is refused until it is mended" : " — not asked, the rejection stands"}` });
    if (failClosed) return { allow: false, refuse: { hook: "", reason: problems[0]!, failed: true }, results: [], events };
  }
  if (!hooks.length) return { allow: true, results: [], events };
  const v = await runPlatformHooks(hooks, "approval.before", input, { key: tenant, failClosed });
  for (const r of v.results) {
    const e = platformHookEvent(r, "approval.before", `the ${input.decision === "answer" ? "answer" : input.decision}`);
    if (e) events.push(e);
  }
  return { ...v, events };
}

/** approval.after: the decision stands; its hooks watch. Never throws. */
export async function askApprovalAfter(tenant: string, workspace: string, run: RunRecord, input: ApprovalHookInput): Promise<RunEvent[]> {
  try {
    const { hooks, problems } = platformHooksFor({ tenant, workspace, on: "approval.after", flow: run.flow, ...(input.gate.agent ? { agent: input.gate.agent } : {}) });
    const t = new Date().toISOString();
    const events: RunEvent[] = problems.map((p) => ({ t, type: "info" as const, text: `approval.after hooks: ${p} — not asked` }));
    if (!hooks.length) return events;
    const v = await runPlatformHooks(hooks, "approval.after", input, { key: tenant, failClosed: false });
    for (const r of v.results) {
      const e = platformHookEvent(r, "approval.after", "the decision");
      if (e) events.push(e);
    }
    return events;
  } catch (err) {
    opsLog("error", "hooks.approval_after_failed", { tenant, workspace, runId: run.id, error: (err as Error).message });
    return [];
  }
}

// ---- notify.before

/** What a notify.before hook reads. */
export interface NotifyHookInput {
  account: string;
  project: string;
  /** run: a run's own message (completed, failed, waiting); alert: anything
   *  else sent through notify: (an alert:, a stalled flow, a question). */
  kind: "run" | "alert";
  /** The event, as notify: names it (failed, completed, awaiting-approval, alert, …). */
  status: string;
  /** Where it goes: a webhook's host (never its path or query, which may hold
   *  a token), or the email address. */
  channel: "webhook" | "email";
  to: string;
  run_id: string | null;
  flow: string | null;
  /** What is sent: a webhook's JSON body; an email's `{ subject, text }`. */
  body: Record<string, unknown>;
  test: boolean;
}

/**
 * notify.before: may this message leave, and in which words? The account's
 * and the project's AGENTS.md `hooks:`, and the flow's when it is about a
 * run of one. A refusal, a hook that fails, or hooks that cannot be read:
 * nothing is sent, and the ops log says why (and the run's trail, when it
 * is about a run). `{ body }` sends the hook's words instead.
 */
export async function askNotifyBefore(tenant: string, workspace: string, input: NotifyHookInput): Promise<{ send: boolean; body: Record<string, unknown>; events: RunEvent[] }> {
  const { hooks, problems } = platformHooksFor({ tenant, workspace, on: "notify.before", ...(input.flow ? { flow: input.flow } : {}) });
  const t = new Date().toISOString();
  const events: RunEvent[] = problems.map((p) => ({ t, type: "info" as const, text: `notify.before hooks: ${p} — the ${input.status} message was not sent` }));
  if (problems.length) {
    opsLog("warn", "notify.hook_unreadable", { tenant, workspace, problem: problems[0]!.slice(0, 300) });
    return { send: false, body: input.body, events };
  }
  if (!hooks.length) return { send: true, body: input.body, events };
  const v = await runPlatformHooks(hooks, "notify.before", input, { key: tenant, failClosed: true });
  for (const r of v.results) {
    const e = platformHookEvent(r, "notify.before", `the ${input.status} message`);
    if (e) events.push(e);
  }
  if (!v.allow) opsLog("info", "notify.hook_refused", { tenant, workspace, hook: v.refuse?.hook ?? "", failed: v.refuse?.failed === true, kind: input.status });
  return { send: v.allow, body: v.body ?? input.body, events };
}

// ---- deploy.before / deploy.after

/** What a deploy hook reads. */
export interface DeployHookInput {
  account: string;
  project: string;
  /** deploy: `foldrun deploy` (POST …/deploy); import: a project .zip;
   *  restore: back to a point in its history; create: a new project made
   *  with its files. */
  door: "deploy" | "import" | "restore" | "create";
  by: { name: string; role: string | null; person: boolean };
  /** The commit the deployer named, when there is one. */
  commit: string | null;
  /** The project did not exist before this deploy. */
  isNew: boolean;
  /** What changes, path by path (at most 500 of each; `truncated` says more). */
  files: { added: string[]; updated: string[]; removed: string[]; truncated: boolean };
}

export function deployInput(args: Omit<DeployHookInput, "files"> & { added: string[]; updated: string[]; removed: string[] }): DeployHookInput {
  const n = PLATFORM_LIMITS.deployPaths;
  const { added, updated, removed, ...rest } = args;
  return { ...rest, files: { added: added.slice(0, n), updated: updated.slice(0, n), removed: removed.slice(0, n), truncated: added.length > n || updated.length > n || removed.length > n } };
}

/** A hook folder a deploy changes: `hooks/<name>/…` in the project. */
/** Every file under `dir`, as `prefix` + its path; null when any of it cannot be read. */
function filesUnder(dir: string, prefix: string): string[] | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) { out.push(`${prefix}${e.name}`); continue; }
    const sub = filesUnder(path.join(dir, e.name), `${prefix}${e.name}/`);
    if (sub === null) return null;
    out.push(...sub);
  }
  return out;
}

/** The names the team's AGENTS.md turns on, read once for a whole decision;
 *  an error when the file is there and cannot be read. A list that is not
 *  names is resolveRunHooks's to report (it refuses there); here it adds none. */
function teamHookNamesOf(tenant: string): { names: string[] } | { error: string } {
  const dir = accountDir(tenant);
  for (const file of ["AGENTS.md", "project.md"]) {
    const p = path.join(/*turbopackIgnore: true*/ dir, file);
    let text: string;
    try {
      text = fs.readFileSync(/*turbopackIgnore: true*/ p, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      return { error: `the organization's ${file} could not be read (${(err as Error).message})` };
    }
    try {
      return { names: hookNames((configMatter(text).data ?? {}).hooks) };
    } catch {
      return { names: [] };
    }
  }
  return { names: [] };
}

/**
 * The team hooks this deploy would leave shadowed: a name the team's
 * AGENTS.md turns on, a hook of that name in the library, and a project hook
 * of that name after the deploy (what is there now, less what it removes,
 * plus what it brings). A project hook may not replace a team hook (hooks.ts
 * resolveHooks), so such a deploy is refused before it is written.
 */
export function teamHookClashes(tenant: string, workspace: string, changed: string[], removed: string[], teamNames: string[]): string[] {
  const gone = new Set(removed);
  const root = workspaceDir(tenant, workspace);
  let hookDirs: string[] | null;
  try {
    hookDirs = fs.readdirSync(path.join(root, "hooks"));
  } catch (err) {
    hookDirs = (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  // Names checked before they touch a path, as resolveHooks does.
  return teamNames.filter(isHookName).filter((name) => {
    if (!fs.existsSync(path.join(libraryDir(tenant), "hooks", name))) return false;
    // Without case for the name (on a case-insensitive disk hooks/Freeze is
    // hooks/freeze), exact for each path: a case-only rename is not a removal.
    const under = (p: string) => { const l = p.toLowerCase(); return l === `hooks/${name}` || l.startsWith(`hooks/${name}/`); };
    if (changed.some((p) => under(p) && !gone.has(p))) return true;
    if (hookDirs === null) return true;
    // What is there now stays unless this deploy removes it, path by path.
    // Anything that cannot be read counts as staying: a run would then
    // refuse the clash, so the deploy is refused instead of let through.
    for (const real of hookDirs.filter((d) => d.toLowerCase() === name)) {
      const rel = `hooks/${real}`;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(path.join(root, rel));
      } catch {
        return true;
      }
      if (!st.isDirectory()) { if (!gone.has(rel)) return true; continue; }
      const now = filesUnder(path.join(root, rel), `${rel}/`);
      if (now === null || now.some((p) => !gone.has(p))) return true;
    }
    return false;
  });
}

function touchesHook(changed: string[], name: string): boolean {
  const pre = `hooks/${name}/`;
  return changed.some((p) => p.startsWith(pre));
}

/**
 * A deploy.before hooks: list that cannot be resolved holds the deploy
 * closed (Codex, 13 Dec 2026: an unreadable AGENTS.md is no policy only to
 * an attacker) — except a deploy that mends exactly what is broken: the
 * project's AGENTS.md when it is the project's that does not read, the
 * hook's own folder (or AGENTS.md, which names it) when a hook is missing
 * or does not read. The account's AGENTS.md is never mended by a project's
 * deploy, so it always holds.
 */
function deployProblemMended(problem: string, changed: string[]): boolean {
  // The team's own hook is broken: nothing a project deploys mends it.
  if (problem.startsWith("the organization's ")) return false;
  const touchesAgentsMd = changed.includes("AGENTS.md") || changed.includes("project.md");
  if (problem.startsWith("the project's AGENTS.md") || problem.startsWith("the project's project.md")) return touchesAgentsMd;
  const missing = /^no hook named ([a-z0-9][a-z0-9-]*) in hooks\//.exec(problem);
  if (missing) return touchesHook(changed, missing[1]!) || touchesAgentsMd;
  const broken = /\bhooks\/([a-z0-9][a-z0-9-]*)\b/.exec(problem);
  if (broken && !/^the account's AGENTS\.md/.test(problem)) return touchesHook(changed, broken[1]!) || touchesAgentsMd;
  return false;
}

/**
 * deploy.before: may this deploy go live? The hooks of the project as it is
 * deployed NOW (the account's AGENTS.md and the project's), never the copy
 * being deployed, so a deploy cannot switch off the hook that judges it. A
 * refusal is said to the deployer. A hook that fails refuses — unless this
 * deploy changes that hook's own folder, the way to mend it. A hooks: list
 * that cannot be resolved refuses too, unless this deploy mends what is
 * broken (deployProblemMended). `changed`: every path the deploy changes —
 * the whole plan, never the capped list the hook reads.
 */
export async function askDeployBefore(tenant: string, workspace: string, input: DeployHookInput, changed: string[] = [...input.files.added, ...input.files.updated, ...input.files.removed], removed?: string[]): Promise<PlatformVerdict & { notes: string[]; teamHook?: boolean }> {
  // The uncapped removals: given, or else the capped list, so a removal past
  // the cap counts as staying — a clash is refused, never let through.
  const allRemoved = removed ?? input.files.removed;
  // One read of the team's list for every decision below; none is a refusal.
  const teamRead = teamHookNamesOf(tenant);
  if ("error" in teamRead) {
    return { allow: false, refuse: { hook: "", reason: teamRead.error, failed: true }, results: [], notes: [] };
  }
  const clashes = teamHookClashes(tenant, workspace, changed, allRemoved, teamRead.names);
  if (clashes.length) {
    return { allow: false, refuse: { hook: "", reason: clashes.map(teamHookShadowed).join("; ") }, results: [], notes: [] };
  }
  const found = platformHooksFor({ tenant, workspace, on: "deploy.before" });
  const { problems } = found;
  const team = new Set(teamRead.names);
  // The prospective tree passed teamHookClashes. Any existing clash it
  // reports here is therefore removed by this deploy.
  const removedClashes = new Set(teamRead.names.map(teamHookShadowed));
  // Every problem mended (below): the hooks of every scope that does read are
  // still asked — mending the project's AGENTS.md never skips the account's.
  const hooks = found.readable ?? found.hooks;
  const notes: string[] = [];
  for (const p of problems) {
    if (!removedClashes.has(p) && !deployProblemMended(p, changed)) {
      return { allow: false, refuse: { hook: "", reason: `${p} — no deploy goes live until it is mended`, failed: true }, results: [], notes: [`deploy.before hooks: ${p}`] };
    }
    notes.push(`deploy.before hooks: ${p} — this deploy mends it, so it was not held`);
  }
  if (!hooks.length) return { allow: true, results: [], notes };
  const results: PlatformHookResult[] = [];
  const deadline = Date.now() + PLATFORM_LIMITS.budgetMs;
  for (const h of hooks) {
    const left = deadline - Date.now();
    // Only the project's own hook is mended by changing hooks/<name>/: a
    // team (library) hook is never failed open by a project's deploy.
    const mendable = touchesHook(changed, h.name) && !(h.scope === "account" && team.has(h.name));
    const v = left > 0
      ? await runPlatformHooks([h], "deploy.before", input, { key: tenant, failClosed: !mendable, budgetMs: left })
      : { allow: mendable, results: [{ hook: h.name, did: "error" as const, text: `the deploy.before hooks took longer than ${PLATFORM_LIMITS.budgetMs / 1000} s together`, ms: 0 }], ...(mendable ? {} : { refuse: { hook: h.name, reason: `the deploy.before hooks took longer than ${PLATFORM_LIMITS.budgetMs / 1000} s together`, failed: true } }) };
    results.push(...v.results);
    if (mendable && v.results.some((r) => r.did === "error")) notes.push(`hook ${h.name} failed on deploy.before; this deploy changes hooks/${h.name}/, so it was not held closed`);
    // Said to the deployer as the team's hook, mended in the team's library.
    if (!v.allow) return { ...v, results, notes, ...(h.scope === "account" && team.has(h.name) ? { teamHook: true } : {}) };
  }
  return { allow: true, results, notes };
}

/** deploy.after: the deploy is live; its hooks (now the new copy's) watch. Never throws. */
export async function askDeployAfter(tenant: string, workspace: string, input: DeployHookInput): Promise<PlatformHookResult[]> {
  try {
    const { hooks } = platformHooksFor({ tenant, workspace, on: "deploy.after" });
    if (!hooks.length) return [];
    return (await runPlatformHooks(hooks, "deploy.after", input, { key: tenant, failClosed: false })).results;
  } catch (err) {
    opsLog("error", "hooks.deploy_after_failed", { tenant, workspace, error: (err as Error).message });
    return [];
  }
}

// ---- secret.before / network.before: the egress proxy's

/** What the runner puts on a lease for the proxy to ask (egress.ts
 *  EgressGrant.hooks): the hooks' code as resolved when the lease was made,
 *  and who is asking. The proxy runs them in its own engine. */
export interface LeaseHookContext { account: string; project: string; run_id: string; agent: string; target: { kind: "flow" | "agent"; name: string }; test: boolean }
export interface LeaseHooks {
  context: LeaseHookContext;
  secret?: { name: string; code: string; timeoutSec: number }[];
  network?: { name: string; code: string; timeoutSec: number }[];
  /** The hooks could not be resolved: the proxy refuses every secret fill
   *  and every site the hooks would have been asked about, with this. */
  broken?: string;
}

/** What a secret.before hook reads: the secret's NAME, never its value. */
export interface SecretHookInput extends LeaseHookContext {
  secret: string;
  host: string;
  method: string;
  /** The first such request's path, without its query (which may hold a key). */
  path: string;
}

/** What a network.before hook reads. */
export interface NetworkHookInput extends LeaseHookContext {
  host: string;
  port: number | null;
}

/** The hooks a lease carries for one agent: none when no hook applies.
 *  `on` events only; a problem resolving them makes the lease refuse. */
export function leaseHooksFor(args: { tenant: string; workspace: string; flow: string; agent: string; runId: string; test: boolean }): LeaseHooks | null {
  const secret = platformHooksFor({ tenant: args.tenant, workspace: args.workspace, on: "secret.before", flow: args.flow, agent: args.agent });
  const network = platformHooksFor({ tenant: args.tenant, workspace: args.workspace, on: "network.before", flow: args.flow, agent: args.agent });
  const problems = [...new Set([...secret.problems, ...network.problems])];
  if (!secret.hooks.length && !network.hooks.length && !problems.length) return null;
  const strip = (h: HookDef) => ({ name: h.name, code: h.code, timeoutSec: h.timeoutSec });
  return {
    context: { account: args.tenant, project: args.workspace, run_id: args.runId, agent: args.agent, target: runTarget(args.flow), test: args.test },
    ...(secret.hooks.length ? { secret: secret.hooks.map(strip) } : {}),
    ...(network.hooks.length ? { network: network.hooks.map(strip) } : {}),
    ...(problems.length ? { broken: problems[0]! } : {}),
  };
}

/** Is this one of the platform's events? */
export const isPlatformEvent = (on: HookEvent | string): on is PlatformHookEvent =>
  ["approval.before", "approval.after", "secret.before", "network.before", "notify.before", "deploy.before", "deploy.after"].includes(on);
