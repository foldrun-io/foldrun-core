// Hooks in the open Agent Plugins format (https://agent-plugins.org, 1.1.0
// §7.3), run beside foldrun's own.
//
// A hook folder whose hook.md says `on: plugin` holds the plugin's files and
// its `hooks.json`; the events are named there, and each handler is any
// program the plugin brings or the sandbox has. An agent turns the folder on
// with `hooks: [name]`, as any hook.
//
//   SessionStart      once as the agent starts: adds context
//   UserPromptSubmit  the agent's task: adds context, or refuses it
//   PreToolUse        before a tool call, as it will run: allow or deny
//   PostToolUse       after it: adds context
//   Stop              the agent is about to finish: may ask it to go on
//
// One agent's step is one session here.
//
// Where the standard leaves the choice, the choice is hooks.ts's: a guard
// that fails refuses (UserPromptSubmit, PreToolUse), a watcher that fails is
// recorded and the work goes on.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { INTERPRETER_BY_EXT } from "./tool-sort.ts";
import { readPlain } from "./safe-open.ts";

export const PORTABLE_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const;
export type PortableEvent = (typeof PORTABLE_EVENTS)[number];
export const PORTABLE_HOOKS_FILE = "hooks.json";
export const PORTABLE_HOOKS_SCHEMA = "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json";
/** How many times in a row Stop hooks may send the agent back to work. */
export const STOP_CONTINUES_MAX = 3;
const OUTPUT_MAX = 1_000_000;
// What an import takes (skill-import.ts SKILL_IMPORT_LIMITS), and room for the
// hook.md and the record it adds and for files a person puts beside them.
const TREE_MAX_FILES = 1100;
const TREE_MAX_BYTES = 27 * 1024 * 1024;
const AT_ONCE = 4;

export interface PortableHandler {
  event: PortableEvent;
  command: string;
  args: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The handlers of a hooks.json, and what of it is skipped and why. `error`:
 * the file as a whole is not one, and none of it runs. `has` says whether the
 * plugin holds a file, by its path from the plugin's root.
 */
export function parsePortableHooks(text: string, has: (rel: string) => boolean): { handlers: PortableHandler[]; problems: string[] } | { error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text.replace(/^\ufeff/, ""));
  } catch {
    return { error: "it is not valid JSON" };
  }
  if (!isObj(v) || !isObj(v.hooks) || Object.keys(v).some((k) => k !== "$schema" && k !== "hooks")) return { error: "it does not have the standard's shape ($schema and hooks)" };
  if (v.$schema !== PORTABLE_HOOKS_SCHEMA) return { error: `its $schema is not ${PORTABLE_HOOKS_SCHEMA}` };
  const handlers: PortableHandler[] = [];
  const problems: string[] = [];
  for (const [event, list] of Object.entries(v.hooks)) {
    if (!(PORTABLE_EVENTS as readonly string[]).includes(event)) {
      problems.push(`${event.slice(0, 60)} is not an event of the standard (${PORTABLE_EVENTS.join(", ")})`);
      continue;
    }
    if (!Array.isArray(list) || !list.length) {
      problems.push(`${event} is not a list of handlers`);
      continue;
    }
    list.forEach((h, i) => {
      const why = handlerProblem(h, has);
      if (why) problems.push(`${event} handler ${i + 1}: ${why}`);
      else handlers.push({ event: event as PortableEvent, command: (h as Obj).command as string, args: ((h as Obj).args as string[] | undefined) ?? [] });
    });
  }
  return { handlers, problems };
}

function handlerProblem(h: unknown, has: (rel: string) => boolean): string | null {
  if (!isObj(h)) return "it is not an object";
  const extra = Object.keys(h).find((k) => !["command", "args", "extensions"].includes(k));
  if (extra) return `${extra.slice(0, 60)} is not a field of a handler`;
  if (h.extensions !== undefined && !(isObj(h.extensions) && Object.values(h.extensions).every(isObj))) return "extensions holds one object per namespace";
  if (h.args !== undefined && !(Array.isArray(h.args) && h.args.every((a) => typeof a === "string" && !a.includes("\0")))) return "args is a list of text";
  if (typeof h.command !== "string" || !h.command) return "it has no command";
  if (/^[A-Za-z0-9._+-]+$/.test(h.command) && !/^\.+$/.test(h.command)) return null;
  const rel = pluginPath(h.command);
  if (rel === null) return "command is one program: a name, or a path in the plugin that begins with ./";
  return has(rel) ? null : `the plugin has no file ${h.command}`;
}

/** `./a/b` as `a/b`; null when it is not a path inside the plugin. */
export function pluginPath(p: string): string | null {
  if (!p.startsWith("./") || /[\\\0]/.test(p)) return null;
  const rel = path.posix.normalize(p.slice(2));
  return rel === "." || rel.startsWith("..") || path.posix.isAbsolute(rel) ? null : rel;
}

/** Everything in a plugin's folder, as one value: what ran when the step
 *  started is what runs at its last call, or nothing does. */
export function treeDigest(dir: string): string {
  const h = crypto.createHash("sha256");
  let files = 0, bytes = 0;
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const at = path.join(abs, e.name);
      if (e.isDirectory()) {
        walk(at, r);
        continue;
      }
      if (!e.isFile()) throw new Error(`${r} is not a plain file`);
      // Never more than is left of the allowance is read, whatever the file holds.
      const left = TREE_MAX_BYTES - bytes;
      if (++files > TREE_MAX_FILES || fs.lstatSync(at).size > left) throw new Error("the folder holds more than a plugin may");
      const data = readPlain(at, { maxBytes: left });
      bytes += data.length;
      h.update(`${r}\0${data.length}\0`).update(data);
    }
  };
  walk(dir, "");
  return h.digest("hex");
}

/** How the files of a folder stand on the disk, none of them read: any write,
 *  swap or rename moves a change time, which no program can set back. */
function treeStamp(root: string): string {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).map((e) => {
    const at = path.join(e.parentPath, e.name);
    const s = fs.lstatSync(at, { bigint: true });
    return `${at}\0${s.ino}\0${s.size}\0${s.mode}\0${s.ctimeNs}`;
  }).sort().join("\n");
}

/** A hook folder in this format, as the runner holds it. */
export interface PortableHook {
  name: string;
  dir: string;
  digest: string;
  handlers: PortableHandler[];
  timeoutSec: number;
}

/** What a handler said, in the one shape its event allows. */
export type PortableAnswer = { ok: true; context?: string; decision?: "allow" | "deny" | "continue"; reason?: string } | { ok: false; failure: string };

export function readPortableAnswer(event: PortableEvent, stdout: string): PortableAnswer {
  if (!stdout.trim()) return { ok: true };
  let a: unknown;
  try {
    a = JSON.parse(stdout);
  } catch {
    return { ok: false, failure: "its output is not one JSON object" };
  }
  if (!isObj(a)) return { ok: false, failure: "its output is not one JSON object" };
  const keys = Object.keys(a).sort().join();
  const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  if (keys === "additional_context" && event !== "PreToolUse" && event !== "Stop" && text(a.additional_context)) return { ok: true, context: a.additional_context };
  if (keys === "decision" && event === "PreToolUse" && a.decision === "allow") return { ok: true, decision: "allow" };
  if (keys === "decision,reason" && text(a.reason)) {
    if (a.decision === "deny" && (event === "PreToolUse" || event === "UserPromptSubmit")) return { ok: true, decision: "deny", reason: a.reason };
    if (a.decision === "continue" && event === "Stop") return { ok: true, decision: "continue", reason: a.reason };
  }
  return { ok: false, failure: `it answered what ${event} does not take` };
}

export interface PortableResult {
  hook: string;
  command: string;
  ms: number;
  answer: PortableAnswer;
}

/** One session's portable hooks: every handler of an event, a few at a time,
 *  none told what another said. Never throws: a failure is an answer. */
export class PortableHooks {
  private readonly hooks: PortableHook[];
  /** Each plugin whose files were read and are as reviewed, and how they stood on the disk then. */
  private readonly ready = new Map<PortableHook, string>();
  private readonly opts: { cwd: string; dataRoot: string; env: (hook: PortableHook) => Record<string, string>; sessionId: string; signal?: AbortSignal };

  constructor(hooks: PortableHook[], opts: PortableHooks["opts"]) {
    this.hooks = hooks;
    this.opts = opts;
  }

  has(event: PortableEvent): boolean {
    return this.hooks.some((h) => h.handlers.some((x) => x.event === event));
  }

  /** The longest one occurrence of an event can take. */
  seconds(event: PortableEvent): number {
    return this.hooks.reduce((n, h) => n + h.timeoutSec * h.handlers.filter((x) => x.event === event).length, 0);
  }

  async fire(event: PortableEvent, fields: Obj = {}): Promise<PortableResult[]> {
    const jobs = this.hooks.flatMap((hook) => hook.handlers.filter((x) => x.event === event).map((handler) => ({ hook, handler })));
    const input = `${JSON.stringify({ hook_event_name: event, session_id: this.opts.sessionId, cwd: this.opts.cwd, ...fields })}\n`;
    const out: PortableResult[] = new Array(jobs.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, jobs.length) }, async () => {
      for (let i = next++; i < jobs.length; i = next++) {
        const { hook, handler } = jobs[i]!;
        const started = Date.now();
        const ran = this.opts.signal?.aborted ? { failure: STOPPED } : await this.run(hook, handler, input);
        out[i] = { hook: hook.name, command: handler.command, ms: Date.now() - started, answer: "failure" in ran ? { ok: false, failure: ran.failure } : readPortableAnswer(event, ran.stdout) };
      }
    }));
    return out;
  }

  /** Asked before every handler: one may change what the next would run. The
   *  files are read again only when the disk says something was touched. */
  private unchanged(hook: PortableHook, root: string): boolean {
    const was = this.ready.get(hook);
    if (was !== undefined && was === treeStamp(root)) return true;
    this.ready.delete(hook);
    return treeDigest(root) === hook.digest;
  }

  private async run(hook: PortableHook, handler: PortableHandler, input: string): Promise<{ stdout: string } | { failure: string }> {
    let root: string, data: string, program: string[], given: Record<string, string>;
    try {
      root = fs.realpathSync(hook.dir);
      // The agent works beside these files: one it changed runs nothing.
      if (!this.unchanged(hook, root)) return { failure: "the plugin's files changed while the agent was working" };
      data = dataDir(this.opts.dataRoot, hook.name);
      if (!this.ready.has(hook)) {
        letScriptsRun(root);
        this.ready.set(hook, treeStamp(root));
      }
      program = launchOf(root, handler.command);
      given = this.opts.env(hook);
    } catch (err) {
      return { failure: `could not start: ${(err as Error).message}` };
    }
    const fill = placesIn(root, data);
    // Python would write its cache into the plugin's folder, which has to stay as it was.
    const env = { ...given, PYTHONDONTWRITEBYTECODE: "1", PLUGIN_ROOT: root, PLUGIN_DATA: data };
    return runProgram(program[0]!, [...program.slice(1), ...handler.args.map(fill)], { cwd: root, env, input, timeoutSec: hook.timeoutSec, signal: this.opts.signal });
  }
}

/** The two names a plugin's settings may hold; never secrets. */
export const PLUGIN_PLACES: ReadonlySet<string> = new Set(["PLUGIN_ROOT", "PLUGIN_DATA"]);

/** Is this tool's front matter a plugin's own server? Only there are the two
 *  places filled in; anywhere else they are a secret's name like any other. */
export const isPluginServer = (tool: { plugin?: unknown; command?: unknown }) => isPluginFolderName(tool.plugin) && typeof tool.command === "string" && !!tool.command;
/** What `plugin:` may say: a folder's name. */
export const isPluginFolderName = (name: unknown): name is string => typeof name === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);

const placesIn = (root: string, data: string) => (text: string) => text.replace(/\$\{PLUGIN_(ROOT|DATA)\}/g, (_, which) => (which === "ROOT" ? root : data));

/** The folder a plugin keeps things in from run to run. */
function dataDir(dataRoot: string, name: string): string {
  fs.mkdirSync(dataRoot, { recursive: true });
  const data = path.join(fs.realpathSync(dataRoot), name);
  fs.mkdirSync(data, { recursive: true });
  if (fs.realpathSync(data) !== data) throw new Error("its data folder is a link");
  return data;
}

/** An MCP server that came in a plugin: whose, the tool folder it is in, and
 *  where it starts. */
export interface PluginServer {
  name: string;
  scope: "workspace" | "account";
  folder: string;
  cwd?: string;
}

/** Why this is not a place a plugin's server may start, or null. */
export function pluginCwdProblem(cwd: string): string | null {
  const m = /^(?:\.|\$\{PLUGIN_(?:ROOT|DATA)\})((?:\/[\s\S]*)?)$/.exec(cwd);
  return m && cwd !== "." && !/[\\\0]/.test(cwd) && !path.posix.normalize(`.${m[1]}`).startsWith("..") ? null : "its cwd is not a folder of the plugin";
}

/**
 * A plugin's stdio server as the program to start: from its tool folder, with
 * PLUGIN_ROOT and PLUGIN_DATA set and filled in where the standard fills them
 * (args, env values, cwd). Throws when its files are not there.
 */
export function pluginServer(
  server: { command: string; args?: string[]; env?: Record<string, string> },
  plugin: PluginServer,
  o: { workspaceRoot: string; libraryRoot: string },
): { command: string; args: string[]; env: Record<string, string>; program: string[] } {
  const root = fs.realpathSync(path.join(plugin.scope === "account" ? o.libraryRoot : o.workspaceRoot, "tools", plugin.folder));
  const data = dataDir(path.join(o.workspaceRoot, "state", "plugins"), plugin.name);
  const fill = placesIn(root, data);
  const wanted = plugin.cwd ?? "./";
  const wrong = pluginCwdProblem(wanted);
  if (wrong) throw new Error(wrong);
  const cwd = path.resolve(root, fill(wanted));
  if (cwd.startsWith(data)) fs.mkdirSync(cwd, { recursive: true });
  const real = fs.realpathSync(cwd);
  if (![root, data].some((d) => real === d || real.startsWith(d + path.sep))) throw new Error("its cwd leads out of the plugin");
  letScriptsRun(root);
  const program = [...launchOf(root, server.command), ...(server.args ?? []).map(fill)];
  return {
    // An MCP client here starts a server in the agent's folder and has no
    // setting for another: the shell changes to it and becomes the program.
    command: "/bin/sh",
    args: ["-c", 'cd "$1" && shift && exec "$@"', "sh", real, ...program],
    // No cache of Python's in the tool's folder: it would be there after a removal.
    env: { PYTHONDONTWRITEBYTECODE: "1", ...Object.fromEntries(Object.entries(server.env ?? {}).map(([k, v]) => [k, fill(v)])), PLUGIN_ROOT: root, PLUGIN_DATA: data },
    program,
  };
}

/** The same servers with a plugin's as the program its process becomes: for
 *  whoever looks for the process (step-watchdog.ts). */
export function asProcesses(servers: Record<string, unknown>, o: { workspaceRoot: string; libraryRoot: string }): Record<string, unknown> {
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => {
    const s = server as { command: string; plugin?: PluginServer } | undefined;
    if (!s || typeof s !== "object" || !s.plugin) return [name, server];
    try {
      const [command, ...args] = pluginServer(s, s.plugin, o).program;
      return [name, { type: "stdio", command, args }];
    } catch {
      return [name, server]; // it cannot start, and the step says so
    }
  }));
}

/** A plugin's program starts others of its own (./bin/check): a deploy keeps
 *  no execute bit there, so each script gets it back. Where the folder cannot
 *  be changed it stays as it was written. */
function letScriptsRun(root: string): void {
  for (const e of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    let fd: number | undefined;
    try {
      fd = fs.openSync(path.join(e.parentPath, e.name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const { mode } = fs.fstatSync(fd);
      const first = Buffer.alloc(2);
      if ((mode & 0o111) === 0 && fs.readSync(fd, first, 0, 2, 0) === 2 && first.toString() === "#!") fs.fchmodSync(fd, (mode & 0o777) | 0o111);
    } catch {
      // not ours to change
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
}

/** The program a command is, and what has to come before it. A file brought by
 *  a deploy may have lost its execute bit, so its first line or its extension
 *  says what runs it. */
export function launchOf(root: string, command: string): string[] {
  const rel = pluginPath(command);
  if (rel === null) return [command];
  const file = path.join(root, rel);
  const real = fs.realpathSync(file);
  if (real !== file) throw new Error(`${command} is a link`);
  const by = runnerOf(rel, fs.readFileSync(file).subarray(0, 256).toString("utf8"));
  return by ? [by[0] === "node" ? process.execPath : by[0]!, ...by.slice(1), file] : [file];
}

/** What runs this file, by its first line or its extension; null when neither
 *  says, and then a file that came without an execute bit cannot start. */
export function runnerOf(file: string, text: string): string[] | null {
  const first = text.slice(0, 256).split("\n")[0]!;
  const words = /^#!\s*(\S.*)$/.exec(first.trimEnd())?.[1]!.split(/\s+/);
  if (words) {
    const env = words[0]!.endsWith("/env") ? words.slice(words[1] === "-S" ? 2 : 1) : words;
    if (env[0]) return env;
  }
  const ext = path.posix.extname(file).toLowerCase();
  const by = ext === ".cjs" ? "node" : INTERPRETER_BY_EXT[ext];
  return by ? [by] : null;
}

/** What a handler cut off by the step's own end failed with. */
const STOPPED = "the step was stopped";

function runProgram(command: string, args: string[], o: { cwd: string; env: Record<string, string>; input: string; timeoutSec: number; signal?: AbortSignal }): Promise<{ stdout: string } | { failure: string }> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      // Its own process group: what it started ends with it.
      child = spawn(command, args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (err) {
      resolve({ failure: `could not start: ${(err as Error).message}` });
      return;
    }
    const out: Buffer[] = [];
    let size = 0, err = "", ended = false;
    const killAll = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    const end = (r: { stdout: string } | { failure: string }) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", stop);
      killAll();
      resolve(r);
    };
    const stop = () => end({ failure: STOPPED });
    o.signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => end({ failure: `timed out after ${o.timeoutSec}s` }), o.timeoutSec * 1000);
    child.stdout.on("data", (b: Buffer) => {
      if ((size += b.length) > OUTPUT_MAX) end({ failure: "it printed more than a hook may" });
      else out.push(b);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (b: string) => { err = (err + b).slice(-20_000); });
    child.on("error", (e: Error) => end({ failure: `could not start: ${e.message}` }));
    child.on("close", (code) => {
      if (code !== 0) {
        const why = err.trim().split("\n").slice(-3).join(" ").slice(0, 500);
        return end({ failure: `exited ${code ?? "on a signal"}${why ? `: ${why}` : ""}` });
      }
      try {
        end({ stdout: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(out)) });
      } catch {
        end({ failure: "its output is not UTF-8 text" });
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(o.input);
  });
}

// ---------------------------------------------------------------- tool profiles

/** The standard's view of a pending call, when it is one of its kinds.
 *  foldrun's web tools do more than one fetch or search, so they have none. */
export function toolProfile(tool: string, input: Obj, o: { cwd: string; mcpServers: ReadonlySet<string> }): { name: string; input: Obj } | undefined {
  const file = typeof input.file_path === "string" && input.file_path ? path.resolve(o.cwd, input.file_path) : null;
  if (tool === "Bash" && typeof input.command === "string") return { name: "shell", input: { command: input.command } };
  if (tool === "Read" && file) return { name: "file.read", input: { path: file } };
  if (tool === "Write" && file) return { name: "file.modify", input: { operations: [{ kind: "write", path: file }] } };
  if ((tool === "Edit" || tool === "MultiEdit") && file) return { name: "file.modify", input: { operations: [{ kind: "edit", path: file }] } };
  for (const server of o.mcpServers) {
    const pre = `mcp__${server}__`;
    if (tool.startsWith(pre) && tool.length > pre.length) return { name: "mcp", input: { name: tool.slice(pre.length), arguments: input } };
  }
  return undefined;
}

/** The same call with its result. Only a file's change says one here: what the
 *  engines hand on of the others does not hold what the standard requires (a
 *  command's exit code, a whole MCP result), and then it asks for none. */
export function completedProfile(profile: { name: string; input: Obj } | undefined, error: string | null): { name: string; input: Obj; result: Obj } | undefined {
  return profile?.name === "file.modify" ? { ...profile, result: error === null ? {} : { error } } : undefined;
}
