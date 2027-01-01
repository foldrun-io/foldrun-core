// Hooks: a person's own code at the points every model's step passes through.
//
// A hook is a folder — `hooks/<name>/hook.md` (what it listens for) beside
// `run.mjs` (what it does) — in a workspace, or in the account library for
// every workspace. An agent turns one on with `hooks: [name]`; a workspace's
// or the account's AGENTS.md turns one on for every agent under it.
//
// Where they run, and why there: at foldrun's own dispatch, the step's
// PreToolUse / PostToolUse callbacks in step-exec.ts. Every model goes
// through that one loop — another provider's model is the same loop with the
// translator changing the wire format underneath — so one hook decides the
// same way on every model. Nothing here is tied to one provider's features
// (thinking blocks, effort, server tools).
//
// The contract, kept to what the established agent tools agree on (Claude
// Code, the Agent SDK, Cursor, Copilot, Gemini CLI): the event goes in as
// one JSON object on stdin, an answer comes back as one JSON object on
// stdout. Exit 0 with an answer; exit 2 denies with stderr as the reason
// (the common convention); anything else is a failure.
//
// Gates fail closed. A tool.before or agent.before hook that throws, times out or
// answers with the wrong shape refuses the call — a guard that crashes must
// not become an open door. A watcher (tool.after, agent.after) that fails is
// recorded and the step goes on: what it watches has already happened.
//
// A hook has no more reach than the agent: it runs as a child of the step,
// inside the step's own sandbox, in the agent's directory, with an
// environment stripped to the basics — no model key, and no secret but the
// ones its hook.md names in `secrets:` from the step's own.

import { documentMetadata } from "./document-header.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { nearestField } from "./nearest-field.ts";
import { stripLink } from "./refs.ts";
import matter from "./matter.ts";

import { parsePortableHooks, treeDigest, PORTABLE_HOOKS_FILE, type PortableHandler } from "./portable-hooks.ts";
import { HOOK_EVENTS, HOOK_CAN, HOOK_ASK_EVENTS, PLATFORM_HOOK_EVENTS, isEngineHook, type HookEvent } from "./hook-events.ts";
export * from "./hook-events.ts";

/** Event names that are gone, and what replaced them (13 Dec 2026: a flow
 *  calls agents, it has no steps). A hook.md still on an old name loads as the
 *  new event (15 Dec 2026: two prod hooks were on old names) and says so in the
 *  run's trail (`renamedFrom`); write the new name. */
export const RENAMED_EVENTS: Readonly<Record<string, HookEvent>> = {
  "step.start": "agent.before",
  "step.end": "agent.after",
  "tool.call": "tool.before",
  "tool.result": "tool.after",
  delivery: "webhook.before",
  start: "run.before",
};

/** Events that decide something before it happens: a failure refuses.
 *  `failure.before` is not one: a broken hook there is recorded and the
 *  retry or rescue goes ahead as the flow wrote it. */
const GATES: ReadonlySet<HookEvent> = new Set(["tool.before", "agent.before", "webhook.before", "run.before", "model.before", "subagent.before", "memory.before", "approval.before", "secret.before", "network.before", "notify.before", "deploy.before"]);

export const HOOK_TIMEOUT_DEFAULT = { gate: 30, watch: 60 } as const;
export const HOOK_TIMEOUT_MAX = 120;
/** A delivery hook's — the same numbers as door.ts DOOR_LIMITS. */
export const DOOR_TIMEOUT = { default: 1, max: 3 } as const;
export const HOOK_CODE_MAX = 100 * 1024;
/** What a hook may be granted in its hook.md `can:` (FOL-167). `ask`: a
 *  tool.before hook may answer `decision: "ask"` — the call waits for a person
 *  to approve it, live. An agent.before hook may too (FOL-794): the agent does
 *  not start, its sandbox is released, and the run parks at an approval gate
 *  until a named person decides (step-exec.ts startAsk, runner.ts). */
export type HookCan = (typeof HOOK_CAN)[number];
/** The longest reason an asking hook may give: it is shown to the person. */
export const ASK_REASON_MAX = 500;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A hook's name: its folder's name, never a path. */
export function isHookName(name: unknown): name is string {
  return typeof name === "string" && NAME.test(name);
}

export interface HookDef {
  name: string;
  owner?: string;
  metadata?: Record<string, unknown>;
  /** The folder holding hook.md and run.mjs. */
  dir: string;
  scope: "workspace" | "account";
  on: HookEvent;
  /** `tool:` — which tools a tool.before / tool.after hook sees. Unset is all. */
  tool?: string;
  timeoutSec: number;
  description?: string;
  /** `secrets:` — the names, among the step's own secrets, this hook is
   *  handed in its environment (a agent.before check of a webhook's signature
   *  needs the provider's key). Unset: none, as before. */
  secrets?: string[];
  /** `can:` — what this hook is granted beyond allow and deny (FOL-167).
   *  `ask` lets a tool.before hook hand the call to a person to approve, and
   *  an agent.before hook hold the agent's start for one. The
   *  grant belongs to the hook folder that resolved (a workspace hook that
   *  shadows a library one carries only its own hook.md's grant). */
  can?: HookCan[];
  /** The old event name hook.md still says, when it loaded as `on` through
   *  RENAMED_EVENTS; the run says to rename it. */
  renamedFrom?: string;
  /** `on: plugin`: the handlers of its hooks.json (portable-hooks.ts), and the
   *  ones that are skipped and why. `code` is then the folder's digest. */
  handlers?: PortableHandler[];
  skipped?: string[];
  /** run.mjs as it was when the step started. The hook runs from this copy,
   *  so an agent that edits the file mid-step changes nothing that runs. */
  code: string;
}

/** May this hook answer `ask`? */
export const hookMayAsk = (hook: Pick<HookDef, "on" | "can">): boolean => HOOK_ASK_EVENTS.includes(hook.on) && !!hook.can?.includes("ask");

/** What a hook is, as one value: its code and everything its hook.md sets. A
 *  person's yes to an agent.before ask is kept with it (FOL-794), so a hook
 *  that changed since asks again. */
export function hookDigest(hook: HookDef): string {
  return crypto.createHash("sha256").update(JSON.stringify([hook.scope, hook.name, hook.on, hook.tool ?? null, hook.timeoutSec, hook.secrets ?? [], hook.can ?? [], hook.code])).digest("hex").slice(0, 32);
}

/** One agent.before hook that asked, and why (FOL-794). */
export interface StartAsk {
  hook: string;
  reason: string;
}

/** The most hooks one start may be asked about by. */
export const START_ASKS_MAX = 20;

/** Asks as they cross from a sandbox: checked, never trusted; null for a
 *  shape that is not one. Whether the hook may ask is the host's to say. */
export function startAsksOf(x: unknown): StartAsk[] | null {
  if (!Array.isArray(x) || x.length === 0 || x.length > START_ASKS_MAX) return null;
  const out: StartAsk[] = [];
  for (const a of x as Record<string, unknown>[]) {
    if (!a || typeof a !== "object" || !isHookName(a.hook) || typeof a.reason !== "string" || !a.reason.trim()) return null;
    out.push({ hook: a.hook, reason: a.reason.trim().slice(0, ASK_REASON_MAX) });
  }
  return out;
}

/** Read hook.md, or say in one sentence why it is not a hook. */
export function readHookDef(dir: string, scope: HookDef["scope"]): HookDef | { error: string } {
  const name = path.basename(dir);
  if (!NAME.test(name)) return { error: `hooks/${name}: a hook's folder name is lowercase letters, digits and dashes` };
  const md = path.join(dir, "hook.md");
  if (!fs.existsSync(md)) return { error: `hooks/${name}: no hook.md` };
  let data: Record<string, unknown>;
  try {
    data = (matter(fs.readFileSync(md, "utf8")).data ?? {}) as Record<string, unknown>;
  } catch (err) {
    return { error: `hooks/${name}/hook.md: frontmatter does not parse (${(err as Error).message.split("\n")[0]})` };
  }
  let on = data.on;
  let renamedFrom: string | undefined;
  if (typeof on === "string" && !(HOOK_EVENTS as readonly string[]).includes(on) && Object.hasOwn(RENAMED_EVENTS, on)) {
    renamedFrom = on;
    on = RENAMED_EVENTS[on];
  }
  if (typeof on !== "string" || !(HOOK_EVENTS as readonly string[]).includes(on)) {
    const meant = typeof on === "string" ? nearestField(on, HOOK_EVENTS) : null;
    return { error: `hooks/${name}/hook.md: on: must be one of ${HOOK_EVENTS.join(", ")}${on === "run.end" ? " (a run that ended is on: run.after)" : meant ? ` — did you mean ${meant}?` : ""}` };
  }
  const event = on as HookEvent;
  if (event === "plugin") return readPluginHook(dir, scope, name, data);
  if (!fs.existsSync(path.join(dir, "run.mjs"))) return { error: `hooks/${name}: no run.mjs beside hook.md` };
  if (data.tool !== undefined && (typeof data.tool !== "string" || !data.tool.trim())) {
    return { error: `hooks/${name}/hook.md: tool: is a tool name or pattern, like Bash, Write|Edit or mcp__*` };
  }
  if (data.tool !== undefined && event !== "tool.before" && event !== "tool.after") {
    return { error: `hooks/${name}/hook.md: tool: only means something on tool.before and tool.after` };
  }
  // It runs through `node --eval`, one argument, which Linux caps at 128 KB.
  let code: string;
  try {
    code = fs.readFileSync(path.join(dir, "run.mjs"), "utf8");
  } catch (err) {
    // A named problem, never a throw: the start check and the step both refuse with it (Codex S3 r3).
    return { error: `hooks/${name}/run.mjs cannot be read (${(err as Error).message})` };
  }
  if (Buffer.byteLength(code) > HOOK_CODE_MAX) {
    return { error: `hooks/${name}/run.mjs is ${Math.round(Buffer.byteLength(code) / 1024)} KB — a hook is one small self-contained module, at most ${HOOK_CODE_MAX / 1024} KB` };
  }
  const secrets = data.secrets;
  if (secrets !== undefined && (!Array.isArray(secrets) || secrets.some((x) => typeof x !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(x)))) {
    return { error: `hooks/${name}/hook.md: secrets: is a list of secret names, like [TWILIO_AUTH_TOKEN]` };
  }
  const can = data.can === undefined ? [] : Array.isArray(data.can) ? data.can : typeof data.can === "string" ? data.can.split(",").map((x) => x.trim()).filter(Boolean) : null;
  if (can === null || can.some((x) => typeof x !== "string" || !(HOOK_CAN as readonly string[]).includes(x))) {
    const bad = can?.find((x) => typeof x === "string" && !(HOOK_CAN as readonly string[]).includes(x));
    const meant = typeof bad === "string" && nearestField(bad, HOOK_CAN);
    return { error: `hooks/${name}/hook.md: can: is a list of what the hook may do beyond allow and deny — ${HOOK_CAN.join(", ")}${meant ? ` — did you mean ${meant}?` : ""}` };
  }
  if (can.includes("ask") && !HOOK_ASK_EVENTS.includes(event)) {
    return { error: `hooks/${name}/hook.md: can: [ask] is only for a tool.before hook (it asks a person to approve one call) or an agent.before hook (it holds the agent's start for one)` };
  }
  // A start hook decides from the start alone: it is handed no secret (S3).
  if (event === "run.before" && secrets !== undefined) {
    return { error: `hooks/${name}/hook.md: a run.before hook takes no secrets: — it decides from the start itself (who, which door, which flow or agent, the task)` };
  }
  // The runner's hooks run in the same engine as start hooks: no secret reaches it.
  if ((event === "run.after" || event === "failure.before" || PLATFORM_HOOK_EVENTS.has(event)) && secrets !== undefined) {
    return { error: `hooks/${name}/hook.md: a ${event} hook takes no secrets: — it runs on foldrun's servers, outside any sandbox, and reads only what happened` };
  }
  // A delivery or start hook answers a caller that is waiting on the line, and
  // the runner's own hooks run in the same engine: a second by default, three
  // at most (door.ts DOOR_LIMITS).
  const door = isEngineHook(event);
  const deflt = door ? DOOR_TIMEOUT.default : GATES.has(event) ? HOOK_TIMEOUT_DEFAULT.gate : HOOK_TIMEOUT_DEFAULT.watch;
  const max = door ? DOOR_TIMEOUT.max : HOOK_TIMEOUT_MAX;
  const timeout = data.timeout === undefined ? deflt : Number(data.timeout);
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > max) {
    return { error: `hooks/${name}/hook.md: timeout: is seconds, 1 to ${max}${door ? ` for a ${event} hook` : ""}` };
  }
  return {
    name,
    dir,
    scope,
    on: event,
    ...(renamedFrom ? { renamedFrom } : {}),
    ...(typeof data.tool === "string" ? { tool: data.tool.trim() } : {}),
    timeoutSec: timeout,
    ...(typeof data.description === "string" ? { description: data.description } : {}),
    ...(typeof data.owner === "string" ? { owner: data.owner } : {}),
    ...documentMetadata(data.metadata),
    ...(Array.isArray(secrets) && secrets.length ? { secrets: secrets as string[] } : {}),
    ...(can.length ? { can: [...new Set(can as HookCan[])] } : {}),
    code,
  };
}

/** A hook folder in the open format: its events and programs are hooks.json's. */
function readPluginHook(dir: string, scope: HookDef["scope"], name: string, data: Record<string, unknown>): HookDef | { error: string } {
  const at = `hooks/${name}/hook.md`;
  const no = ["tool", "can", "secrets"].find((k) => data[k] !== undefined);
  if (no) return { error: `${at}: ${no}: means nothing with on: plugin — ${PORTABLE_HOOKS_FILE} says what runs, and it is handed no secret` };
  const timeoutSec = data.timeout === undefined ? HOOK_TIMEOUT_DEFAULT.gate : Number(data.timeout);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > HOOK_TIMEOUT_MAX) return { error: `${at}: timeout: is seconds, 1 to ${HOOK_TIMEOUT_MAX}` };
  let text: string, code: string;
  try {
    text = fs.readFileSync(path.join(dir, PORTABLE_HOOKS_FILE), "utf8");
    code = treeDigest(dir);
  } catch (err) {
    return { error: `hooks/${name}: on: plugin needs its ${PORTABLE_HOOKS_FILE} and plain files beside it (${(err as Error).message})` };
  }
  const read = parsePortableHooks(text, (rel) => {
    try {
      return fs.lstatSync(path.join(dir, rel)).isFile();
    } catch {
      return false; // not there, or a folder of its path is a file
    }
  });
  if ("error" in read) return { error: `hooks/${name}/${PORTABLE_HOOKS_FILE}: ${read.error}` };
  return {
    name, dir, scope, on: "plugin", timeoutSec,
    ...(typeof data.description === "string" ? { description: data.description } : {}),
    ...(typeof data.owner === "string" ? { owner: data.owner } : {}),
    ...documentMetadata(data.metadata),
    handlers: read.handlers,
    ...(read.problems.length ? { skipped: read.problems } : {}),
    code,
  };
}

/** Every hook folder in a hooks/ directory. */
export function listHookDirs(hooksDir: string): string[] {
  if (!fs.existsSync(hooksDir)) return [];
  return fs.readdirSync(hooksDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => path.join(hooksDir, d.name))
    .sort();
}

/** The names a frontmatter `hooks:` holds — a list, or one name. */
export function hookNames(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  return list.map((x) => String(x).trim()).filter(Boolean).map((name) => stripLink(name).name || name);
}

/** The warning a run carries for a hook still on an old event name. */
export const renamedNote = (h: Pick<HookDef, "name" | "on" | "renamedFrom">): string =>
  `warning: hooks/${h.name}/hook.md says on: ${h.renamedFrom}, an event name that was renamed; it runs as ${h.on} for now — write on: ${h.on}, the old name will stop working`;

/** A project hook named like one the team turns on. */
export const teamHookShadowed = (name: string): string =>
  `hooks/${name}: the organization's AGENTS.md turns on its own ${name} hook (library/hooks/${name}), and a project hook may not replace it — rename the project's hooks/${name}`;

/**
 * The hooks one agent runs, in order: what the account turned on, then the
 * workspace, then the agent itself, each name once. A name resolves to the
 * workspace's own hooks/ first, then the library's. Names that resolve to
 * nothing come back in `missing` — `foldrun check` errors on them, and a run
 * refuses to start the step rather than run unguarded.
 *
 * `teamNames` are the names the team's AGENTS.md turns on. A team hook cannot
 * be replaced by a project's: when the library has one of those names and the
 * project has a hook of the same name, that is an error (rename the
 * project's), never the project's code running in the team's place
 * (settings-and-skills plan, row 4: caps only tighten). A name only the
 * project has still resolves to the project's.
 */
export function resolveHooks(args: {
  workspaceRoot: string;
  libraryRoot: string;
  names: string[];
  teamNames?: readonly string[];
}): { hooks: HookDef[]; missing: string[]; errors: string[]; notes: string[]; teamShadowed: HookDef[] } {
  const hooks: HookDef[] = [];
  // The team's own hook of each refused clash: a caller that lets a deploy
  // mend the clash still asks it (platform-hooks askDeployBefore).
  const teamShadowed: HookDef[] = [];
  const missing: string[] = [];
  const errors: string[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const name of args.names) {
    if (seen.has(name)) continue;
    seen.add(name);
    // Checked before the name is joined to anything (30 Oct 2026): readHookDef
    // tested only basename(dir), so `../../<tenant>/workspaces/<ws>/hooks/<h>`
    // passed, and the hook test route answered which folders exist anywhere
    // on the server — on a laptop it would have run that run.mjs. An error,
    // not missing: a step refuses either way, and the name is the problem.
    if (!isHookName(name)) {
      errors.push(`"${name}" is not a hook name — lowercase letters, digits and dashes (the hook's folder name)`);
      continue;
    }
    const own = path.join(args.workspaceRoot, "hooks", name);
    const shared = path.join(args.libraryRoot, "hooks", name);
    // The library only when the project's is confirmed absent: a folder that
    // cannot be looked at is an error, never a fall to another hook (Codex).
    const ownAt = pathState(own);
    const team = args.teamNames?.includes(name) ?? false;
    const sharedAt = ownAt === "absent" || team ? pathState(shared) : "absent";
    if (ownAt === "unreadable" || sharedAt === "unreadable") {
      // A team hook that cannot be resolved (its folder, or the project's of
      // the same name, unreadable) is said as the team's, so a project's
      // deploy never counts as mending it (platform-hooks).
      errors.push(team && (sharedAt !== "absent" || ownAt !== "unreadable") ? `the organization's hook ${name} cannot be resolved: ${sharedAt === "unreadable" ? "its library folder" : "the project's hooks/" + name} could not be read` : `hooks/${name}: its folder could not be read`);
      continue;
    }
    if (team && ownAt === "present" && sharedAt === "present") {
      errors.push(teamHookShadowed(name));
      // The team's own copy must read too: a deploy that removes the
      // project's can never mend a broken team hook (platform-hooks).
      const def = readHookDef(shared, "account");
      if ("error" in def) errors.push(`the organization's library ${def.error}`);
      else teamShadowed.push(def);
      continue;
    }
    const dir = ownAt === "present" ? own : sharedAt === "present" ? shared : null;
    if (!dir) { missing.push(name); continue; }
    const def = readHookDef(dir, dir === own ? "workspace" : "account");
    if ("error" in def) errors.push(dir === shared && team ? `the organization's library ${def.error}` : def.error);
    else {
      hooks.push(def);
      if (def.renamedFrom) notes.push(renamedNote(def));
      for (const p of def.skipped ?? []) notes.push(`warning: hooks/${def.name}/${PORTABLE_HOOKS_FILE}: ${p} — it does not run`);
    }
  }
  return { hooks, missing, errors, notes, teamShadowed };
}

/**
 * Does `pattern` name this tool? Alternatives split on `|`, `*` matches any
 * run of characters. A pattern without `__` also matches a tool's short
 * name, so `web` catches `mcp__foldrun_scripts__web` and `Bash` catches Bash.
 */
export function matchesTool(pattern: string | undefined, tool: string): boolean {
  if (!pattern) return true;
  const short = tool.includes("__") ? tool.slice(tool.lastIndexOf("__") + 2) : tool;
  return pattern.split("|").map((p) => p.trim()).filter(Boolean).some((p) => {
    const re = new RegExp(`^${p.replace(/[.+?^${}()[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    return re.test(tool) || (!p.includes("__") && re.test(short));
  });
}

/** What one hook said, normalised. */
export interface HookAnswer {
  ok: boolean;
  /** tool.before, agent.before — `ask` only from a hook granted it (`can: [ask]`). */
  decision?: "allow" | "deny" | "ask";
  reason?: string;
  input?: Record<string, unknown>;
  /** agent.before */
  context?: string;
  /** agent.after */
  reply?: string;
  /** memory.before: what is saved instead. */
  content?: string;
  /** tool.after / anything: a line for the trail */
  note?: string;
  /** Why it failed — threw, timed out, wrong shape. */
  failure?: string;
  ms: number;
}

/** Only these reach a hook's process: enough to run node, nothing to act with. */
const PASSED_ENV = ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR", "NODE_PATH"];

/** One empty home per hook name, made once: a hook reads no dotfile the
 *  step's own home holds (a CLI login, a cached token). */
function hookHome(hook: HookDef): string {
  const dir = path.join(os.tmpdir(), "foldrun-hook-home", hook.name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function hookEnv(from: Record<string, string | undefined>, hook: HookDef): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASSED_ENV) if (from[k]) env[k] = from[k]!;
  // Only the names it asked for, and only those the step itself holds: a
  // hook never reaches a secret its agent was not given.
  for (const k of hook.secrets ?? []) if (from[k] !== undefined && !(k in env)) env[k] = from[k]!;
  env.HOME = hookHome(hook);
  env.FOLDRUN_HOOK = hook.name;
  env.FOLDRUN_HOOK_EVENT = hook.on;
  return env;
}

/** Run one hook on one event. Never throws: a failure is an answer. */
export async function runHook(
  hook: HookDef,
  event: Record<string, unknown>,
  opts: { cwd: string; env: Record<string, string | undefined>; node?: string },
): Promise<HookAnswer> {
  const started = Date.now();
  const done = (a: Omit<HookAnswer, "ms">): HookAnswer => ({ ...a, ms: Date.now() - started });
  // Never as Node: a delivery hook is customer code on the web server and
  // runs only in door.ts's engine.
  if (hook.on === "webhook.before") return Promise.resolve(done({ ok: false, failure: "a webhook.before hook runs at a webhook's door (runDoorHook), never as an agent's process" }));
  if (hook.on === "run.before") return Promise.resolve(done({ ok: false, failure: "a run.before hook runs at a door before a run exists (runStartHooks), never as an agent's process" }));
  if (hook.on === "run.after" || hook.on === "failure.before") return Promise.resolve(done({ ok: false, failure: `a ${hook.on} hook runs in the runner's engine (runRunHooks), never as an agent's process` }));
  if (PLATFORM_HOOK_EVENTS.has(hook.on)) return Promise.resolve(done({ ok: false, failure: `a ${hook.on} hook runs in the platform's engine (runPlatformHooks), never as an agent's process` }));
  if (hook.on === "plugin") return Promise.resolve(done({ ok: false, failure: `its programs are run by ${PORTABLE_HOOKS_FILE}'s events (portable-hooks.ts), never as run.mjs` }));
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let settled = false;
    const finish = (a: Omit<HookAnswer, "ms">) => { if (!settled) { settled = true; resolve(done(a)); } };
    // Typed: untyped, a stricter tsc (foldrun-web compiles this file) narrows
    // it to never after the catch that returns.
    let child: ChildProcessWithoutNullStreams;
    try {
      // From the copy taken at the start of the step, never the file: what
      // guards the step cannot be edited by the step. One self-contained
      // module — Node's built-ins only, no relative imports.
      child = spawn(opts.node ?? process.execPath, ["--input-type=module", "--eval", hook.code], {
        cwd: opts.cwd,
        // Cast: Next's typings (foldrun-web compiles this file) make NODE_ENV
        // required on ProcessEnv; a hook deliberately gets only hookEnv's keys.
        env: hookEnv(opts.env, hook) as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
        // Its own process group, so a timeout can kill what the hook started
        // too: SIGKILL to node alone left a `sleep` or a curl it spawned
        // running in the sandbox after the call had been refused.
        detached: process.platform !== "win32",
      });
    } catch (e) {
      return finish({ ok: false, failure: `could not start: ${(e as Error).message}` });
    }
    const killAll = () => {
      try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); }
      catch { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
    };
    const timer = setTimeout(() => {
      killAll();
      finish({ ok: false, failure: `timed out after ${hook.timeoutSec}s` });
    }, hook.timeoutSec * 1000);
    // Keep the TAIL of each stream, not the head: the answer is the last
    // line of stdout and the reason the last lines of stderr, so a hook that
    // logged a megabyte first lost its answer under a head cap and failed.
    // Decoded by the stream, so a character split across two chunks is not
    // turned into replacement characters inside the JSON answer.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (b: string) => { out += b; if (out.length > 1_000_000) out = out.slice(-1_000_000); });
    child.stderr.on("data", (b: string) => { err += b; if (err.length > 20_000) err = err.slice(-20_000); });
    child.on("error", (e: Error) => { clearTimeout(timer); finish({ ok: false, failure: `could not start: ${e.message}` }); });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      // A hook is one shot: whatever it left running in the background goes
      // with it, rather than outlive the call it was asked about.
      if (!settled) killAll();
      const stderr = err.trim().split("\n").slice(-3).join(" ").slice(0, 500);
      if (code === 2) return finish({ ok: true, decision: "deny", reason: stderr || `${hook.name} refused it` });
      if (code !== 0) {
        // An uncaught throw ends stderr with stack frames and "Node.js vN":
        // the last three lines named neither the error nor its message.
        const lines = err.split("\n").map((l) => l.trim()).filter((l) => l && !/^Node\.js v\d/.test(l) && !/^at /.test(l));
        const thrown = [...lines].reverse().find((l) => /^[A-Za-z]*Error\b.*:/.test(l));
        const why = (thrown ?? lines.slice(-3).join(" ")).slice(0, 500);
        return finish({ ok: false, failure: `exited ${code ?? "on a signal"}${why ? `: ${why}` : ""}` });
      }
      finish(parseAnswer(hook.on, out, { mayAsk: hookMayAsk(hook) }));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(event));
  });
}

/** The last JSON object a hook printed, checked against its event's shape. */
export function parseAnswer(on: HookEvent, stdout: string, opts: { mayAsk?: boolean } = {}): Omit<HookAnswer, "ms"> {
  const lines = stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { ok: true, decision: on === "tool.before" ? "allow" : undefined };
  let a: unknown;
  try { a = JSON.parse(lines[lines.length - 1]); } catch { return { ok: false, failure: "its last line of output is not JSON" }; }
  if (!a || typeof a !== "object" || Array.isArray(a)) return { ok: false, failure: "it answered with something other than a JSON object" };
  const o = a as Record<string, unknown>;
  const str = (k: string) => (o[k] === undefined ? undefined : typeof o[k] === "string" ? (o[k] as string) : null);
  const note = str("note");
  if (note === null) return { ok: false, failure: "note must be text" };
  if (on === "tool.before") {
    const decision = o.decision ?? "allow";
    // `ask` (FOL-167) only from a hook its hook.md grants it: a hook that was
    // not given the right to page a person fails, and a failure denies.
    if (decision === "ask" && !opts.mayAsk) return { ok: false, failure: "it answered ask, and only a hook with can: [ask] in its hook.md may" };
    if (decision !== "allow" && decision !== "deny" && decision !== "ask") return { ok: false, failure: `decision must be allow, deny or ask, not ${JSON.stringify(decision)}` };
    const reason = str("reason");
    if (reason === null) return { ok: false, failure: "reason must be text" };
    if (decision === "deny" && !reason) return { ok: false, failure: "a deny needs a reason — the model reads it" };
    if (decision === "ask" && !reason?.trim()) return { ok: false, failure: "an ask needs a reason — it is what the person is shown" };
    if (o.input !== undefined && (!o.input || typeof o.input !== "object" || Array.isArray(o.input))) return { ok: false, failure: "input must be the tool's whole input, as an object" };
    return { ok: true, decision, ...(reason ? { reason } : {}), ...(o.input ? { input: o.input as Record<string, unknown> } : {}), ...(note ? { note } : {}) };
  }
  if (on === "agent.before" || on === "model.before" || on === "subagent.before" || on === "memory.before") {
    // A decision here used to be dropped: `{"decision":"deny"}` let the step
    // run (only exit 2 refused it). A deny refuses now; anything else that is
    // not allow is a wrong answer, and a failure refuses too.
    if (on === "agent.before" && o.decision === "ask") {
      // FOL-794: the start waits for a person, the run parked. What it adds
      // to the task goes in only once the person said yes: the hook is run
      // again then, so nothing of this answer but the reason is kept.
      if (!opts.mayAsk) return { ok: false, failure: "it answered ask, and only a hook with can: [ask] in its hook.md may" };
      const why = str("reason");
      if (!why?.trim()) return { ok: false, failure: "an ask needs a reason — it is what the person is shown" };
      const context = str("context");
      if (context === null) return { ok: false, failure: "context must be text" };
      return { ok: true, decision: "ask", reason: why, ...(context ? { context } : {}), ...(note ? { note } : {}) };
    }
    if (o.decision !== undefined && o.decision !== "allow") {
      if (o.decision === "deny") {
        const why = str("reason");
        if (!why) return { ok: false, failure: "a deny needs a reason" };
        return { ok: true, decision: "deny", reason: why };
      }
      if (o.decision === "ask") return { ok: false, failure: "ask is only for a tool.before hook (it waits on one call) or an agent.before hook (it holds the agent's start)" };
      return { ok: false, failure: `decision must be allow or deny, not ${JSON.stringify(o.decision)}` };
    }
    if (on === "memory.before") {
      // A memory is rewritten by its text, never by the call: the path stays the agent's.
      if (o.input !== undefined) return { ok: false, failure: "a memory.before hook rewrites what is saved with content, not the call's input" };
      const content = str("content");
      if (content === null) return { ok: false, failure: "content must be text" };
      return { ok: true, ...(content !== undefined ? { content } : {}), ...(note ? { note } : {}) };
    }
    const context = str("context");
    if (context === null) return { ok: false, failure: "context must be text" };
    return { ok: true, ...(context ? { context } : {}), ...(note ? { note } : {}) };
  }
  if (on === "compaction.before") {
    // Watches, and may say what the summary must keep: added to the request for it.
    if (o.decision !== undefined) return { ok: false, failure: "a compaction.before hook cannot refuse: a conversation too long for the model is shortened or ends — answer context or a note" };
    const context = str("context");
    if (context === null) return { ok: false, failure: "context must be text" };
    return { ok: true, ...(context ? { context } : {}), ...(note ? { note } : {}) };
  }
  if (on === "agent.after") {
    const reply = str("reply");
    if (reply === null) return { ok: false, failure: "reply must be text" };
    return { ok: true, ...(reply !== undefined ? { reply } : {}), ...(note ? { note } : {}) };
  }
  return { ok: true, ...(note ? { note } : {}) };
}

/** What a run of tool.before hooks decided for one call. */
export interface ToolCallVerdict {
  /** `ask`: no hook denied, and at least one granted hook wants a person to
   *  approve the call (FOL-167). The caller asks, on the input after every
   *  rewrite and every check, and runs the call only on a yes. */
  decision: "allow" | "deny" | "ask";
  reason?: string;
  /** With `ask`: each hook that asked, and why — what the person is shown. */
  asks?: { hook: string; reason: string }[];
  /** The input after every rewrite, when any hook rewrote it. */
  input?: Record<string, unknown>;
  /** One line per hook that did something, for the trail. */
  records: HookRecord[];
}

/** One hook's effect, as the trail keeps it. */
export interface HookRecord {
  hook: string;
  event: HookEvent;
  /** deny | rewrite | context | reply | note | error | ask */
  did: "deny" | "rewrite" | "context" | "reply" | "note" | "error" | "ask";
  tool?: string;
  reason?: string;
  ms: number;
}

/** A hook record as it crosses from the sandbox: checked, never trusted. */
export function isHookRecord(x: unknown): x is HookRecord {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  return typeof r.hook === "string" && NAME.test(r.hook)
    && typeof r.event === "string" && (HOOK_EVENTS as readonly string[]).includes(r.event)
    && typeof r.did === "string" && ["deny", "rewrite", "context", "reply", "note", "error", "ask"].includes(r.did)
    && typeof r.ms === "number"
    && (r.tool === undefined || typeof r.tool === "string")
    && (r.reason === undefined || typeof r.reason === "string");
}

export function isGate(on: HookEvent) {
  return GATES.has(on);
}

/**
 * tool.before: every matching hook in order. The first deny ends it — the most
 * restrictive answer wins; a rewrite is handed on to the next hook, so they
 * chain in the order they were turned on. A hook that fails denies.
 *
 * An `ask` does not end the chain (FOL-167): the hooks after it still see the
 * call, may rewrite it, and a later deny still wins — so the person is never
 * asked about a call that was going to be refused, nor shown an input a later
 * hook changed. Several asks become one question.
 */
export async function runToolCallHooks(
  hooks: HookDef[],
  call: { tool: string; input: Record<string, unknown>; base: Record<string, unknown> },
  run: (hook: HookDef, event: Record<string, unknown>) => Promise<HookAnswer>,
): Promise<ToolCallVerdict> {
  const records: HookRecord[] = [];
  let input = call.input;
  let rewritten = false;
  const asks: { hook: string; reason: string }[] = [];
  for (const hook of hooks) {
    if (hook.on !== "tool.before" || !matchesTool(hook.tool, call.tool)) continue;
    const a = await run(hook, { ...call.base, event: "tool.before", hook: hook.name, tool: { name: call.tool, input } });
    if (!a.ok) {
      const reason = `hook ${hook.name} failed (${a.failure}), so the call is refused`;
      records.push({ hook: hook.name, event: "tool.before", did: "error", tool: call.tool, reason, ms: a.ms });
      return { decision: "deny", reason, records };
    }
    if (a.decision === "deny") {
      records.push({ hook: hook.name, event: "tool.before", did: "deny", tool: call.tool, reason: a.reason, ms: a.ms });
      return { decision: "deny", reason: `hook ${hook.name}: ${a.reason}`, records };
    }
    if (a.decision === "ask") {
      // parseAnswer only lets a granted hook say it; checked again here,
      // where the grant is in hand, so a caller passing its own runner
      // cannot widen what a hook may do.
      if (!hookMayAsk(hook)) {
        const reason = `hook ${hook.name} answered ask without can: [ask] in its hook.md, so the call is refused`;
        records.push({ hook: hook.name, event: "tool.before", did: "error", tool: call.tool, reason, ms: a.ms });
        return { decision: "deny", reason, records };
      }
      const why = (a.reason ?? "").trim().slice(0, ASK_REASON_MAX);
      asks.push({ hook: hook.name, reason: why });
      records.push({ hook: hook.name, event: "tool.before", did: "ask", tool: call.tool, reason: why, ms: a.ms });
      if (a.input) { input = a.input; rewritten = true; }
      continue;
    }
    if (a.input) {
      input = a.input;
      rewritten = true;
      records.push({ hook: hook.name, event: "tool.before", did: "rewrite", tool: call.tool, ...(a.reason ? { reason: a.reason } : {}), ms: a.ms });
    } else if (a.note) {
      records.push({ hook: hook.name, event: "tool.before", did: "note", tool: call.tool, reason: a.note, ms: a.ms });
    }
  }
  if (asks.length) return { decision: "ask", asks, ...(rewritten ? { input } : {}), records };
  return { decision: "allow", ...(rewritten ? { input } : {}), records };
}

/** What a `context` answer was added to, by event. */
const CONTEXT_TO: Partial<Record<HookEvent, string>> = {
  "agent.before": "added context to the agent's task",
  "model.before": "added context before the model call",
  "subagent.before": "added context to the job handed over",
  "compaction.before": "added what the summary must keep",
};

/** The trail's line for a record. */
export function hookLine(r: HookRecord): string {
  const what = r.tool ? ` ${r.tool}` : "";
  switch (r.did) {
    case "deny": return `hook ${r.hook} denied${what}: ${r.reason}`;
    case "rewrite": return `hook ${r.hook} rewrote${what}${r.reason ? `: ${r.reason}` : ""}`;
    case "context": return `hook ${r.hook} ${CONTEXT_TO[r.event] ?? "added context"}${what && r.event !== "agent.before" ? ` (${r.tool})` : ""}`;
    case "reply": return `hook ${r.hook} rewrote the agent's reply`;
    case "note": return `hook ${r.hook}${what}: ${r.reason}`;
    case "error": return `hook ${r.hook} failed on ${r.event}${what}: ${r.reason}`;
    case "ask": return `hook ${r.hook} asks a person to approve${what || (r.event === "agent.before" ? " this agent's start" : "")}: ${r.reason}`;
  }
}

/** For `foldrun check`: every problem with the hooks/ folder of one root. */
export function checkHooksDir(hooksDir: string, scope: HookDef["scope"]): string[] {
  const problems: string[] = [];
  for (const dir of listHookDirs(hooksDir)) {
    const def = readHookDef(dir, scope);
    if ("error" in def) problems.push(def.error);
  }
  return problems;
}

/** Whether a path is there, confirmed absent, or could not be looked at. */
export function pathState(p: string): "present" | "absent" | "unreadable" {
  try {
    fs.statSync(p);
    return "present";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unreadable";
  }
}
