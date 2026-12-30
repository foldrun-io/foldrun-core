// The foldrun engine's own file and shell tools (engine-loop.ts).
//
// Six tools under the names every hook, `limits:` key, `disallowedTools:`
// entry and run record already matches on: Read, Write, Edit, Glob, Grep,
// Bash. MultiEdit, BashJob and Symbols load through tool_search. The inputs keep the field names confine.ts checks (`file_path`,
// `path`, `pattern`, `glob`, `command`), so a call is confined by the same
// code whichever engine runs it.
//
// What these tools promise, because a model cannot see what it broke:
//
// - Write requires a Read before overwriting. Edits can also quote exact
//   text without a Read. A change since the last Read blocks either tool.
// - Edit replaces exact text. No match, or more than one without
//   `replace_all`, is a refusal that names the count — never a guess.
// - A write lands whole or not at all: a temporary file beside the target,
//   then a rename.
// - Every result is bounded, and says so when it was cut.
//
// Nothing here decides whether a call is allowed. That is the loop's job,
// before the tool runs (the PreToolUse hook and canUseTool from step-exec).

import { isWithin } from "./confine.ts";
import { sniff, INPUT_TEXT_LIMITS } from "./input-text.ts";
import { grepType } from "./grep-types.ts";
import { StringDecoder } from "node:string_decoder";
import { Spool, type KeepOutput } from "./output-spool.ts";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createHash, randomBytes } from "node:crypto";
import { LAUNCHER } from "./local-sandbox.ts";
import { endShell, endWindowsTree, hostBash, shellSpawn, shellStartError } from "./host-env.ts";
import { symbols } from "./lsp.ts";
import { CHECK_MAX_BYTES, CHECK_MS, CHECK_MS_WALLED, checkerFor, guardChange, readBounded, type CheckOptions } from "./edit-check.ts";

export interface ToolContext {
  /** Estimated share of the remaining context for an allow_large text read. */
  largeReadChars?: number;
  /** Relative paths resolve here: the agent's directory. */
  cwd: string;
  /** The step's environment — what a shell command runs with. */
  env: Record<string, string | undefined>;
  /** Fires when the step is stopped: a running command is killed. */
  signal: AbortSignal;
  /** Files read in this session → their mtime when read. */
  reads: Map<string, number>;
  /** A text file's content hash when Read showed it (FOL-377): a later mtime that moved with the same bytes (a shell
   *  command put the file back) does not make it stale. Dropped whenever a write refreshes `reads` — what the model
   *  knows is then what it wrote. Absent: the mtime alone decides, as before. */
  readHashes?: Map<string, string>;
  /** The process groups this session's commands started. A command that
   *  left something in the background has returned, but what it left is
   *  still the step's: the loop ends every group when the step ends. */
  groups: Set<number>;
  /** Those of them that run inside the walls: a change of the walls ends
   *  these alone, never a job the person let run outside (FOL-622). */
  walledGroups?: Set<number>;
  /** On a person's machine, the walls (local-sandbox.ts): commands run
   *  through `wrap`; the file tools refuse what canRead / canWrite refuse. */
  sandbox?: import("./engine-common.ts").SandboxWalls | null;
  /** The step may run programs unasked here — inside the local walls, or in a container — so Edit and Write may
   *  check Python with a system python3 (edit-check.ts). Absent: only the checks that run nothing of the project. */
  programs?: boolean;
  /** How the syntax checks run, over the defaults (tests: a slow or failing checker). */
  checkWith?: Partial<Omit<CheckOptions, "ms">>;
  /** Commands started with Bash `run_in_background`, by id (FOL-293). They are in `groups` too, so they end with
   *  the step like anything else a command started. Absent: made on first use. */
  jobs?: Map<string, BgJob>;
  /** The letter a job id starts with (default "b"): a second list of jobs — foldrun code's outside the sandbox —
   *  names its own so neither is mistaken for the other. */
  jobPrefix?: string;
  /** The tool that takes a job id back (default "BashJob"). foldrun code's outside jobs are
   *  started by bash_outside, and Bash does not know them (FOL-378). */
  jobTool?: string;
  /** This call's output as a foreground command prints it (FOL-625); set per call by the loop. */
  onOutput?: (text: string) => void;
  /** The shell a command runs in when there are no walls (default `bash` from PATH): a client running commands as
   *  the person names a fixed one, so a folder early in PATH cannot stand in for it (Codex). */
  shell?: string;
  /** Where Symbols installs its language servers (FOL-297): the client's own place — in foldrun code, the project's
   *  package cache. Absent: none is installed. */
  toolsDir?: string;
  /** The client's own rule for what may be read (foldrun code: the folder and the ones added), over the walls':
   *  Symbols shows no location it refuses. */
  readable?: (file: string) => boolean;
  /** Trusted boundary for links followed by Glob. */
  workspaceRoot?: string;
  /** The caller's own rule, asked about the file as it was opened, before its bytes are used; false refuses it
   *  (FOL-504). A path checked before the call can be swapped before the open (a hard link to a protected file):
   *  this sees what was actually read. Read, Edit and Symbols ask it of the descriptor they read; Grep leaves out
   *  every file it refuses, lines and count. `pass` is one object for every file one check asks about together —
   *  all the files one Grep read, asked after its reads — and a new one for each Read: a caller may keep what it
   *  looked up for a pass, never across passes. Absent: nothing more is asked. */
  canReadOpened?: (file: string, st: OpenedIdentity, pass: object) => boolean;
  /** Each command's limits (command-limits.ts): `maxMs` over BASH_MAX_MS for a step whose timeout allows longer,
   *  `background: false` refuses run_in_background. Absent: the defaults. */
  commandLimits?: import("./command-limits.ts").CommandLimits;
  /** Where a command's output past the inline limit is kept whole, for Read and Grep (output-spool.ts). Absent, or
   *  the step cannot read files back: the old head and tail. */
  keepOutput?: KeepOutput;
}

/** The longest one command may run in this context. */
export function commandMaxMs(ctx: Pick<ToolContext, "commandLimits">): number {
  const m = ctx.commandLimits?.maxMs;
  return Number.isInteger(m) && (m as number) >= 1000 ? (m as number) : BASH_MAX_MS;
}

/** Who a file is, from the fstat of the descriptor that was read (FOL-504). */
export type OpenedIdentity = { dev: bigint; ino: bigint; nlink: bigint };

/** A command running in the background (Bash `run_in_background`, FOL-293). */
export interface BgJob {
  id: string;
  command: string;
  pid: number | undefined;
  /** Its output, held to a bounded tail; `base` is how many characters came before `out`'s first. */
  out: string;
  base: number;
  /** How far the model has read, in characters since the job started. */
  read: number;
  exit: { code: number | null; signal: NodeJS.Signals | null } | null;
  stdin: import("node:stream").Writable | null;
  /** Wakes a `wait` when output arrives or it exits. */
  wake: Set<() => void>;
  startedAt: number;
  /** The sandbox's id for it, and how many of its refusals were told (FOL-620). */
  sbx?: string;
  told?: Set<string>;
  /** Whether its record was already waited for after it ended. */
  settled?: boolean;
  /** Its whole output, kept in files once it is long (output-spool.ts). */
  spool?: Spool;
}

/** How long one syntax check may take: longer inside the walls, where each check spawns a sandboxed process (FOL-715). */
function checkMs(ctx: ToolContext): number {
  return ctx.sandbox ? CHECK_MS_WALLED : CHECK_MS;
}

/** How Edit and Write check a change's syntax here: Python through the walls when they are up. */
function checkOptions(ctx: ToolContext): Omit<CheckOptions, "ms"> {
  return {
    programs: ctx.programs === true,
    walled: !!ctx.sandbox,
    ...(ctx.sandbox
      ? {
          // The nearest package.json, found and read inside the walls (a plain file, capped): what node will read.
          manifest: async (file: string, ms: number) => {
            const script =
              `d=${shq(path.dirname(path.resolve(file)))}; while :; do ` +
              `case "$d" in */node_modules) exit 3;; esac; ` +
              `if [ -e "$d/package.json" ]; then [ -f "$d/package.json" ] || exit 4; exec /usr/bin/head -c ${CHECK_MAX_BYTES + 1} -- "$d/package.json"; fi; ` +
              `[ "$d" = / ] && exit 3; d=$(/usr/bin/dirname -- "$d"); done`;
            try {
              const r = await runInside(ctx, script, "", Math.max(1, ms));
              if (r.code === 3) return null;
              if (r.code !== 0 || r.out.length > CHECK_MAX_BYTES) return undefined;
              return r.out.toString("utf8");
            } catch {
              return undefined;
            }
          },
        }
      : {}),
    ...(ctx.sandbox
      ? {
          runPython: async (program: string, args: string[], input: string, ms: number) => {
            try {
              const r = await runInside(ctx, `exec ${[program, ...args].map(shq).join(" ")}`, input, Math.max(1, ms));
              return { code: r.code, out: r.out.toString("utf8"), timedOut: /^ran past /.test(r.err) };
            } catch {
              return { code: null, out: "", timedOut: false };
            }
          },
        }
      : {}),
    ...ctx.checkWith,
  };
}

/** A file's contents, read through the descriptor that was checked: inside
 *  the walls, the open file must be the very file now at the path the rules
 *  allow (same device and inode), so a path swapped between the check and
 *  the open is refused, not read. Without walls the file is opened once,
 *  and the caller's canReadOpened is asked about that descriptor before a
 *  byte of it is used (FOL-504). A string is the refusal. */
export async function readChecked(ctx: ToolContext, file: string, max?: number): Promise<Buffer | string> {
  if (!ctx.sandbox) {
    // Nothing bounds the read and nothing is asked of it: read as it always was, blocking, so a FIFO waits
    // for its writer instead of giving EOF or EAGAIN at once (Codex).
    if (max === undefined && !ctx.canReadOpened) return fs.readFileSync(file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      // Bounded (Symbols, FOL-297): the file as opened must be a regular file, and no more than `max` is read of it,
      // so a path swapped for a device or a pipe is never streamed into memory.
      if (max !== undefined && !st.isFile()) return `${file} is not a regular file`;
      if (ctx.canReadOpened && !ctx.canReadOpened(file, { dev: st.dev, ino: st.ino, nlink: st.nlink }, {})) return refusedOpened(file);
      if (max === undefined) return fs.readFileSync(fd);
      const buf = Buffer.alloc(max);
      let n = 0;
      for (;;) {
        const got = fs.readSync(fd, buf, n, max - n, null);
        if (got <= 0) break;
        n += got;
        if (n >= max) break;
      }
      return buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  }
  // With the caller's rule, the read inside the walls says which file it read: a node program opens it once and
  // reports that descriptor's identity before its bytes, so the rule is asked of the file the bytes came from, not
  // of whatever is at the path afterwards (FOL-504, Codex).
  if (ctx.canReadOpened) {
    // A bound that is no number would cross as null, which means "all of it" (Codex): refused, never unbounded.
    if (max !== undefined && !(Number.isFinite(max) && max >= 0)) return `${file} could not be read: the most to read must be a number`;
    const r = await runInside(ctx, `exec ${shq(process.execPath)} --input-type=commonjs -e ${shq(READ_CHILD)}`, JSON.stringify({ file, max: max === undefined ? null : Math.floor(max) }));
    if (r.code !== 0) return `${file} could not be read: ${r.err || "the sandbox refused it"}`;
    const nl = r.out.indexOf(10);
    let id: { dev: string; ino: string; nlink: string };
    try {
      id = JSON.parse(r.out.subarray(0, nl).toString("utf8")) as { dev: string; ino: string; nlink: string };
    } catch {
      return `${file} could not be read: the sandbox gave no readable answer`;
    }
    if (nl < 0 || !ctx.canReadOpened(file, { dev: BigInt(id.dev), ino: BigInt(id.ino), nlink: BigInt(id.nlink) }, {})) return refusedOpened(file);
    return r.out.subarray(nl + 1);
  }
  // Inside the walls the read itself runs there (cat), so the OS holds it
  // however the path changes between a check and the read; `max` bounds it (head -c).
  const r = await runInside(ctx, max === undefined ? `exec /bin/cat -- ${shq(file)}` : `exec /usr/bin/head -c ${Math.floor(max)} -- ${shq(file)}`, "");
  if (r.code !== 0) return `${file} could not be read: ${r.err || "the sandbox refused it"}`;
  return r.out;
}

// The read half of readChecked inside the walls when the caller has a rule for what was opened: one open, its
// identity as one JSON line, then its bytes (at most `max`). A bounded read refuses what is not a regular file,
// as the read outside the walls does.
const READ_CHILD = `
const fs = require("node:fs");
try {
  const w = JSON.parse(fs.readFileSync(0, "utf8"));
  const fd = fs.openSync(w.file, fs.constants.O_RDONLY | (w.max !== null ? (fs.constants.O_NONBLOCK || 0) : 0));
  const st = fs.fstatSync(fd, { bigint: true });
  if (w.max !== null && !st.isFile()) { process.stderr.write(w.file + " is not a regular file\\n"); process.exit(3); }
  let body;
  if (w.max === null) body = fs.readFileSync(fd);
  else {
    const buf = Buffer.alloc(w.max);
    let n = 0;
    for (;;) { const got = fs.readSync(fd, buf, n, w.max - n, null); if (got <= 0) break; n += got; if (n >= w.max) break; }
    body = buf.subarray(0, n);
  }
  process.stdout.write(JSON.stringify({ dev: String(st.dev), ino: String(st.ino), nlink: String(st.nlink) }) + "\\n");
  process.stdout.write(body);
} catch (e) {
  // The cause as the last line of stderr, which is what runInside keeps (Codex): not Node's version banner.
  process.stderr.write(String((e && (e.code || e.message)) || e) + "\\n");
  process.exit(2);
}
`;

function refusedOpened(file: string): string {
  return `${file} may not be read: it is refused by the caller`;
}

/** Run a short helper inside the walls with nothing of the step's
 *  environment: its stdout as bytes, the last line of its stderr. */
async function runInside(ctx: ToolContext, script: string, input: string | Buffer, ms = 60_000, maxOutput = Infinity): Promise<{ code: number | null; out: Buffer; err: string }> {
  // A plain PATH inside for the helper's own commands (mkdir, mv…): what
  // they reach is the walls' business, not the PATH's.
  const base = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  const { line, env } = await ctx.sandbox!.launch(script, base);
  return runHelper(ctx, LAUNCHER, ["-c", line], env as NodeJS.ProcessEnv, input, ms, maxOutput);
}

function runHelper(ctx: ToolContext, program: string, args: string[], env: NodeJS.ProcessEnv, input: string | Buffer,
  ms: number, maxOutput: number): Promise<{ code: number | null; out: Buffer; err: string }> {
  if (ctx.signal.aborted) return Promise.resolve({ code: null, out: Buffer.alloc(0), err: "stopped" });
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd: ctx.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const chunks: Buffer[] = [];
    let err = "";
    let done = false;
    const end = (code: number | null, why?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", stop);
      resolve({ code, out: Buffer.concat(chunks), err: why ?? (err.trim().split("\n").pop() || (code === 0 ? "" : `exit ${code}`)) });
    };
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
    };
    const stop = () => {
      kill();
      end(null, "stopped");
    };
    const timer = setTimeout(() => {
      kill();
      end(null, `ran past ${ms / 1000} s`);
    }, ms);
    ctx.signal.addEventListener("abort", stop, { once: true });
    let bytes = 0;
    child.stdout!.on("data", (c: Buffer) => {
      if ((bytes += c.length) <= maxOutput) chunks.push(c);
      else {
        kill();
        end(null, "too much extracted text, request fewer pages");
      }
    });
    child.stderr!.on("data", (c: Buffer) => {
      if (err.length < 4000) err += c.toString("utf8");
    });
    child.on("error", (e) => end(null, e.message));
    child.on("close", (code) => end(code));
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(input, "utf8");
  });
}

/** The sandbox's answer for a path, as a tool's refusal — null when allowed. */
function walled(ctx: ToolContext, file: string, write: boolean): ToolOutcome | null {
  if (!ctx.sandbox) return null;
  if (write ? ctx.sandbox.canWrite(file) : ctx.sandbox.canRead(file)) return null;
  return fail(
    write
      ? `${file} is outside what this session may write (the project folder and its temp folder; never git hooks or config, never credentials)`
      : `${file} holds credentials this session may not read`,
  );
}

/** Kept until the session ends, so what a command left running ends with it. Not on Windows once the shell has ended:
 *  its id may be another program's by then (endShell). */
function keepGroup(ctx: ToolContext, child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  ctx.groups.add(pid);
  // Set either way: an id the system gives out again is this command's now.
  if (ctx.sandbox) ctx.walledGroups?.add(pid);
  else ctx.walledGroups?.delete(pid);
  if (process.platform === "win32") child.once("exit", () => (ctx.groups.delete(pid), ctx.walledGroups?.delete(pid)));
}

/** End everything the session's commands started and left running. */
export function killGroups(ctx: ToolContext): void {
  endGroups(ctx.groups);
  ctx.walledGroups?.clear();
}

/** End what they left running inside the walls, whose rules changed. */
export function killWalledGroups(ctx: ToolContext): void {
  const walled = [...(ctx.walledGroups ?? [])].filter((g) => ctx.groups.delete(g));
  ctx.walledGroups?.clear();
  endGroups(new Set(walled));
}

function endGroups(groups: Set<number>): void {
  for (const pgid of groups) {
    if (process.platform === "win32") {
      endWindowsTree(pgid);
      continue;
    }
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // the group is already gone
    }
  }
  groups.clear();
}

export interface ToolOutcome {
  text: string;
  isError?: boolean;
  /** When the tool returned images (an MCP server's screenshot): its text and
   *  images in their order, sent to the model so. `text` is still the whole
   *  text, for the record and the hooks. */
  parts?: ({ type: "text"; text: string } | { type: "image"; data: string; mediaType: string })[];
}

export interface EngineTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  /** Changes nothing: several in one turn may run side by side. */
  readOnly: boolean;
  /** Not read-only, but several in one turn may still run side by side (a host's sub-agent, each its own conversation). */
  sideBySide?: boolean;
  run: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>;
}

/** The most one tool result puts into the conversation, in characters. */
export const RESULT_CAP = 30_000;
const READ_LINES = 2000;
const READ_LINE_CHARS = 2000;
const SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const WALK_FILES = 20_000;
const GLOB_RESULTS = 200;
const GREP_RESULTS = 250;
/** How long one Grep may match for. A pattern the model wrote can take
 *  exponential time on the wrong text (`(a+)+$`); the matching runs in a
 *  worker thread that is ended at this limit or when the step is stopped,
 *  so it never freezes the process that runs the loop. */
export const GREP_MS = 30_000;
export const BASH_DEFAULT_MS = 120_000;
export const BASH_MAX_MS = 600_000;
const KILL_GRACE_MS = 2000;
/** Never searched: version control and installed dependencies. */
const SKIP_DIRS = new Set([".git", "node_modules"]);

const fail = (text: string): ToolOutcome => ({ text, isError: true });

/** Head and tail of a long text, with the cut said in the middle. */
export function capped(text: string, cap = RESULT_CAP): string {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.6);
  const tail = cap - head;
  return `${text.slice(0, head)}\n\n[… ${text.length - cap} characters cut …]\n\n${text.slice(text.length - tail)}`;
}

function str(input: Record<string, unknown>, key: string): string | null {
  const v = input[key];
  return typeof v === "string" ? v : null;
}

/** The file a path names, with links followed: what is read, checked for
 *  staleness and replaced is then one and the same file. A rename over the
 *  path as given would replace a link with a copy and leave its target as
 *  it was. For a file that does not exist yet, its folder is resolved. */
function abs(ctx: ToolContext, p: string): string {
  const given = path.resolve(ctx.cwd, p);
  try {
    return fs.realpathSync(given);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(given)), path.basename(given));
    } catch {
      return given;
    }
  }
}

function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

/** Write a file inside the walls: a small shell helper run there makes the
 *  folders, writes a temp file and renames it into place, so the OS holds
 *  the write wherever a path has been swapped meanwhile. */
async function writeInside(file: string, content: string, ctx: ToolContext): Promise<void> {
  // Folders, a temp file and the rename all happen inside the walls.
  let mode = "";
  try {
    mode = (fs.statSync(file).mode & 0o7777).toString(8);
  } catch {
    // a new file takes the default mode
  }
  const d = shq(path.dirname(file));
  const script =
    `mkdir -p -- ${d} && t=$(mktemp ${shq(path.join(path.dirname(file), `.${path.basename(file)}.XXXXXXXX`))}) || exit 1\n` +
    `if cat > "$t"${mode ? ` && chmod ${mode} "$t"` : ""} && mv -f -- "$t" ${shq(file)}; then exit 0; fi\n` +
    `rm -f -- "$t"; exit 1`;
  const r = await runInside(ctx, script, content);
  if (r.code !== 0) throw new Error(r.err || `the sandbox refused the write`);
}

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

function writeWhole(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode: number | undefined;
  try {
    mode = fs.statSync(file).mode;
  } catch {
    // a new file takes the default mode
  }
  // A name nobody can have planted (random), created only if it is not
  // there (wx): a link left at a guessable name cannot redirect the write.
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Why an existing file may not be written yet, or null when it may. */
function staleReason(ctx: ToolContext, file: string): string | null {
  let mtime: number;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return null; // no such file: nothing to be stale against
  }
  const seen = ctx.reads.get(file);
  if (seen === undefined) return `${file} exists and has not been read in this session — Read it first, then change it`;
  if (seen !== mtime) {
    // The time moved: the bytes may not have (a shell command wrote the same text back, FOL-377). Only the bytes
    // Read showed count; a file this session wrote itself has no hash and keeps the time rule.
    const was = ctx.readHashes?.get(file);
    if (was !== undefined) {
      try {
        if (contentHash(fs.readFileSync(file)) === was) {
          ctx.reads.set(file, mtime);
          return null;
        }
      } catch {
        /* unreadable now: stale */
      }
    }
    return `${file} changed on disk since it was read${was !== undefined ? " (its text differs now — a shell command or another program changed it)" : ""} — Read it again, then change it`;
  }
  return null;
}

const contentHash = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** The largest image Read shows a model: the providers take about 5 MB of base64 (FOL-295). */
export const READ_IMAGE_BYTES = Math.floor(3.75 * 1024 * 1024);

/** An image a model can be shown, by its first bytes — never by its name. */
export function imageMediaType(buf: Buffer): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** An image's width and height from its header, or null when it cannot be read (FOL-295). */
export function imageDimensions(b: Buffer): { w: number; h: number } | null {
  const t = imageMediaType(b);
  if (t === "image/png" && b.length >= 24 && b.subarray(12, 16).toString("latin1") === "IHDR") return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (t === "image/gif" && b.length >= 10) return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
  if (t === "image/webp" && b.length >= 30) {
    const kind = b.subarray(12, 16).toString("latin1");
    if (kind === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
    if (kind === "VP8 ") return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") {
      const v = b.readUInt32LE(21);
      return { w: 1 + (v & 0x3fff), h: 1 + ((v >> 14) & 0x3fff) };
    }
    return null;
  }
  if (t === "image/jpeg") {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

/** The first bytes of a file, without reading all of it: inside the walls, there. Through readChecked, with or
 *  without walls, so the caller's canReadOpened is asked before these bytes are used too (FOL-504); a string is
 *  its refusal, for the caller to pass on. Null: it could not be read here, and the whole read will say why. */
async function headOf(ctx: ToolContext, file: string, n: number): Promise<Buffer | string | null> {
  try {
    const got = await readChecked(ctx, file, n);
    if (typeof got !== "string") return got;
    return got === refusedOpened(file) ? got : null;
  } catch {
    return null;
  }
}

/** Staging writes extracted text beside an input. Only form feeds identify
 *  pages reliably. Otherwise give Poppler the already checked bytes on stdin. */
async function pdfText(ctx: ToolContext, file: string, bytes: Buffer, pages: unknown): Promise<ToolOutcome> {
  const range = typeof pages === "string" ? /^(\d+)(?:-(\d+))?$/.exec(pages.trim()) : null;
  const first = Number(range?.[1]), last = Number(range?.[2] ?? first);
  if (!range || first < 1 || last < first || last > 2147483647 || last - first >= 20)
    return fail('Use a PDF page or range such as "3" or "1-5", starting at 1, maximum 20 pages per request');
  const side = file + ".txt";
  let selected: string[] = [];
  if ((!ctx.readable || ctx.readable(side)) && !walled(ctx, side, false)) {
    try {
      const st = fs.lstatSync(side);
      if (st.isFile() && st.size <= INPUT_TEXT_LIMITS.fileBytes && st.mtimeMs >= fs.statSync(file).mtimeMs) {
        const text = await readChecked(ctx, side, st.size + 1);
        if (Buffer.isBuffer(text) && text.length === st.size && text.includes(12) && !looksBinary(text))
          selected = text.toString().replace(/\f[ \r\n]*$/, "").split("\f").slice(first - 1, last);
      }
    } catch { /* no staged text */ }
  }
  if (!selected.length) {
    const bin = ["/usr/bin/pdftotext", "/opt/homebrew/bin/pdftotext", "/usr/local/bin/pdftotext"].find(f => fs.existsSync(f));
    if (!bin) return fail("PDF page extraction needs pdftotext (Poppler) or staged text with page breaks");
    const args = ["-enc", "UTF-8", "-f", String(first), "-l", String(last), "-", "-"];
    const maxOutput = 8 * 1024 * 1024;
    const result = ctx.sandbox
      ? await runInside(ctx, `exec ${bin} ${args.join(" ")}`, bytes, 30_000, maxOutput)
      : await runHelper(ctx, bin, args, {} as NodeJS.ProcessEnv, bytes, 30_000, maxOutput);
    if (result.code !== 0) return fail(`Cannot read PDF pages: ${result.err}`);
    selected = result.out.toString().replace(/\f$/, "").split("\f");
  }
  const text = selected.map((part, i) => `[Page ${first + i}]\n${part.trim() || "(no extractable text)"}`).join("\n\n");
  return { text: capped(text) };
}

const read: EngineTool = {
  name: "Read",
  description:
    "Read a text file or select PDF pages. Returns its lines numbered as `<line>\\t<text>`. " +
    "An image (PNG, JPEG, GIF, WebP — a screenshot, a design, a chart) is shown to you as the image, where the model takes images. " +
    `By default, at most ${READ_LINES} lines per call: pass offset (first line, from 1) and limit for the rest of a long file. ` +
    "Read before overwriting an existing file with Write.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: { type: "string", description: "The absolute path to the file to read" },
      offset: { type: "number", description: "Line number to start from (1-based). Only provide for files too large to read at once." },
      limit: { type: "number", description: "Number of lines to read. Only provide for files too large to read at once." },
      pages: { type: "string", description: 'Page range for PDF files only, e.g. "1-5", "3", "10-20". Maximum 20 pages per request.' },
      allow_large: { type: "boolean", description: "Read a text file or line range over the usual limits, up to what fits in context. Use only when you need all of it or the user requested it. Otherwise search or use offset and limit." },
    },
    required: ["file_path"],
  },
  readOnly: true,
  async run(input, ctx) {
    const given = str(input, "file_path");
    if (!given) return fail("Read needs file_path");
    const file = abs(ctx, given);
    const no = walled(ctx, file, false);
    if (no) return no;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(/*turbopackIgnore: true*/ file);
    } catch {
      return fail(`${file} does not exist`);
    }
    if (stat.isDirectory()) return fail(`${file} is a directory — use Glob to list files`);
    // A large image is told from its first bytes, before the whole file is read (Codex).
    if (stat.size > READ_IMAGE_BYTES) {
      const head = await headOf(ctx, file, 16);
      if (typeof head === "string") return fail(head);
      if (head && imageMediaType(head)) return fail(`${file} is a ${Math.round(stat.size / 1024)} KB image — larger than a model is shown (3.75 MB); make a smaller copy (sips -Z 1600 on a Mac, convert -resize 1600x1600 elsewhere) and Read that`);
    }
    const buf = await readChecked(ctx, file);
    if (typeof buf === "string") return fail(buf);
    if (sniff(buf) === "pdf") {
      const result = await pdfText(ctx, file, buf, input.pages === undefined ? "1-20" : input.pages);
      if (!result.isError) {
        ctx.reads.set(file, stat.mtimeMs);
        ctx.readHashes?.delete(file);
      }
      return result;
    }
    if (input.pages !== undefined) return fail("pages applies only to PDF files");
    // An image, shown as one (FOL-295): screenshots and designs for models that take images.
    const image = imageMediaType(buf);
    if (image) {
      const size = `${Math.max(1, Math.round(buf.length / 1024))} KB`;
      if (buf.length > READ_IMAGE_BYTES) return fail(`${file} is a ${size} image — larger than a model is shown (3.75 MB); make a smaller copy (sips -Z 1600 on a Mac, convert -resize 1600x1600 elsewhere) and Read that`);
      // An image whose size cannot be read, or too large a side, would fail the next model call (Codex).
      const dim = imageDimensions(buf);
      if (!dim || !dim.w || !dim.h) return fail(`${file} looks like an image but its header cannot be read — it may be damaged; not shown`);
      if (Math.max(dim.w, dim.h) > 8000) return fail(`${file} is ${dim.w}×${dim.h} px — larger than a model is shown (8000 px a side); make a smaller copy and Read that`);
      ctx.reads.set(file, stat.mtimeMs);
      ctx.readHashes?.delete(file);
      const said = `${file}: ${image.slice(6).toUpperCase()} image, ${dim.w}×${dim.h} px, ${size}`;
      return { text: said, parts: [{ type: "text", text: said }, { type: "image", data: buf.toString("base64"), mediaType: image }] };
    }
    if (looksBinary(buf)) return fail(`${file} is not a text file`);
    const large = input.allow_large === true;
    const cap = large ? (ctx.largeReadChars ?? 4 * RESULT_CAP) : RESULT_CAP;
    if (cap < 128) return fail("Too little context remains for a large read. Use offset and limit.");
    ctx.reads.set(file, stat.mtimeMs);
    (ctx.readHashes ??= new Map()).set(file, contentHash(buf));
    const text = buf.toString("utf8");
    if (!text.length) return { text: "(the file is empty)" };
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const offset = Math.max(1, Number.isInteger(input.offset) ? (input.offset as number) : 1);
    const maxLines = large ? lines.length : READ_LINES;
    const limit = Math.max(1, Math.min(maxLines, Number.isInteger(input.limit) ? (input.limit as number) : maxLines));
    if (offset > lines.length) return fail(`${file} has ${lines.length} lines; offset ${offset} is past the end`);
    const count = Math.min(limit, lines.length - offset + 1);
    // Whole lines up to the result's limit, never a cut in the middle: the
    // note's "pass offset" then names the first line not shown, exactly.
    const shown: string[] = [];
    let size = 0;
    for (let i = 0; i < count; i++) {
      const l = lines[offset - 1 + i];
      const row = `${offset + i}\t${!large && l.length > READ_LINE_CHARS ? `${l.slice(0, READ_LINE_CHARS)} [… line cut]` : l}`;
      if (shown.length && size + row.length + 1 > cap) break;
      shown.push(row);
      size += row.length + 1;
    }
    const last = offset - 1 + shown.length;
    const more = last < lines.length ? `\n\n[lines ${offset}–${last} of ${lines.length}; pass offset: ${last + 1} for more]` : "";
    return { text: capped(shown.join("\n"), cap) + more };
  },
};

const write: EngineTool = {
  name: "Write",
  description:
    "Write a whole file, creating it and its folders if needed. Replaces what is there: an existing file must have been Read first. " +
    "To change part of a file, use Edit. Syntax errors are warnings.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      file_path: { type: "string", description: "The file, absolute or relative to the working directory" },
      content: { type: "string", description: "The file's whole new content" },
    },
    required: ["file_path", "content"],
  },
  readOnly: false,
  async run(input, ctx) {
    const given = str(input, "file_path");
    const content = str(input, "content");
    if (!given || content === null) return fail("Write needs file_path and content");
    const file = abs(ctx, given);
    const no = walled(ctx, file, true);
    if (no) return no;
    try {
      if (fs.statSync(/*turbopackIgnore: true*/ file).isDirectory()) return fail(`${file} is a directory`);
    } catch {
      // new file
    }
    const stale = staleReason(ctx, file);
    if (stale) return fail(stale);
    const existed = fs.existsSync(/*turbopackIgnore: true*/ file);
    let note: string | null = null;
    if (checkerFor(file)) {
      // What is there, read only if the new content does not parse, and only up to the size checked (Codex).
      const beforeOf = async (): Promise<string | null | { unreadable: true }> => {
        if (!existed) return null;
        const no = { unreadable: true as const };
        if (!ctx.sandbox) return readBounded(file) ?? no;
        // Inside the walls the read runs there, and stops past the cap whatever the file has become.
        const r = await runInside(ctx, `exec /usr/bin/head -c ${CHECK_MAX_BYTES + 1} -- ${shq(file)}`, "", CHECK_MS_WALLED);
        return r.code !== 0 || r.out.length > CHECK_MAX_BYTES ? no : r.out.toString("utf8");
      };
      const g = await guardChange(file, beforeOf, content, checkOptions(ctx), checkMs(ctx));
      note = g.note;
      // While it was checked: stopped, or the file came, went or changed — nothing is written (Codex).
      if (ctx.signal.aborted) return fail(`${file} was not written: the agent was stopped`);
      if (fs.existsSync(/*turbopackIgnore: true*/ file) !== existed) return fail(`${file} was not written: it ${existed ? "was removed" : "appeared"} while the change was checked — Read it, then write again`);
      const again = staleReason(ctx, file);
      if (again) return fail(again);
    }
    try {
      if (ctx.sandbox) await writeInside(file, content, ctx);
      else writeWhole(file, content);
    } catch (err) {
      return fail(`${file} was not written: ${err instanceof Error ? err.message : String(err)}`);
    }
    ctx.reads.set(file, fs.statSync(/*turbopackIgnore: true*/ file).mtimeMs);
    ctx.readHashes?.delete(file);
    return { text: `${existed ? "Wrote" : "Created"} ${file} (${content.length} characters)${note ? `\n${note}` : ""}` };
  },
};

/** How many times `needle` occurs in `hay`, without overlap. */
export function occurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) n++;
  return n;
}

/** Exactly one place `needle` starts in `hay`, overlaps counted ("aa" is in "aaa" twice): what lets an Edit of a
 *  file never Read stand on its quoted text (Codex review, 4 Dec 2026). */
export function onceExactly(hay: string, needle: string): boolean {
  if (!needle) return false;
  const at = hay.indexOf(needle);
  return at >= 0 && hay.indexOf(needle, at + 1) < 0;
}

/** A file's mtime, or null when it is gone (a missing file is never fresh). */
function mtimeOf(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** Why a file an Edit matched without a Read may not be written now: it changed, or went, since it was matched. */
function changedSince(file: string, seenAt: number): string | null {
  const now = mtimeOf(file);
  if (now === null) return `${file} was removed`;
  return now === seenAt ? null : `${file} changed on disk since its text was matched — Read it, then change it`;
}

/** A file an Edit matches without a Read, read safely (Codex review r2): opened without blocking, the opened file
 *  checked to be a regular file (a path swapped for a FIFO between a check and the open is refused, never waited on),
 *  bounded, and a file gone or unreadable a refusal — never a throw. A string is the refusal. */
async function readUnread(ctx: ToolContext, file: string): Promise<Buffer | string> {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return `${file} is not a regular file`;
    const b = await readChecked(ctx, file, EDIT_TEXT_MAX + 1);
    if (typeof b === "string") return b;
    return b.length > EDIT_TEXT_MAX ? `${file} is larger than ${EDIT_TEXT_MAX / 1024 / 1024} MB — Read it, then change it` : b;
  } catch (err) {
    return `${file} could not be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`;
  }
}

/** At most this many replacements in one MultiEdit list (FOL-294). */
export const EDITS_MAX = 50;
/** The most text one file may become through an `edits` list: chained replace_all must not grow without bound (Codex). */
export const EDIT_TEXT_MAX = 16 * 1024 * 1024;

type Replacement = { old_string: string; new_string: string; replace_all?: boolean };

/** One file's replacements, worked out before anything is written: the new text, or why not. */
function applyEdits(file: string, before: string, list: Replacement[], strict = false): { after: string; count: number } | { problem: string } {
  let text = before;
  let count = 0;
  for (const [i, e] of list.entries()) {
    const at = `${file}, change ${i + 1}`;
    if (!e.old_string) return { problem: `${at}: old_string is empty` };
    if (e.old_string === e.new_string) return { problem: `${at}: old_string and new_string are the same` };
    const n = occurrences(text, e.old_string);
    if (n === 0) return { problem: `${at}: old_string was not found${i ? " (after the changes before it in this file)" : ""} — Read the file and copy the text exactly` };
    if (n > 1 && e.replace_all !== true) return { problem: `${at}: old_string occurs ${n} times — add surrounding lines so it matches once, or pass replace_all: true` };
    if (strict && e.replace_all !== true && !onceExactly(text, e.old_string)) return { problem: `${at}: old_string matches in more than one place (overlapping)` };
    const pos = text.indexOf(e.old_string);
    // Measured before it is built: n copies of new_string in place of old_string.
    const grows = (e.replace_all === true ? n : 1) * (e.new_string.length - e.old_string.length);
    if (text.length + grows > EDIT_TEXT_MAX) return { problem: `${at}: the file would grow past ${EDIT_TEXT_MAX / 1024 / 1024} MB` };
    text = e.replace_all === true ? text.split(e.old_string).join(e.new_string) : text.slice(0, pos) + e.new_string + text.slice(pos + e.old_string.length);
    count += e.replace_all === true ? n : 1;
  }
  return { after: text, count };
}

const multiEdit: EngineTool = {
  name: "MultiEdit",
  description: `Apply up to ${EDITS_MAX} exact replacements in one file in order. Each sees the preceding changes. If any fails, nothing is written. Syntax errors are warnings.`,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["file_path", "edits"],
    properties: {
      file_path: { type: "string" },
      edits: {
        type: "array", minItems: 1, maxItems: EDITS_MAX,
        items: {
          type: "object", additionalProperties: false,
          properties: {
            old_string: { type: "string" },
            new_string: { type: "string" },
            replace_all: { type: "boolean" },
          },
          required: ["old_string", "new_string"],
        },
      },
    },
  },
  readOnly: false,
  async run(input, ctx) {
    const given = str(input, "file_path");
    const raw = input.edits;
    if (!given || !Array.isArray(raw) || !raw.length) return fail("MultiEdit needs file_path and a nonempty edits list");
    if (raw.length > EDITS_MAX) return fail(`edits holds at most ${EDITS_MAX} changes — split it`);
    const list: Replacement[] = [];
    for (const [i, e] of raw.entries()) {
      if (!e || typeof e.old_string !== "string" || typeof e.new_string !== "string" || e.file_path !== undefined)
        return fail(`edits[${i}] needs old_string and new_string; give file_path once at the top level`);
      list.push({ old_string: e.old_string, new_string: e.new_string, replace_all: e.replace_all === true });
    }
    return editFile(abs(ctx, given), ctx, list, true);
  },
};

const edit: EngineTool = {
  name: "Edit",
  description:
    "Replace exact text in a file. Read it first unless you have its exact text already. Include whitespace and line breaks. " +
    "Match once or pass replace_all. Syntax errors are warnings. For multiple changes in one file, find MultiEdit with tool_search.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["file_path", "old_string", "new_string"],
    properties: {
      file_path: { type: "string", description: "The file, absolute or relative to the working directory" },
      old_string: { type: "string", description: "The exact text to replace" },
      new_string: { type: "string", description: "What replaces it" },
      replace_all: { type: "boolean", description: "Replace every occurrence (default false)" },
    },
  },
  readOnly: false,
  async run(input, ctx) {
    const given = str(input, "file_path");
    const from = str(input, "old_string");
    const to = str(input, "new_string");
    if (!given || from === null || to === null) return fail("Edit needs file_path, old_string and new_string");
    if (input.edits !== undefined) return fail("Use MultiEdit for a list of edits");
    return editFile(abs(ctx, given), ctx, [{ old_string: from, new_string: to, replace_all: input.replace_all === true }], false);
  },
};

async function editFile(file: string, ctx: ToolContext, list: Replacement[], batch: boolean): Promise<ToolOutcome> {
  const { old_string: from, new_string: to, replace_all: all } = list[0];
  const no = walled(ctx, file, true);
  if (no) return no;
  if (!fs.existsSync(file)) return fail(`${file} does not exist — use Write to create it`);
  if (fs.statSync(file).isDirectory()) return fail(`${file} is a directory`);
  // Never Read, but the text to replace is quoted exactly (the model saw the file another way, as `cat` in a
  // command — measured 4 Dec 2026: the first Edit of a task refused for it, a Read and a whole round trip more):
  // the edit stands on that text, once. Not found or not once, the old refusal. Changed since a Read: refused.
  const unread = ctx.reads.get(file) === undefined;
  const stale = unread ? null : staleReason(ctx, file);
  if (stale) return fail(stale);
  if (!from) return fail("old_string is empty — give the exact text to replace, or use Write for a whole file");
  if (from === to) return fail("old_string and new_string are the same — nothing to change");
  const seenAt = mtimeOf(file);
  if (seenAt === null) return fail(`${file} was removed`);
  const buf = unread ? await readUnread(ctx, file) : await readChecked(ctx, file);
  if (typeof buf === "string") return fail(buf);
  if (looksBinary(buf)) return fail(`${file} is not a text file`);
  const before = buf.toString("utf8");
  let count: number;
  let after: string;
  if (batch) {
    const result = applyEdits(file, before, list, unread);
    if (unread && ("problem" in result || changedSince(file, seenAt))) return fail(`nothing was changed: ${file} exists and has not been read in this session — Read it first, then change it`);
    if ("problem" in result) return fail(`nothing was changed: ${result.problem}`);
    ({ count, after } = result);
  } else {
    count = occurrences(before, from);
    // Counted as read only once written (Codex review: a refused Edit must not let a later Write through).
    if (unread && (count === 0 || (!all && !onceExactly(before, from)) || changedSince(file, seenAt)))
      return fail(`${file} exists and has not been read in this session — Read it first, then change it`);
    if (count === 0) {
      const hint = before.includes("\r\n") && !from.includes("\r\n") && occurrences(before.replace(/\r\n/g, "\n"), from) > 0
        ? " The file uses CRLF line endings and old_string uses LF."
        : "";
      return fail(`old_string was not found in ${file} — nothing was changed.${hint} Read the file and copy the text exactly.`);
    }
    if (count > 1 && !all) {
      return fail(`old_string occurs ${count} times in ${file} — nothing was changed. Add surrounding lines so it matches once, or pass replace_all: true.`);
    }
    // split/join and slice, never String.replace: `$&` in new_string is text.
    const at = before.indexOf(from);
    after = all ? before.split(from).join(to) : before.slice(0, at) + to + before.slice(at + from.length);
  }
  let note: string | null = null;
  if (checkerFor(file)) {
    const g = await guardChange(file, before, after, checkOptions(ctx), checkMs(ctx));
    note = g.note;
    if (ctx.signal.aborted) return fail(`${file} was not changed: the agent was stopped`);
  }
  if (!fs.existsSync(file)) return fail(`${file} was not changed: it was removed while the change was checked`);
  const again = unread ? changedSince(file, seenAt) : staleReason(ctx, file);
  if (again) return fail(again);
  try {
    if (ctx.sandbox) await writeInside(file, after, ctx);
    else writeWhole(file, after);
  } catch (err) {
    return fail(`${file} was not changed: ${err instanceof Error ? err.message : String(err)}`);
  }
  ctx.reads.set(file, fs.statSync(file).mtimeMs);
  ctx.readHashes?.delete(file);
  return { text: `Edited ${file} (${count} replacement${count === 1 ? "" : "s"})${note ? `\n${note}` : ""}` };
}

/** A glob as a regular expression over a `/`-separated relative path:
 *  `**` any folders, `*` within one name, `?` one character, `{a,b}`. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:[^/]+/)*";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) re += "\\{";
      else {
        re += `(?:${glob.slice(i + 1, end).split(",").map((s) => s.replace(/[.+^$()|[\]\\*?]/g, "\\$&")).join("|")})`;
        i = end;
      }
    } else re += /[.+^$()|[\]\\}]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${re}$`);
}

/** The most folders one walk opens: a tree of empty folders is bounded too. */
const WALK_DIRS = 20_000;
/** The most alternatives a glob's braces may expand to. */
export const GLOB_ALTERNATIVES = 64;

type GlobToken = { t: "lit"; c: string } | { t: "one" } | { t: "star" } | { t: "any" } | { t: "dirs" };

/** `{a,b}` expanded, as globToRegExp reads braces: no nesting, the inside literal. */
function expandBraces(glob: string): string[] | null {
  const i = glob.indexOf("{");
  if (i < 0) return [glob];
  const end = glob.indexOf("}", i);
  if (end < 0) return [glob];
  const rest = expandBraces(glob.slice(end + 1));
  if (!rest) return null;
  const out: string[] = [];
  for (const alt of glob.slice(i + 1, end).split(",")) {
    for (const r of rest) {
      out.push(`${glob.slice(0, i)}\u0000${alt}\u0000${r}`);
      if (out.length > GLOB_ALTERNATIVES) return null;
    }
  }
  return out;
}

function globTokens(glob: string): GlobToken[] {
  const out: GlobToken[] = [];
  let literal = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    // \u0000 brackets a brace's alternative: its characters are literal.
    if (c === "\u0000") {
      literal = !literal;
      continue;
    }
    if (literal) out.push({ t: "lit", c });
    else if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out.push({ t: "dirs" });
        } else out.push({ t: "any" });
      } else out.push({ t: "star" });
    } else if (c === "?") out.push({ t: "one" });
    else out.push({ t: "lit", c });
  }
  return out;
}

/** Whether `text` matches the tokens: a table over tokens × positions, so
 *  the time is bounded by their product whatever the pattern (Codex: a
 *  backtracking regular expression is not). */
function tokensMatch(tokens: GlobToken[], text: string): boolean {
  const n = text.length;
  let cur = new Uint8Array(n + 1);
  cur[0] = 1;
  for (const tok of tokens) {
    const next = new Uint8Array(n + 1);
    if (tok.t === "lit") {
      for (let j = 0; j < n; j++) if (cur[j] && text[j] === tok.c) next[j + 1] = 1;
    } else if (tok.t === "one") {
      for (let j = 0; j < n; j++) if (cur[j] && text[j] !== "/") next[j + 1] = 1;
    } else if (tok.t === "star" || tok.t === "any") {
      for (let j = 0; j <= n; j++) {
        // `**` stops at a line break as the `.*` it was always read as does.
        if (cur[j] || (j > 0 && next[j - 1] && (tok.t === "any" ? !/[\n\r\u2028\u2029]/.test(text[j - 1]!) : text[j - 1] !== "/"))) next[j] = 1;
      }
    } else {
      // Zero or more whole folders: `name/` repeated, each name non-empty.
      for (let j = 0; j <= n; j++) {
        if (cur[j]) next[j] = 1;
        if (!next[j]) continue;
        const slash = text.indexOf("/", j);
        if (slash > j) next[slash + 1] = 1;
      }
    }
    cur = next;
  }
  return cur[n] === 1;
}

/** A glob as a test over a `/`-separated relative path — the same language
 *  as globToRegExp, matched in bounded time. Throws when its braces expand
 *  past GLOB_ALTERNATIVES. */
export function globMatcher(glob: string): (text: string) => boolean {
  const alts = expandBraces(glob);
  if (!alts) throw new Error(`the glob's braces make more than ${GLOB_ALTERNATIVES} patterns — name fewer`);
  const compiled = alts.map(globTokens);
  return (text) => compiled.some((t) => tokensMatch(t, text));
}

/** Why a glob is refused, or null. */
export function globProblem(glob: string): string | null {
  return expandBraces(glob) ? null : `the glob's braces make more than ${GLOB_ALTERNATIVES} patterns — name fewer`;
}

type WalkOptions = {
  root: string;
  boundary?: string;
  prefix?: string[];
  maxDepth?: number;
  skip: string[];
  maxDirs: number;
  maxFiles: number;
};
type Listing = { files: string[]; cut: boolean };

// Self-contained so the sandbox runs the same traversal inside its walls.
// Keep logical paths for matching. Only ancestors count as cycles, since
// two different aliases of the same directory can match different globs.
function walk(w: WalkOptions): Listing {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  type Dir = { rel: string; real: string; depth: number; parent?: Dir };
  const files: string[] = [];
  const stack: Dir[] = [{ rel: "", real: w.root, depth: 0 }];
  let dirs = 0;
  while (stack.length) {
    if (++dirs > w.maxDirs) return { files, cut: true };
    const dir = stack.pop()!;
    // Descend only through literal components, keeping the same link and cycle checks.
    const fixed = w.prefix?.[dir.depth];
    if (fixed === ".." || fixed === "" || fixed?.includes(path.sep)) continue;
    let entries;
    try {
      entries = fixed === undefined
        ? fs.readdirSync(dir.real, { withFileTypes: true })
        : [{ name: fixed, stat: fs.lstatSync(path.join(dir.real, fixed)) }];
    } catch {
      continue;
    }
    next: for (const entry of entries) {
      const rel = dir.rel ? dir.rel + "/" + entry.name : entry.name;
      let real = path.join(dir.real, entry.name);
      let kind: fs.Dirent | fs.Stats = "stat" in entry ? entry.stat : entry;
      if (kind.isSymbolicLink()) {
        if (!w.boundary) continue; // Grep never follows links during a walk.
        try {
          real = fs.realpathSync(real);
          const relative = path.relative(w.boundary, real);
          if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
          kind = fs.statSync(real);
        } catch {
          continue;
        }
      }
      if (kind.isDirectory()) {
        if (dir.depth + 1 === w.maxDepth || w.skip.includes(entry.name)) continue;
        for (let ancestor: Dir | undefined = dir; ancestor; ancestor = ancestor.parent) {
          if (ancestor.real === real) continue next;
        }
        stack.push({ rel, real, depth: dir.depth + 1, parent: dir });
      } else if (kind.isFile()) {
        files.push(rel);
        if (files.length >= w.maxFiles) return { files, cut: true };
      }
    }
  }
  return { files, cut: false };
}

const WALK_CHILD = `
const w = JSON.parse(process.getBuiltinModule("node:fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify((${walk.toString()})(w)));
`;

async function walkAny(root: string, ctx: ToolContext, pattern?: string): Promise<Listing | ToolOutcome> {
  const options: WalkOptions = {
    root, skip: [...SKIP_DIRS], maxDirs: WALK_DIRS, maxFiles: WALK_FILES,
  };
  if (pattern !== undefined) {
    const parts = pattern.split("/");
    const wild = parts.findIndex(part => /[*?{]/.test(part));
    options.prefix = wild < 0 ? parts : parts.slice(0, wild);
    if (wild < 0 || (wild === parts.length - 1 && !parts[wild].includes("**"))) options.maxDepth = parts.length;
    const workspace = fs.realpathSync(ctx.workspaceRoot ?? ctx.cwd);
    options.boundary = isWithin(workspace, root) ? workspace : root;
  }
  if (!ctx.sandbox) return walk(options);
  const r = await runInside(ctx, `exec ${shq(process.execPath)} -e ${shq(WALK_CHILD)}`, JSON.stringify(options));
  if (r.code !== 0) return fail(`the folder could not be listed: ${r.err}`);
  let got: Listing;
  try {
    got = JSON.parse(r.out.toString("utf8")) as Listing;
  } catch {
    return fail("the folder listing gave no readable answer");
  }
  return { files: got.files.filter((rel) => ctx.sandbox!.canRead(path.join(root, rel))), cut: got.cut };
}

function searchRoot(input: Record<string, unknown>, ctx: ToolContext): { root: string } | ToolOutcome {
  const given = str(input, "path");
  const root = given ? abs(ctx, given) : ctx.cwd;
  const no = walled(ctx, root, false);
  if (no) return no;
  if (!fs.existsSync(root)) return fail(`${root} does not exist`);
  return { root: fs.realpathSync(root) };
}

const glob: EngineTool = {
  name: "Glob",
  description:
    "Find files by name pattern, such as `**/*.ts` or `src/**/*.test.js`. Patterns are relative to path. Use **/ to search at depth. Returns matching paths, newest first. " +
    "Skips .git and node_modules.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      pattern: { type: "string", description: "The glob, relative to path" },
      path: { type: "string", description: "The folder to search; the working directory when absent" },
    },
    required: ["pattern"],
  },
  readOnly: true,
  async run(input, ctx) {
    const pattern = str(input, "pattern");
    if (!pattern) return fail("Glob needs pattern");
    const tooWild = globProblem(pattern);
    if (tooWild) return fail(tooWild);
    // Direct engine calls can also use the step's physical project links.
    const alias = !str(input, "path") && /^(workspace|project)\//.exec(pattern);
    const relative = (alias ? pattern.slice(alias[0].length) : pattern).split("/").filter(part => part !== ".").join("/");
    const where = searchRoot(alias ? { path: ctx.workspaceRoot ?? alias[1] } : input, ctx);
    if ("text" in where) return where;
    const denied = walled(ctx, where.root, false);
    if (denied) return denied;
    const matches = globMatcher(relative);
    const listed = await walkAny(where.root, ctx, relative);
    if ("text" in listed) return listed;
    const { files, cut } = listed;
    const hits = files
      .filter(matches)
      .map((f) => {
        const full = path.join(where.root, f);
        let m = 0;
        try {
          m = fs.statSync(full).mtimeMs;
        } catch {
          // gone since the walk
        }
        return { full, m };
      })
      .sort((a, b) => b.m - a.m);
    if (!hits.length) return { text: `No files match ${pattern}${cut ? ` (search stopped at ${WALK_FILES} files)` : ""}` };
    const shown = hits.slice(0, GLOB_RESULTS).map((h) => h.full).join("\n");
    const more = hits.length > GLOB_RESULTS ? `\n\n[${hits.length - GLOB_RESULTS} more not shown — narrow the pattern]` : "";
    return { text: shown + more + (cut ? "\n\n[Search stopped at the traversal limit — narrow the path]" : "") };
  },
};

// The matching half of Grep, run in a worker thread (see GREP_MS). It reads
// each file itself and skips the large and the binary, as the tool always did.
const MATCH_WORKER = `
const { parentPort, workerData: w } = process.getBuiltinModule("node:worker_threads");
const fs = process.getBuiltinModule("node:fs");
const re = new RegExp(w.pattern, w.only && !w.flags.includes("g") ? w.flags + "g" : w.flags);
const out = [];
const from = [];
let total = 0;
const seen = {};
for (const full of w.files) {
  let buf;
  try {
    const fd = fs.openSync(full, "r");
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (Number(st.size) > w.maxBytes) continue;
      seen[full] = { id: st.dev + ":" + st.ino, dev: String(st.dev), ino: String(st.ino), nlink: String(st.nlink), n: 0 };
      buf = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    continue;
  }
  if (buf.subarray(0, 8192).includes(0)) continue;
  const text = buf.toString("utf8");
  const lines = text.split("\\n");
  if (lines.at(-1) === "") lines.pop();
  let inFile = 0;
  const emit = (i, part) => {
    seen[full].n++;
    if (total++ < (w.offset ?? 0) || out.length >= w.limit) return;
    from.push(full);
    if (w.mode === "files_with_matches") return out.push(full);
    if (w.mode === "count") return out.push(full + ":" + inFile);
    const sep = part !== undefined ? ":" : "-";
    const number = w.numbers === false ? "" : (i + 1) + sep;
    const row = part ?? lines[i];
    out.push(full + sep + number + (row.length > 500 ? row.slice(0, 500) + " [… line cut]" : row));
  };
  // Delay trailing context until the next match so a matching line is
  // never printed as context, even when the two windows overlap.
  let next = 0, after = 0;
  const contextUntil = end => {
    while (next < end) emit(next++);
  };
  const hit = (i, part) => {
    if (w.mode !== "content") return;
    if (i >= next) {
      contextUntil(Math.min(i, after));
      next = Math.max(next, i - (w.before ?? 0));
      contextUntil(i);
      next = i + 1;
    } else if (!w.only) return;
    emit(i, part);
    after = Math.min(lines.length, next + (w.after ?? 0));
  };
  if (w.multiline) {
    let line = 0, start = 0;
    for (const match of text.matchAll(re)) {
      if (w.only && !match[0]) continue;
      while (line < lines.length && start + lines[line].length < match.index) {
        start += lines[line++].length + 1;
      }
      if (line === lines.length) break;
      inFile++;
      const end = match.index + match[0].length;
      do {
        const boundary = start + lines[line].length;
        hit(line, w.only ? text.slice(Math.max(start, match.index), Math.min(boundary, end)) : lines[line]);
        if (boundary + 1 >= end || line + 1 >= lines.length) break;
        start = boundary + 1;
        line++;
      } while (true);
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      if (w.only) {
        for (const match of lines[i].matchAll(re)) {
          if (match[0]) hit(i, match[0]);
        }
      } else if (re.test(lines[i])) {
        inFile++;
        hit(i, lines[i]);
      }
    }
  }
  if (w.mode === "content") contextUntil(after);
  else if (inFile) emit(0);
}
parentPort.postMessage({ out, from, total, seen });
`;

type MatchJob = { pattern: string; flags: string; files: string[]; mode: string; limit: number; maxBytes: number;
  offset?: number; before?: number; after?: number; numbers?: boolean; multiline?: boolean; only?: boolean;
};
/** A file the search read: `id` is dev:ino, and dev, ino, nlink are the fstat of the descriptor read, as strings
 *  (they cross a worker or process boundary); `n` is what it added to the total. */
type MatchSeen = { id: string; dev: string; ino: string; nlink: string; n: number };
/** `from[i]` is the file `out[i]` came from, exactly (FOL-504: a row is never told its file by a prefix, as `a`
 *  and `a:b` would share one). */
type MatchFound = { out: string[]; from?: string[]; total: number; seen?: Record<string, MatchSeen> };
type MatchResult = MatchFound | { timedOut: true } | { stopped: true } | { error: string };

/** Run MATCH_WORKER over `job.files`; end it at `ms` or when `signal` fires. */
export function matchInWorker(job: MatchJob, signal: AbortSignal, ms: number): Promise<MatchResult> {
  if (signal.aborted) return Promise.resolve({ stopped: true });
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(MATCH_WORKER, { eval: true, workerData: job });
    const finish = (r: MatchResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      void worker.terminate();
      resolve(r);
    };
    const onAbort = () => finish({ stopped: true });
    const timer = setTimeout(() => finish({ timedOut: true }), ms);
    signal.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (m: MatchFound) => finish(m));
    worker.once("error", (err: unknown) => finish({ error: err instanceof Error ? err.message : String(err) }));
    worker.once("exit", () => finish({ error: "the search ended without an answer" }));
  });
}

/** MATCH_WORKER as a node program inside the walls: the job on stdin, the
 *  answer on stdout. The OS, not this process, decides what it may read. */
const MATCH_CHILD = MATCH_WORKER.replace(
  `const { parentPort, workerData: w } = process.getBuiltinModule("node:worker_threads");`,
  `const w = JSON.parse(process.getBuiltinModule("node:fs").readFileSync(0, "utf8"));\nconst parentPort = { postMessage: (m) => process.stdout.write(JSON.stringify(m)) };`,
);

async function matchInside(job: MatchJob, ctx: ToolContext, ms: number): Promise<MatchResult> {
  if (ctx.signal.aborted) return { stopped: true };
  const r = await runInside(ctx, `exec ${shq(process.execPath)} -e ${shq(MATCH_CHILD)}`, JSON.stringify(job), ms);
  if (r.err === "stopped") return { stopped: true };
  if (r.code === null && /ran past/.test(r.err)) return { timedOut: true };
  if (r.code !== 0) return { error: r.err || "the search ended without an answer" };
  try {
    return JSON.parse(r.out.toString("utf8")) as MatchResult;
  } catch {
    return { error: "the search gave no readable answer" };
  }
}

const grep: EngineTool = {
  name: "Grep",
  description:
    "Search file contents with a regular expression. output_mode: `files_with_matches` (default) lists files, " +
    "`content` shows matching lines as `path:line:text`, `count` gives matches per file. " +
    "`glob` limits which files are searched. Includes hidden files. Skips .git, node_modules and binary files.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      pattern: { type: "string", description: "Regular expression to search for in file contents (JavaScript syntax)" },
      path: { type: "string", description: "File or directory to search. Defaults to the current working directory." },
      glob: { type: "string", description: "Glob pattern to filter files, e.g. *.js or *.{ts,tsx}" },
      output_mode: { type: "string", enum: ["content", "files_with_matches", "count"], description: "Show matching lines (content), file paths (files_with_matches, default), or counts per file (count). All support head_limit." },
      "-B": { type: "number", description: "Number of lines before each match in content mode only" },
      "-A": { type: "number", description: "Number of lines after each match in content mode only" },
      "-C": { type: "number", description: "Alias for context" },
      context: { type: "number", description: "Number of lines before and after each match in content mode only" },
      "-n": { type: "boolean", description: "Show line numbers in content mode only (default true)" },
      "-i": { type: "boolean", description: "Case insensitive search" },
      "-o": { type: "boolean", description: "Print only non-empty matched parts, one match per output line, in content mode only (default false)" },
      type: { type: "string", description: "Ripgrep file type to search, e.g. js, py, rust, go, java" },
      head_limit: { type: "number", description: "Limit output lines, file paths or count entries across all modes (default 250, 0 for no row limit within the result budget)" },
      offset: { type: "number", description: "Skip this many lines or entries before head_limit in all modes (default 0)" },
      multiline: { type: "boolean", description: "Allow matches across lines, including . matching newlines (default false)" },
    },
    required: ["pattern"],
  },
  readOnly: true,
  async run(input, ctx) {
    const pattern = str(input, "pattern");
    if (!pattern) return fail("Grep needs pattern");
    const multiline = input.multiline === true;
    let re: RegExp;
    try {
      re = new RegExp(pattern, (input["-i"] === true ? "i" : "") + (multiline ? "gms" : ""));
    } catch (err) {
      return fail(`pattern is not a valid regular expression: ${(err as Error).message}`);
    }
    const where = searchRoot(input, ctx);
    if ("text" in where) return where;
    const mode = str(input, "output_mode") ?? "files_with_matches";
    const nonnegative = (key: string, fallback = 0) =>
      Number.isSafeInteger(input[key]) && Number(input[key]) >= 0 ? Number(input[key]) : fallback;
    // Even with no requested row limit, no more than RESULT_CAP rows
    // can fit in a bounded tool response.
    const limit = Math.min(RESULT_CAP, nonnegative("head_limit", GREP_RESULTS) || RESULT_CAP);
    const offset = nonnegative("offset");
    const context = nonnegative("context", nonnegative("-C"));
    const before = nonnegative("-B", context);
    const after = nonnegative("-A", context);
    const type = str(input, "type");
    const patterns = type ? grepType(type) : undefined;
    if (type && !patterns) return fail(`unknown file type: ${type}`);
    const filter = str(input, "glob");
    const tooWild = filter ? globProblem(filter) : null;
    if (tooWild) return fail(tooWild);
    const filterRe = filter ? { test: globMatcher(filter.replace(/^\.\//, "")) } : null;
    const filterAnyDepth = filter ? !filter.includes("/") : false;
    const single = fs.statSync(where.root).isFile();
    const listed = single ? { files: [""], cut: false } : await walkAny(where.root, ctx);
    if ("text" in listed) return listed;
    const { files, cut } = listed;
    const chosen: string[] = [];
    for (const rel of files.sort()) {
      const full = single ? where.root : path.join(where.root, rel);
      // A file named outright is tested by its own name: it has no path
      // under a search root to match against.
      if (filterRe && !filterRe.test(single || filterAnyDepth ? path.basename(full) : rel)) continue;
      // A literal sentinel keeps matchesGlob from treating a leading dot specially.
      if (patterns && !patterns.some(pattern => path.matchesGlob("_" + path.basename(full), "_" + pattern))) continue;
      chosen.push(full);
    }
    const deadline = Date.now() + GREP_MS;
    let out: string[] = [];
    let total = 0;
    for (let files = chosen; ; ) {
      const job = { pattern, flags: re.flags, files, mode, limit, offset, before, after, multiline, only: mode === "content" && input["-o"] === true, numbers: input["-n"] !== false, maxBytes: SEARCH_FILE_BYTES };
      const ms = Math.max(1, deadline - Date.now());
      const found = ctx.sandbox ? await matchInside(job, ctx, ms) : await matchInWorker(job, ctx.signal, ms);
      if ("stopped" in found) return fail("the search was stopped");
      if ("timedOut" in found)
        return fail(`the search ran past ${GREP_MS / 1000} s and was ended: the pattern is too costly for this text. Use a simpler pattern or a narrower path or glob.`);
      if ("error" in found) return fail(`the search failed: ${found.error}`);
      ({ out, total } = found);
      // Inside the walls the search ran there, so the OS held its reads; as a
      // second net, a file now at a path the rules deny (or swapped since it
      // was read) is left out of the answer, its count too. In both cases a
      // file the caller's canReadOpened refuses, by the identity of the very
      // descriptor that was read, is left out the same way (FOL-504).
      if (!(ctx.sandbox || ctx.canReadOpened) || !found.seen) break;
      const bad = new Set<string>();
      // One pass: every file this search read, asked about after all its reads (the caller may keep what it
      // looked up for the pass; a Read's check is a pass of its own).
      const pass = {};
      for (const [full, f] of Object.entries(found.seen)) {
        try {
          if (ctx.canReadOpened && !ctx.canReadOpened(full, { dev: BigInt(f.dev), ino: BigInt(f.ino), nlink: BigInt(f.nlink) }, pass)) {
            bad.add(full);
            continue;
          }
          if (!ctx.sandbox) continue;
          const real = fs.realpathSync.native(full);
          const st = fs.statSync(real, { bigint: true });
          if (`${st.dev}:${st.ino}` !== f.id || !ctx.sandbox.canRead(real)) bad.add(full);
        } catch {
          bad.add(full);
        }
      }
      if (!bad.size) break;
      // Neither its lines nor its count: the total is over accepted files. A
      // row is told its file by the exact path the search kept with it, never
      // by a prefix (`a` and `a:b`).
      const from = found.from ?? [];
      const kept = out.filter((_, i) => from[i] !== undefined && !bad.has(from[i]));
      const accepted = Object.entries(found.seen).reduce((sum, [full, f]) => sum + (bad.has(full) ? 0 : f.n), 0);
      // Refused rows took places the limit would have given accepted ones
      // (Codex): search again without the refused files — each round leaves
      // out at least one, so it ends. Only then: a complete answer is never
      // searched for twice, nor lost to the deadline on a second pass.
      if ((offset && accepted !== total) || (out.length >= limit && kept.length < Math.min(limit, accepted))) {
        files = files.filter((f) => !bad.has(f));
        continue;
      }
      out = kept;
      total = accepted;
      break;
    }
    if (!out.length) return { text: `No matches for ${pattern}${cut ? ` (search stopped at ${WALK_FILES} files)` : ""}` };
    // Count only rows remaining after the requested offset.
    total -= offset;
    const all = out.join("\n");
    if (all.length <= RESULT_CAP) {
      const more = total > out.length ? `\n\n[${total - out.length} more not shown — narrow the pattern or the path, or raise head_limit]` : "";
      return { text: all + more };
    }
    const take = (rows: string[], room: number) => {
      const got: string[] = [];
      let size = 0;
      for (const r of rows) {
        if (got.length && size + r.length + 1 > room) break;
        got.push(r.length > room ? `${r.slice(0, room)} [… row cut]` : r);
        size += Math.min(r.length, room) + 1;
      }
      return got;
    };
    const head = take(out, Math.floor(RESULT_CAP * 0.6));
    const tail = take([...out.slice(head.length)].reverse(), RESULT_CAP - Math.floor(RESULT_CAP * 0.6)).reverse();
    const between = out.length - head.length - tail.length;
    const later = total - out.length;
    return {
      text:
        head.join("\n") +
        `\n\n[${between} matching rows not shown here${later > 0 ? `, and ${later} more past head_limit` : ""} — narrow the pattern or the path]\n\n` +
        tail.join("\n"),
    };
  },
};

/** At most this many background jobs a step keeps at once; a finished one can be dropped by reading it after it ended. */
export const BG_JOBS_MAX = 8;
/** How long a background start waits for its first output before answering. */
const BG_FIRST_MS = 1000;
/** How long text written to a job's input may wait for the job to take it. */
const BG_WRITE_MS = 5000;
/** Text still waiting in a job's input past which no more is taken (Codex: a stalled reader must not grow memory). */
const BG_STDIN_PENDING_MAX = 1024 * 1024;
/** The last job number given in a list of jobs: an id is never given twice, so a stale one names nothing (Codex). */
const jobSeq = new WeakMap<Map<string, BgJob>, number>();

/** Whether the host's own read policy (canReadOpened) lets Read and Grep open every kept file: else the
 *  summary would point at files neither returns, and the old view is kept. */
function readBack(ctx: ToolContext, spool: Spool | null | undefined): boolean {
  if (!spool?.intact()) return false;
  try {
    const files = spool.realFiles();
    // The host's path rule, then the walls' own answer for each file, as Read and Grep will ask them.
    if (ctx.readable && !files.every((f) => ctx.readable!(f))) return false;
    if (ctx.sandbox && !files.every((f) => ctx.sandbox!.canRead(f))) return false;
    const pass = {}; // one pass for the files checked together, as Grep asks
    return files.every((f, i) => {
      // Opened without waiting (never blocks on a pipe put in its place); the descriptor's own identity is the one
      // checked against what was written and handed to the host's rule.
      const fd = fs.openSync(f, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        if (!st.isFile() || !spool.isPiece(i, st)) return false;
        // The host's rule on this descriptor before a byte of it is read.
        if (ctx.canReadOpened && !ctx.canReadOpened(f, { dev: st.dev, ino: st.ino, nlink: st.nlink }, pass)) return false;
        // Read takes a file by its first bytes: a piece that starts like an image would not be read as lines.
        const head = Buffer.alloc(12);
        return !imageMediaType(head.subarray(0, fs.readSync(fd, head, 0, 12, 0)));
      } finally {
        fs.closeSync(fd);
      }
    });
  } catch {
    return false;
  }
}

/** The output a job printed since the model last read it, with what was dropped said plainly. */
function jobNews(job: BgJob, ctx: ToolContext): string {
  const from = Math.max(job.read, job.base);
  const lost = from - job.read;
  const text = job.out.slice(from - job.base);
  job.read = job.base + job.out.length;
  const trimmed = text.trimEnd();
  const shown = capped(trimmed);
  // Marked last: truncation can start a line in the middle of one (Codex).
  const body = job.sbx ? ownLines(shown) : shown;
  // Files are looked at only when this answer leaves something out: a quiet poll costs nothing.
  // By the text as printed, not trimmed: 40,000 blank lines are output too.
  const needed = lost > 0 || text.length > RESULT_CAP;
  if (needed) job.spool?.sync();
  const where =
    needed && job.spool && readBack(ctx, job.spool)
      ? job.spool.where().replace(/^The /, "its ")
      : "";
  const before = lost
    ? where
      ? `[${lost} characters it printed before this are not shown here — ${where}; ${job.spool!.pageable ? "Read or Grep it" : "its lines are too long, or it holds NUL bytes, for Read: use Bash (cut, head -c, tr) on it"}]\n`
      : `[${lost} characters it printed before this were dropped — the job keeps only its latest output]\n`
    : "";
  // The files are listed once: after the cut when nothing came before, else the earlier notice already named them.
  const after = !where || lost ? (where && trimmed.length > RESULT_CAP ? `\n[part of this was cut — ${job.spool!.truncated ? "what was kept of its output is in the files named above" : "its whole output is in the files named above"}]` : "") : trimmed.length > RESULT_CAP ? `\n[part of this was cut — ${where}]` : `\n[${where}]`;
  return before + body + after;
}

function jobState(job: BgJob): string {
  if (!job.exit) return `job ${job.id} is running (${Math.round((Date.now() - job.startedAt) / 1000)} s)`;
  return `job ${job.id} has ended — ${job.exit.code === 0 ? "exit code 0" : `exit code ${job.exit.code ?? `none, signal ${job.exit.signal}`}`}`;
}

/** Ends the job's whole group — also after its shell exited, for what the shell left running (Codex). The id
 *  is not given to a new group while any process of this one lives; once none does, the signal finds nothing —
 *  the same bound killGroups works within. */
function endJob(job: BgJob, ctx: ToolContext): void {
  const kill = (sig: NodeJS.Signals) => {
    if (process.platform === "win32") {
      if (job.pid && !job.exit) endWindowsTree(job.pid);
      return;
    }
    try {
      if (job.pid) process.kill(-job.pid, sig);
    } catch {
      // already gone
    }
  };
  kill("SIGTERM");
  setTimeout(() => {
    kill("SIGKILL");
    if (job.pid) ctx.groups.delete(job.pid);
  }, KILL_GRACE_MS).unref();
}

/** Start `line` in the background: its own process group, stdin open for later writes, output kept in a tail. */
async function startJob(command: string, line: string, env: Record<string, string | undefined>, ctx: ToolContext, sbx?: string): Promise<ToolOutcome> {
  const jobs = (ctx.jobs ??= new Map());
  // A finished job the model has read to the end makes room for a new one.
  for (const [id, j] of jobs) if (j.exit && j.read >= j.base + j.out.length && jobs.size >= BG_JOBS_MAX) jobs.delete(id);
  if (jobs.size >= BG_JOBS_MAX) return fail(`${BG_JOBS_MAX} background jobs are already kept for this agent — stop one (${ctx.jobTool ?? "BashJob"} with job and action: "stop") first`);
  if (ctx.signal.aborted) return fail("the agent was stopped before the command ran");
  const n = (jobSeq.get(jobs) ?? 0) + 1;
  jobSeq.set(jobs, n);
  const id = `${ctx.jobPrefix ?? "b"}${n}`;
  // A child that starts a process group of its own is not this job's to end — the same bound every command has.
  const child = spawn(ctx.sandbox ? LAUNCHER : hostBash({ named: ctx.shell }), ["-c", line], { cwd: ctx.cwd, env: env as NodeJS.ProcessEnv, ...shellSpawn(), stdio: ["pipe", "pipe", "pipe"] });
  keepGroup(ctx, child);
  const job: BgJob = { id, command, pid: child.pid, out: "", base: 0, read: 0, exit: null, stdin: child.stdin, wake: new Set(), startedAt: Date.now(), ...(sbx ? { sbx, told: new Set<string>() } : {}), ...(ctx.keepOutput ? { spool: new Spool(ctx.keepOutput, `bash-${id}`) } : {}) };
  const wake = () => {
    for (const w of [...job.wake]) w();
  };
  // One decoder per stream: a character split across two chunks stays whole.
  const takeFrom = (decoder: StringDecoder) => (chunk: Buffer) => {
    const text = decoder.write(chunk);
    if (!text) return;
    job.spool?.write(text);
    job.out += text;
    // A server that logs forever keeps only its latest output.
    if (job.out.length > RESULT_CAP * 4) {
      const cut = job.out.length - RESULT_CAP * 2;
      job.out = job.out.slice(cut);
      job.base += cut;
    }
    wake();
  };
  for (const stream of [child.stdout!, child.stderr!]) {
    const decoder = new StringDecoder("utf8");
    stream.on("data", takeFrom(decoder));
    // The last bytes of a character cut off at the end come out as one replacement character, as before.
    stream.on("end", () => {
      const last = decoder.end();
      if (last) takeFrom(new StringDecoder("utf8"))(Buffer.from(last));
    });
  }
  child.stdin!.on("error", () => {
    /* the job closed its input; a later write says so */
  });
  const started = await new Promise<string | null>((resolve) => {
    child.once("error", (err) => resolve(ctx.sandbox ? err.message : shellStartError(err, ctx.cwd)));
    child.once("spawn", () => resolve(null));
  });
  if (started !== null) return fail(`the command could not start: ${started}`);
  child.on("exit", (code, signal) => {
    job.exit = { code, signal };
    job.stdin = null;
    wake();
  });
  // Once its output is closed, the last of it is written.
  child.on("close", () => job.spool?.close());
  jobs.set(id, job);
  // A moment for its first lines (a server's "listening on…"), or its end if it was quick.
  await waitJob(job, BG_FIRST_MS, ctx.signal);
  const news = jobNews(job, ctx);
  return {
    text: `${jobState(job)} — started in the background. Read its new output, write to its input, wait or stop it with ${ctx.jobTool ?? "BashJob"} {job: "${id}", action: "wait" | "input" | "stop", stdin?, timeout?}; it ends when the agent finishes.${news ? `\n${news}` : ""}${await withNote(job, ctx)}`,
    ...(job.exit && job.exit.code !== 0 ? { isError: true } : {}),
  };
}

/** Until the job prints, ends, `ms` pass or the step stops. */
function waitJob(job: BgJob, ms: number, signal: AbortSignal, untilExit = false): Promise<void> {
  return new Promise((resolve) => {
    if (job.exit || signal.aborted || ms <= 0) return resolve();
    let timer: NodeJS.Timeout;
    const done = () => {
      clearTimeout(timer);
      job.wake.delete(check);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const check = () => {
      if (job.exit || !untilExit) done();
    };
    timer = setTimeout(done, ms);
    job.wake.add(check);
    signal.addEventListener("abort", done, { once: true });
  });
}

const bashJob: EngineTool = {
  name: "BashJob",
  description: "Read new output from a background Bash job. Wait up to timeout milliseconds (default 0 to poll), send input, or stop the process group.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["job", "action"],
    properties: {
      job: { type: "string", description: "Job id returned by Bash" },
      action: { type: "string", enum: ["wait", "stop", "input"] },
      stdin: { type: "string", description: "Text for input, including any trailing newline" },
      timeout: { type: "integer", minimum: 0, description: "Milliseconds to wait for exit after input or when waiting" },
    },
  },
  readOnly: false,
  run: onJob,
};

/** A call naming a background job: write its input, wait, stop it, and give what it printed since the last read. */
async function onJob(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const id = str(input, "job");
  if (!id || !["wait", "stop", "input"].includes(str(input, "action") ?? "")) return fail("BashJob needs job and action (wait, stop or input)");
  if (input.action === "input" ? typeof input.stdin !== "string" : input.stdin !== undefined) return fail("Supply stdin only for action input, as text");
  if (input.timeout !== undefined && (!Number.isInteger(input.timeout) || Number(input.timeout) < 0)) return fail("timeout is a nonnegative whole number of milliseconds");
  const job = ctx.jobs?.get(id);
  if (!job) return fail(`no background job ${id} for this agent${ctx.jobs?.size ? ` (there are: ${[...ctx.jobs.keys()].join(", ")})` : ""}`);
  if (input.command !== undefined) return fail("Use Bash to start a command");
  const stdin = typeof input.stdin === "string" ? input.stdin : null;
  if (stdin !== null) {
    if (!job.stdin || job.exit) return fail(`${jobState(job)} — its input is closed`);
    if (job.stdin.writableLength > BG_STDIN_PENDING_MAX) return fail(`${jobState(job)} — over 1 MB written to it is still unread; wait for it to read, or stop it`);
    // A job that never reads its input must not hold the call, or the step's stop (Codex).
    const took = await new Promise<"ok" | "error" | "slow">((resolve) => {
      const timer = setTimeout(() => finish("slow"), BG_WRITE_MS);
      const onAbort = () => finish("slow");
      function finish(r: "ok" | "error" | "slow") {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        resolve(r);
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      job.stdin!.write(stdin, (err) => finish(err ? "error" : "ok"));
    });
    if (took === "error") return fail(`${jobState(job)} — it did not take the input`);
    if (took === "slow") return fail(`${jobState(job)} — it has not read its input for ${BG_WRITE_MS / 1000} s (the text waits in its input until it does)`);
  }
  if (input.action === "stop") {
    endJob(job, ctx);
    if (!job.exit) await waitJob(job, KILL_GRACE_MS + 500, ctx.signal, true);
    const news = jobNews(job, ctx);
    ctx.jobs!.delete(id);
    return { text: `${job.exit ? `${jobState(job)}; stopped` : `job ${id} was sent SIGTERM then SIGKILL`}${news ? `\n${news}` : ""}${await withNote(job, ctx)}` };
  }
  const ms = Math.min(commandMaxMs(ctx), Number(input.timeout ?? 0));
  // Waits for the end, not the next line: "wait 30 s for the tests" means until they finish or 30 s pass.
  if (ms) await waitJob(job, ms, ctx.signal, true);
  const news = jobNews(job, ctx);
  return { text: `${jobState(job)}${news ? `\n${news}` : "\n(no new output)"}${await withNote(job, ctx)}`, ...(job.exit && job.exit.code !== 0 ? { isError: true } : {}) };
}

const withNote = async (job: BgJob, ctx: ToolContext) => {
  const note = await jobRefusals(job, ctx);
  return note ? `\n${note}` : "";
};

/** What the walls refused a background job since it was last read (FOL-620). */
async function jobRefusals(job: BgJob, ctx: ToolContext): Promise<string> {
  if (!job.sbx || !ctx.sandbox?.refusalsOf) return "";
  try {
    const wait = job.exit && job.exit.code !== 0 && !job.settled ? REFUSAL_SETTLE_MS : 0;
    if (job.exit) job.settled = true;
    const all = await ctx.sandbox.refusalsOf(job.sbx, wait);
    const told = (job.told ??= new Set());
    const fresh = all.filter((r) => !told.has(`${r.kind} ${r.target}`));
    for (const r of fresh) told.add(`${r.kind} ${r.target}`);
    return sandboxNote(fresh);
  } catch {
    return "";
  }
}

/** How long a failed command waits for the sandbox's record of what it refused (FOL-620): the kernel's log and the proxy file it a moment after. */
const REFUSAL_SETTLE_MS = 400;

/** The note for what the walls refused the command launched as `id`; nothing when there is no record. */
async function noteFor(ctx: ToolContext, id: string | undefined, settleMs: number): Promise<string> {
  if (!id || !ctx.sandbox?.refusalsOf) return "";
  try {
    return sandboxNote(await ctx.sandbox.refusalsOf(id, settleMs));
  } catch {
    return "";
  }
}

/** After the shell exits, how long its output may still arrive before the command counts as returned. */
const EXIT_GRACE_MS = 300;
/** …and the longest it may keep arriving: what is printed after that, by a job left in the background, is not waited for. */
const EXIT_DRAIN_MAX_MS = 2000;

/** What the walls refused, said where the model reads it (FOL-620). A bare
 *  "Operation not permitted" reads like a broken machine: agents retry it,
 *  try to escalate, or tell the person the network is down (Cursor's evals
 *  improved once results named the sandbox; arXiv 2610.31895). Only what the
 *  sandbox's own record says it refused is told: nothing is guessed from what
 *  the command printed. */
export function sandboxNote(refused: Array<{ kind: "write" | "read" | "site"; target: string; why: string }>): string {
  if (!refused.length) return "";
  const shown = refused.slice(0, 5);
  const verb = { write: "writing", read: "reading", site: "connecting to" } as const;
  // One physical line each: a name with a line break cannot add a line of its own.
  const one = (t: string, max: number) => t.slice(0, max).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const lines = shown.map((r) => `[sandbox] the sandbox refused ${verb[r.kind]} ${one(r.target, 500)}: ${one(r.why, 300)}`);
  if (refused.length > shown.length) lines.push(`[sandbox] and ${refused.length - shown.length} more refusals`);
  lines.push("[sandbox] these are the sandbox's rules, not a fault of this machine: running it again will not change them; if one is needed, ask the person");
  return lines.join("\n");
}

/** A line a command printed that would read as the sandbox's own note is
 *  marked as the command's (FOL-620). */
const ownLines = (text: string) => text.replace(/^\[sandbox\]/gm, "[sandbox?]");
/** Bash's description, saying the limits it keeps: the default and longest a command may run, and whether one may
 *  go to the background (Codex: a model told "2 minutes, use the background" under other limits plans wrongly). */
function bashDescription(limits?: import("./command-limits.ts").CommandLimits): string {
  const max = commandMaxMs({ commandLimits: limits });
  const background = limits?.background !== false;
  return (
    "Run a shell command in the working directory and return its output (stdout and stderr together) and exit code. " +
    `Stops after timeout milliseconds (default ${Math.min(BASH_DEFAULT_MS, max)}, at most ${max}). ` +
    "Each call is a new shell: a `cd` or a variable does not carry to the next. Use Read, Edit, Glob and Grep for files rather than cat, sed, find and grep. " +
    (background
      ? "For a server, a watcher or a long build, set run_in_background: it answers with a job id and its first output; then use tool_search to load BashJob to poll, wait, send input or stop it. Background jobs end when the agent finishes. "
      : "Background commands are switched off here: run_in_background is refused, so run each command in the foreground with a timeout that fits it, and split one that would take longer than the most allowed. ") +
    "When the sandbox keeps a record of a command, lines starting [sandbox] after its output list the refusals the sandbox filed under that command (a line the command printed that starts so is shown as [sandbox?])."
  );
}

/** Bash under these limits: the same tool, its description saying them. */
export function bashWith(limits: import("./command-limits.ts").CommandLimits): EngineTool {
  return { ...bash, description: bashDescription(limits) };
}

const bash: EngineTool = {
  name: "Bash",
  description: bashDescription(),
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string", description: "The command line" },
      timeout: { type: "integer", description: "Milliseconds before the command is stopped (not for a background job)" },
      description: { type: "string", description: "What the command does, in a few words" },
      run_in_background: { type: "boolean", description: "Start it and answer at once with a job id, leaving it running" },
    },
  },
  readOnly: false,
  async run(input, ctx) {
    if (["job", "stdin", "wait", "stop"].some(k => input[k] !== undefined)) return fail("Use BashJob to control a background job");
    const command = str(input, "command");
    if (!command) return fail("Bash needs command");
    const max = commandMaxMs(ctx);
    const ms = Math.max(1000, Math.min(max, Number.isInteger(input.timeout) ? (input.timeout as number) : Math.min(BASH_DEFAULT_MS, max)));
    if (input.run_in_background === true && ctx.commandLimits?.background === false) {
      return fail("background commands are switched off here: run it in the foreground (it may take up to timeout ms), or split it into shorter commands");
    }
    // Inside the walls on a person's machine: the line that runs is the
    // sandbox's wrapping of it. One that cannot be wrapped does not run.
    let line = command;
    let env: Record<string, string | undefined> = ctx.env;
    let sbx: string | undefined;
    if (ctx.sandbox) {
      try {
        // The launcher starts with the walls' own few variables; the
        // command's environment is set again inside.
        ({ line, env } = await ctx.sandbox.launch(command, ctx.env));
        sbx = ctx.sandbox.refusalsOf ? ctx.sandbox.idOf?.(line) : undefined;
      } catch (err) {
        return fail(`the command was not run: the sandbox could not wrap it (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    if (input.run_in_background === true) return startJob(command, line, env, ctx, sbx);
    return new Promise<ToolOutcome>((resolve) => {
      if (ctx.signal.aborted) return resolve(fail("the agent was stopped before the command ran"));
      // Its own process group, so a stop or a timeout ends what it started
      // too — a test runner's children, a server it left in the background.
      // Inside the walls the walls are put up by a fixed program, from an
      // environment no command could have shaped.
      const child = spawn(ctx.sandbox ? LAUNCHER : hostBash({ named: ctx.shell }), ["-c", line], {
        cwd: ctx.cwd,
        env: env as NodeJS.ProcessEnv,
        ...shellSpawn(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      keepGroup(ctx, child);
      let out = "";
      let dropped = 0;
      // Everything it prints, kept in files once it is long (output-spool.ts).
      const spool = ctx.keepOutput ? new Spool(ctx.keepOutput, "bash") : null;
      // One decoder per stream: a character split across two chunks stays whole.
      const takeFrom = (decoder: StringDecoder) => (chunk: Buffer) => {
        const s = decoder.write(chunk);
        if (!s) return;
        spool?.write(s);
        try {
          ctx.onOutput?.(s);
        } catch {
          /* the host's display never breaks a command */
        }
        // Keep a bounded window while it runs: a command that prints forever
        // must not grow the step's memory.
        out += s;
        if (out.length > RESULT_CAP * 4) {
          const keepHead = RESULT_CAP;
          const keepTail = RESULT_CAP * 2;
          dropped += out.length - keepHead - keepTail;
          out = out.slice(0, keepHead) + out.slice(out.length - keepTail);
        }
      };
      const outDecoder = new StringDecoder("utf8");
      const errDecoder = new StringDecoder("utf8");
      const takeOut = takeFrom(outDecoder);
      const takeErr = takeFrom(errDecoder);
      child.stdout!.on("data", takeOut);
      child.stderr!.on("data", takeErr);
      // The last bytes of a character cut off at the end come out as one replacement character, as before.
      const ending = (decoder: StringDecoder) => () => {
        const last = decoder.end();
        if (last && finish) takeFrom(new StringDecoder("utf8"))(Buffer.from(last));
      };
      child.stdout!.on("end", ending(outDecoder));
      child.stderr!.on("end", ending(errDecoder));
      let why: "timeout" | "stopped" | null = null;
      const killGroup = (signal: NodeJS.Signals) => {
        endShell(child, signal);
      };
      const end = (reason: "timeout" | "stopped") => {
        if (why) return;
        why = reason;
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
      };
      const timer = setTimeout(() => end("timeout"), ms);
      const onAbort = () => end("stopped");
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      const done = (text: string, isError: boolean) => {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        // The status lines stay as they are; what the sandbox refused is
        // added after them. A failed command waits a moment for the record.
        const shown = sbx ? ownLines(text) : text;
        void noteFor(ctx, sbx, isError ? REFUSAL_SETTLE_MS : 0).then((note) => resolve({ text: note ? `${shown}\n${note}` : shown, ...(isError ? { isError: true } : {}) }));
      };
      child.on("error", (err) => done(`the command could not start: ${ctx.sandbox ? err.message : shellStartError(err, ctx.cwd)}`, true));
      // The shell has ended, but something it started in the background
      // (`server &`) still holds its output open: "close" would wait for
      // that, up to the timeout (FOL-273). Once the output has been quiet
      // for a moment after the exit, the command has returned. The pipes
      // stay open and are read to the end, unshown — closing them would kill
      // the job on its next write (Codex) — and the job ends with the step
      // (killGroups).
      let left = false;
      let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      let quiet: NodeJS.Timeout | null = null;
      let exitedAt = 0;
      const settle = () => {
        if (quiet) clearTimeout(quiet);
        quiet = setTimeout(() => {
          if (!finish || !exited) return;
          left = true;
          const f = finish;
          f(exited.code, exited.signal);
          child.stdout!.off("data", takeOut);
          child.stderr!.off("data", takeErr);
          child.stdout!.resume();
          child.stderr!.resume();
        // A job that prints without pause cannot hold the call past a bound either.
        }, Math.max(0, Math.min(EXIT_GRACE_MS, exitedAt + EXIT_DRAIN_MAX_MS - Date.now())));
        quiet.unref();
      };
      const after = () => {
        if (exited) settle();
      };
      child.stdout!.on("data", after);
      child.stderr!.on("data", after);
      child.on("exit", (code, signal) => {
        exited = { code, signal };
        exitedAt = Date.now();
        // The shell succeeded or failed on its own: a job it left cannot turn that into a timeout (Codex).
        clearTimeout(timer);
        settle();
      });
      let finish: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = (code, signal) => {
        finish = null;
        if (quiet) clearTimeout(quiet);
        const leftNote = left ? "[it left something running in the background, which goes on until the turn ends; its output after this is not shown]" : "";
        // Long output, kept whole: the exit first, then what matters, then where the rest is.
        spool?.close();
        const status =
          why === "timeout" ? `[stopped after ${ms} ms — the command did not finish]`
          : why === "stopped" ? "[stopped with the agent]"
          : code === 0 ? "[exit code 0]"
          : `[exit code ${code ?? `none, signal ${signal}`}]`;
        // Past the keep limit the files stop short: the old view then, with the pointer to what was kept.
        const readable = !!spool && readBack(ctx, spool);
        const summary = readable && !spool!.truncated ? spool!.summary([status, leftNote].filter(Boolean).join("\n")) : null;
        if (summary) return done(capped(summary), !(why === null && code === 0));
        // Kept, but with lines Read cannot show whole (or NUL bytes): the old view, and where the whole of it is.
        const keptNote = spool && readable ? `\n[${spool.where()}${spool.pageable ? "; Read or Grep it" : "; its lines are too long, or it holds NUL bytes, for Read to page it — use Bash (cut, head -c, tr) on the file"}]` : "";
        const body = capped(out.trimEnd()) + (dropped ? `\n[${dropped} characters of output dropped while it ran]` : "") + keptNote + (leftNote ? `\n${leftNote}` : "");
        if (why === "timeout") return done(`${body}\n[stopped after ${ms} ms — the command did not finish]`.trim(), true);
        if (why === "stopped") return done(`${body}\n[stopped with the agent]`.trim(), true);
        if (code === 0) return done(body || "(no output)", false);
        done(`${body}\n[exit code ${code ?? `none, signal ${signal}`}]`.trim(), true);
      };
      child.on("close", (code, signal) => finish?.(code, signal));
    });
  },
};

/** The engine's built-in tools, by the name the model and core both use. */
export const ENGINE_TOOLS: Readonly<Record<string, EngineTool>> = {
  Read: read,
  Write: write,
  Edit: edit,
  Glob: glob,
  Grep: grep,
  Bash: bash,
  MultiEdit: multiEdit,
  BashJob: bashJob,
  Symbols: symbols,
};
