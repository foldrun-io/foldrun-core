/**
 * The walls for a run on a person's own machine (FOL-214): `foldrun code
 * --local` and, later, `foldrun run`. Commands the agent runs — the shell,
 * an MCP server it starts, what those start in turn — go through Anthropic's
 * sandbox-runtime (Apache-2.0): Seatbelt on macOS, bubblewrap + seccomp on
 * Linux. The engine's own file tools run in this process, so they check the
 * same roots here (canRead / canWrite) rather than in the OS.
 *
 * One policy everywhere:
 *   - write: the project folder and a private temp folder (plus the few the
 *     runtime itself keeps writable, named by writable()), never the git
 *     hooks or config that run code on the next git command — the project's
 *     repository's, core.hooksPath's, and every nested repository's;
 *   - read: everything but the person's credentials (DENY_READ);
 *   - network: only the sites listed, through the runtime's proxy — the
 *     command has no other way out. An MCP server over HTTP, which this
 *     process would reach itself, is not offered inside the walls.
 *
 * The programs that put the walls up are chosen by no one inside them. The
 * launcher is a fixed shell (LAUNCHER) started with a short list of plain
 * variables and a PATH that holds no folder a command may write; while the
 * walls are up this process's own PATH is that one too, because the runtime
 * starts its helpers (which, rg, socat, bwrap, log, npm) by name from it,
 * and the Linux helpers are also pinned to where they were found. The
 * command's own environment travels under other names (FOLDRUN_IN_*) and is
 * set again only inside, so nothing in it (LD_PRELOAD, BASH_ENV, a PATH into
 * the project) touches a program outside, and no value is on a command line.
 * Neither foldrun nor the runtime may be installed where a command can write.
 *
 * FAIL CLOSED: a backend that cannot start, a git question that cannot be
 * answered, or a probe that does not show every wall holding, is a refusal
 * with the reason and how to fix it — never a run without walls. Windows
 * without WSL2 is refused: the runtime's Windows backend is an alpha that
 * needs an elevated install.
 *
 * Known limits, said rather than hidden:
 *   - a hard link that already exists in the project to a file outside it
 *     is that file (on Linux a command can write through one; Read can read
 *     through one);
 *   - on Linux, a credential path that does not exist when a command is
 *     wrapped is not hidden from that command (bubblewrap masks what is
 *     there): a long-lived one, such as an MCP server, could read a
 *     credential file made after it started;
 *   - a repository a command creates below the project, and configures in
 *     that same command, is protected from the next command on (by the
 *     runtime's scan and the file tools' pattern), not before;
 *   - git's hooks, config and the programs its settings name are protected,
 *     but what an existing hook itself runs is project code (husky,
 *     lint-staged, `npm test` in a pre-commit): a change the agent made to
 *     it runs at the person's next git command, as any change to the
 *     project runs when they next run it. Review before committing;
 *   - a program setting that builds a file name at run time ($(…), eval)
 *     cannot be followed;
 *   - a long-lived process (an MCP server) runs under the rules it started
 *     with: it is stopped when any later launch, or its own next call,
 *     finds them changed, so its lifetime up to then counts as one command.
 *     On Linux everything a command starts lives in bubblewrap's own pid
 *     namespace and ends with it; on macOS a process that leaves its
 *     session (setsid, a daemon) is beyond what foldrun can find and end,
 *     and keeps the rules it started with until it exits.
 * The file tools write through a helper inside the walls, so the OS holds
 * their writes; they read through a descriptor checked after it is open.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { proxyFetch, type SiteProxy } from "./proxy-fetch.ts";

/** Where a person's credentials live: never readable from inside. Paths
 *  under the home folder are written `~/…`, as the runtime expects. */
export const DENY_READ: readonly string[] = [
  "~/.ssh",
  "~/.aws",
  "~/.azure",
  "~/.config/gcloud",
  "~/.kube",
  "~/.docker/config.json",
  "~/.gnupg",
  "~/.netrc",
  "~/.npmrc",
  "~/.pypirc",
  "~/.git-credentials",
  "~/.config/gh",
  "~/.foldrun",
  "~/.claude.json",
  "~/.claude/.credentials.json",
  "~/.codex",
  "~/Library/Keychains",
  "~/.password-store",
];

/** What the runtime keeps writable for every command on its own (its
 *  SANDBOX_OWN_WRITE_PATHS and home conveniences, 0.0.83): named by
 *  writable() so the person is told the truth. The file tools do not get these. */
const RUNTIME_OWN_WRITES = ["/tmp/claude", "~/.npm/_logs", "~/.claude/debug"];

/** The shell the walls are put up from: a fixed program, never a `bash`
 *  found on a PATH the project could have changed. */
export const LAUNCHER = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";

/** How deep nested repositories are looked for (the runtime's own scan goes
 *  as deep), and how many folders: past either, the open is refused. */
/** Deep enough for any real project (a Next.js build is 12 levels; 10 refused one): GIT_SEARCH_DIRS is the bound on the work. */
const GIT_SEARCH_DEPTH = 64;
const GIT_SEARCH_DIRS = 100_000;

/** The variables the launcher itself starts with: plain ones a program
 *  needs, none that makes a program load or run something. */
const LAUNCHER_VARS = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM"];

/** What makes a program load a library, run a file or take options before
 *  its own work: kept out of this process's environment while the walls
 *  are up (the runtime's host helpers inherit it), set again inside. */
const LOADER_VARS = /^(LD_[A-Z_]+|DYLD_[A-Z_]+|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|PERL5OPT|PERL5LIB|PYTHONSTARTUP|PYTHONPATH|RUBYOPT|GIT_EXEC_PATH|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|SSH_ASKPASS|BASH_FUNC_.*)$/;

/** Names a shell can export, less the ones bash keeps read-only. */
const EXPORTABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NOT_EXPORTED = new Set(["SHELLOPTS", "BASHOPTS", "BASH_VERSINFO", "EUID", "UID", "PPID"]);

export type SandboxBackend = "seatbelt" | "bubblewrap";

export interface LocalSandboxPolicy {
  /** The project folder: readable and writable. */
  cwd: string;
  /** More paths a command may not read, beside DENY_READ. */
  denyRead?: string[];
  /** Sites a command may reach (`api.example.com`, `*.example.com`). */
  sites: string[];
  /** Where package managers keep their downloads for this project: writable,
   *  and named to npm, yarn, pnpm, bun, pip, uv and go. One per project — a
   *  shared one would let one project's code change what another installs.
   *  Unset: a folder in the session's temp folder, gone when it closes. */
  cache?: string;
  /** A file to keep git's answers in between processes (FOL-619): which paths each repository's hooks, config and
   *  the programs they name make protected, so a new session in a folder of many repositories asks git only about
   *  what changed. It must be in a folder every sandbox denies whatever its policy (DENY_READ: ~/.foldrun), a file
   *  only this person can change (gitCacheFileProblem); anything off about it and the answers are kept in memory
   *  only, as without it. Every answer read from it passes the same checks as one kept in memory before it is used. */
  gitCacheFile?: string;
}

/** The variables that point package managers at the sandbox's cache (FOL-272:
 *  npm's own ~/.npm is not writable inside, so `npm install` and `npx` failed
 *  with a "sudo chown" message). */
export function packageCacheEnv(cache: string): Record<string, string> {
  return {
    npm_config_cache: path.join(cache, "npm"),
    YARN_CACHE_FOLDER: path.join(cache, "yarn"),
    npm_config_store_dir: path.join(cache, "pnpm"),
    BUN_INSTALL_CACHE_DIR: path.join(cache, "bun"),
    PIP_CACHE_DIR: path.join(cache, "pip"),
    UV_CACHE_DIR: path.join(cache, "uv"),
    GOCACHE: path.join(cache, "go-build"),
    GOMODCACHE: path.join(cache, "go-mod"),
  };
}

/** Node's own fetch and http read the proxy variables only with this on
 *  (Node 22.21 and later). Without it, a Node script inside the walls tried
 *  DNS itself, failed ENOTFOUND, and no site was asked (FOL-353). The cloud's
 *  sandboxes set the same (`proxyEnv`, network.ts). */
export const INSIDE_NODE_ENV: Readonly<Record<string, string>> = { NODE_USE_ENV_PROXY: "1" };

/** What Node's own proxy support prints once per process ("EnvHttpProxyAgent is experimental"), onto stderr: a
 *  program whose output is read as data (a CLI's --json, a test) then fails on it (FOL-395; the cloud's `proxyEnv`
 *  already turns that one warning off). Added to the person's own NODE_OPTIONS, never replacing them. */
export const PROXY_WARNING_OFF = "--disable-warning=UNDICI-EHPA";

/** The Node variables a command inside the walls gets: the proxy switch, and its one warning off. */
export function insideNodeEnv(env: Record<string, string | undefined>): Record<string, string> {
  const have = env.NODE_OPTIONS ?? "";
  return { ...INSIDE_NODE_ENV, NODE_OPTIONS: have.split(/\s+/).includes(PROXY_WARNING_OFF) ? have : `${have} ${PROXY_WARNING_OFF}`.trim() };
}

/** Run inside, after the runtime set its proxy: its NO_PROXY lists `::1`
 *  bare, and Node 22.21's fetch matches `[::1]` with its brackets, so with
 *  NODE_USE_ENV_PROXY on, a request to http://[::1]:port went to the proxy
 *  (Codex, FOL-353). Both spellings get `[::1]` once. */
export const INSIDE_NO_PROXY_LINES = ["NO_PROXY", "no_proxy"]
  .map((k) => `case ",\${${k}-}," in *",[::1],"*) ;; *) export ${k}="\${${k}:+\$${k},}[::1]" ;; esac`)
  .join("\n");

export interface LocalSandbox {
  backend: SandboxBackend;
  /** The private temp folder: a command's TMPDIR. */
  tmp: string;
  /** How to run `command` inside the walls with `env` as its environment:
   *  start LAUNCHER with `-c line` and exactly `env` (the launcher's own).
   *  Refuses once this handle is closed. */
  launch(command: string, env: Record<string, string | undefined>): Promise<{ line: string; env: Record<string, string>; token: string }>;
  /** What the walls refused the command launched as `id`, from the sandbox's
   *  own record (FOL-620), after waiting up to `settleMs` for the record to
   *  arrive. Empty once the handle is closed. Optional: added, not changed. */
  refusalsOf?(id: string, settleMs?: number): Promise<WallRefusal[]>;
  /** The id the refusals of the command `launch` gave this `line` for are
   *  filed under (FOL-620); undefined for a line it did not give. Optional:
   *  added, not changed. */
  idOf?(line: string): string | undefined;
  /** Whether a process launched with `token` runs under the protections as
   *  they are now: found again, compared. */
  fresh(token: string): boolean;
  /** Told the new token whenever a launch finds the protections changed. */
  onChange(listener: (token: string) => void | Promise<void>): () => void;
  /** Whether the engine's own file tools may read / write this path (false
   *  for everything once this handle is closed). */
  canRead(file: string): boolean;
  canWrite(file: string): boolean;
  /** For the session's record and the CLI: what the walls do, in plain words. */
  describe(): string;
  /** Every folder a command may write to: the project, its temp folder, the package cache and the runtime's own.
   *  Optional so a handle made before it existed still fits (added, not changed). */
  writable?(): string[];
  /** The package managers' cache folder (policy.cache, or one in the temp folder). Optional in the type: added, not changed. */
  cache?: string;
  /** A fetch that goes out only through the walls' site proxy (FOL-222): a
   *  remote MCP server is reached this way, so the same site list decides.
   *  Refuses once this handle is closed, or when the proxy is not up. */
  fetch?: typeof fetch;
  /** Give this handle back; the walls come down when the last one is. */
  close(): Promise<void>;
}

/** Why the walls refuse a write (FOL-620). */
export type WriteRefusal = "credential" | "protected" | "git" | "outside";

/** One thing the walls refused a command, from the sandbox's own record
 *  (FOL-620): the kernel's log on macOS, the seccomp observer on Linux, the
 *  site proxy everywhere. Never guessed from what the command printed. */
export interface WallRefusal {
  kind: "write" | "read" | "site";
  /** The path, or host:port / the request for a site. */
  target: string;
  /** Why, in plain words. */
  why: string;
}

export interface SandboxRefusal {
  refused: string;
  /** What the person can do about it, when there is something. */
  hint?: string;
}

export const isRefusal = (x: LocalSandbox | SandboxRefusal): x is SandboxRefusal => "refused" in x;

const home = () => os.homedir();
const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
/** The home folder `expand` takes for this person's own ~name (the user database's), or "" when it cannot say. */
const userHome = () => {
  try {
    return os.userInfo().homedir;
  } catch {
    return "";
  }
};
/** `~` and `~/…` as the home folder, joined as text: a `..` after it is
 *  left for the links on the way to decide. */
const expand = (p: string) => {
  if (p === "~") return home();
  if (p.startsWith("~/")) return `${home()}${path.sep}${p.slice(2)}`;
  // ~name/…: this person's own name is their home; another person's home
  // is not looked up, so a path written that way is refused.
  const m = /^~([A-Za-z0-9._-]+)(\/.*)?$/.exec(p);
  if (m) {
    const me = os.userInfo();
    if (m[1] === me.username) return `${me.homedir}${m[2] ?? ""}`;
    throw new Error(`${p} names another user's home folder, which foldrun does not look up`);
  }
  return p;
};
/** DENY_READ as the account's own home names it, when this process's HOME is another folder: denied as well, so a
 *  session started with another HOME still keeps commands from the account's credentials and from what foldrun keeps
 *  there (the git answers of policy.gitCacheFile: Codex, FOL-619). Empty when they are the same folder. */
const accountHomeDenies = (): string[] => {
  const u = userHome();
  if (!u || u === home()) return [];
  return DENY_READ.map((p) => (p === "~" ? u : p.startsWith("~/") ? `${u}${path.sep}${p.slice(2)}` : p));
};
/** A path the runtime must take as the name it is, never as a pattern. */
const lit = (p: string) => ({ path: p, literal: true as const });

/** A path as the file system names it — links followed, and in its own
 *  case (realpathSync.native: on a case-insensitive Mac volume the plain
 *  realpath keeps whatever case it was given, so `~/.SSH` would not look
 *  like `~/.ssh`). A file that does not exist yet is judged by where it
 *  would land: its nearest existing parent, resolved, joined with the rest. */
export function realish(p: string): string {
  // Handed to realpath(3) as written: it takes `..` after a link the way
  // the kernel does, where path.resolve would drop `link/..` as text first.
  const given = path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`;
  let dir = given;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(dir), ...rest.reverse());
    } catch {
      const up = path.dirname(dir);
      if (up === dir) return path.resolve(given);
      rest.push(path.basename(dir));
      dir = up;
    }
  }
}

/** Denies compare without case on macOS and Windows, whose usual volumes
 *  ignore it: a deny is never weaker for a spelling. */
const foldCase = (platform: NodeJS.Platform) => (s: string) => (platform === "darwin" || platform === "win32" ? s.toLowerCase() : s);

const within = (file: string, root: string) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);

/**
 * The deny list as the macOS sandbox is handed it (FOL-498). macOS compiles
 * every rule for one operation into one object of at most 64 KB; a folder of
 * repositories listed 5,065 paths and every command was refused ("data object
 * length … exceeds maximum (65535)"). Splitting the rules does not help (the
 * compiler merges them); fewer entries does. The runtime denies a listed path
 * and everything beneath it (and guards its ancestors against a rename), so an
 * entry inside another listed entry adds nothing — but only when no link is
 * on either path: both are plain spellings (no `.`/`..`, no doubled or
 * trailing slash) that are already where they lead (`realish(p) === p`), so
 * this code and the runtime cannot read them differently, and nothing a
 * command does can change what lies under a denied folder. Anything else is
 * kept as given; case is kept. Other platforms get the list as given
 * (bubblewrap mounts have no such limit). Measured on that folder:
 * 5,065 → 1,900, compiled in 1.3 s.
 */
export function compactDeny(paths: string[], platform: NodeJS.Platform = process.platform): string[] {
  const given = [...new Set(paths)];
  if (platform !== "darwin") return given;
  const listed = new Set(given);
  const plain = (p: string) => path.isAbsolute(p) && path.normalize(p) === p && (p === path.sep || !p.endsWith(path.sep));
  const known = new Map<string, boolean>();
  // Plain, and where it leads: no link anywhere on the way. Anything there
  // (a dangling link too) must resolve to itself; only a name that is truly
  // absent is judged by the folders above it (Codex).
  const settled = (p: string) => {
    let ok = known.get(p);
    if (ok === undefined) {
      ok = false;
      if (plain(p)) {
        try {
          fs.lstatSync(p);
          try {
            ok = fs.realpathSync.native(p) === p;
          } catch {
            ok = false;
          }
        } catch (err) {
          ok = (err as { code?: unknown }).code === "ENOENT" && realish(p) === p;
        }
      }
      known.set(p, ok);
    }
    return ok;
  };
  const covered = (p: string) => {
    if (!settled(p)) return false;
    for (let up = path.dirname(p); up !== path.dirname(up); up = path.dirname(up)) if (listed.has(up) && settled(up)) return true;
    return false;
  };
  return given.filter((p) => !covered(p));
}

/** What the person is told when the macOS sandbox cannot take the list (FOL-498). */
const tooManyPaths = (n: number) =>
  `this folder has too many git files to protect for the macOS sandbox (${n} after merging) — start koder inside one repository, not a folder of many`;
/** The words for a profile too big for the macOS compiler, or a line too long for the system to start. */
const TOO_BIG = /exceeds maximum \(65535\)|INSTR_JUMP_NE_MAX_LENGTH|serialize\.c|E2BIG/;

/** `PATH` with every entry a command could have written removed (and every
 *  relative one): what the launcher may look programs up in. */
export function trustedPath(pathVar: string | undefined, writable: string[], platform: NodeJS.Platform = process.platform): string {
  const fold = foldCase(platform);
  const roots = writable.map((r) => fold(realish(r)));
  // Each kept by where it really is, so a link swapped later changes nothing.
  const kept = (pathVar ?? "")
    .split(path.delimiter)
    .filter((d) => path.isAbsolute(d))
    .map((d) => realish(d))
    .filter((d) => !roots.some((r) => overlaps(fold(d), r)));
  const out = [...new Set(kept)];
  return out.length ? out.join(path.delimiter) : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter);
}

/** `rel` taken from `base` as text, the way git and the kernel take it:
 *  no `..` dropped before the links on the way are followed. */
const textJoin = (base: string, rel: string) => (path.isAbsolute(rel) ? rel : `${base}${path.sep}${rel}`);

/** Every link met on the way to `file`, resolved one component at a time
 *  (folders on the way too), and where it lands: each one a place a change
 *  could redirect it. A dangling end is where it would land. */
export function linkHops(file: string): string[] {
  const hops: string[] = [];
  const parts = (p: string) => p.split(path.sep).filter(Boolean);
  // Taken as the kernel takes it: `..` after a link is the link's target's
  // parent, so nothing is normalised before the links are followed.
  let todo = parts(path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`);
  let cur: string = path.sep;
  for (let n = 0; todo.length; ) {
    const c = todo.shift()!;
    if (c === ".") continue;
    if (c === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(/*turbopackIgnore: true*/ cur, c);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch {
      hops.push(path.join(/*turbopackIgnore: true*/ next, ...todo));
      return hops;
    }
    if (!st.isSymbolicLink()) {
      cur = next;
      continue;
    }
    // A 41st link: a loop, or as good as one to the kernel (ELOOP). Ordinary folders after the 40th still go on.
    // The 41st is kept as a spelling too, never followed: replaced by a real folder it would lead on (Codex).
    if (++n > 40) {
      hops.push(next);
      return hops;
    }
    hops.push(next);
    const target = fs.readlinkSync(next);
    todo = [...parts(target), ...todo];
    if (path.isAbsolute(target)) cur = path.sep;
  }
  // A loop returns above with the links walked as its spellings, never the folder it got to — for a link to
  // itself that is its parent, or `/`, and a deny there would cover far more than the link (Codex on FOL-334).
  hops.push(cur);
  return hops;
}

/** Whether every step on the way to `file` — each folder, each link and
 *  where it points, resolved one component at a time — lies outside the
 *  folders a command may write: any of them inside could be changed later. */
export function chainOutside(file: string, roots: string[], platform: NodeJS.Platform = process.platform): boolean {
  const fold = foldCase(platform);
  const rs = roots.map((r) => fold(realish(r)));
  const parts = (p: string) => p.split(path.sep).filter(Boolean);
  let todo = parts(path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`);
  let cur: string = path.sep;
  for (let hops = 0; todo.length; ) {
    const c = todo.shift()!;
    if (c === ".") continue;
    if (c === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(/*turbopackIgnore: true*/ cur, c);
    if (rs.some((r) => within(fold(next), r))) return false;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch {
      return false; // not there: whatever appears there later is unknown
    }
    if (!st.isSymbolicLink()) {
      cur = next;
      continue;
    }
    if (++hops > 40) return false;
    const target = fs.readlinkSync(next);
    todo = [...parts(target), ...todo];
    if (path.isAbsolute(target)) cur = path.sep;
  }
  return true;
}

/** A program found on a trusted PATH, as the file it really is, when that
 *  file and every link to it lie outside `roots`; else null. */
function which(program: string, pathVar: string, roots: string[] = []): string | null {
  for (const dir of pathVar.split(path.delimiter)) {
    const full = path.join(dir, program);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (!fs.statSync(full).isFile()) continue;
    } catch {
      continue;
    }
    return chainOutside(full, roots) ? fs.realpathSync.native(full) : null;
  }
  return null;
}

/** The programs this process starts by name while the walls are up: the
 *  runtime's helpers, git, and what npm needs to answer the runtime. */
const HOST_HELPERS = ["which", "env", "git", "log", "npm", "node", "rg", "bwrap", "socat", "sandbox-exec", "cat", "sh", "bash"];

/**
 * A folder only this process writes, holding a link to the real file of
 * each helper the person's PATH would run (first found, as exec finds it):
 * while the walls are up it is this process's whole PATH, so no lookup by
 * name ever sees a folder, a link or a file a command could change. A
 * helper whose real file lies in such a folder is a refusal.
 */
export function helperFolder(pathVar: string | undefined, roots: string[], platform: NodeJS.Platform = process.platform): { dir: string } | { refused: string } {
  const fold = foldCase(platform);
  const rs = roots.map((r) => fold(realish(r)));
  const inside = (real: string) => rs.some((r) => within(fold(real), r));
  for (const fixed of [LAUNCHER, "/bin/cat", process.execPath]) {
    if (!chainOutside(fixed, roots, platform)) return { refused: `${fixed} is, or leads to, a file a command could change` };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-bin-"));
  if (inside(realish(dir))) {
    fs.rmSync(dir, { recursive: true, force: true });
    return { refused: "no folder outside the project for foldrun's own helpers" };
  }
  const dirs = (pathVar ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d));
  for (const program of HOST_HELPERS) {
    for (const d of dirs) {
      const full = path.join(/*turbopackIgnore: true*/ d, program);
      let real: string;
      try {
        if (!fs.statSync(/*turbopackIgnore: true*/ full).isFile()) continue;
        fs.accessSync(full, fs.constants.X_OK);
        real = fs.realpathSync.native(full);
      } catch {
        continue;
      }
      if (inside(real)) {
        fs.rmSync(dir, { recursive: true, force: true });
        return { refused: `${full} leads to ${real}, a file a command could change, and foldrun would run it outside the walls` };
      }
      fs.symlinkSync(real, path.join(/*turbopackIgnore: true*/ dir, program));
      break;
    }
  }
  return { dir: realish(dir) };
}

/** Answers gitProtected gave for each repository, with what each depends on — one per sandbox. */
/** One share of the repositories, for asking git about them side by side (gitProtectedOffThread): the ones whose
 *  place in the list is `index` modulo `of`; `done` gets each folder this share answered for. */
export type GitPart = { index: number; of: number; done?: string[]; repos?: string[]; given?: string[] };

export type GitCache = Map<string, { ctx: string; found: string; deps: string[]; ids: string[]; above: string[]; looked: string[]; sig: string; out: string[] }>;

/** One repository's kept answer: a GitCache value and, since FOL-619, `kept`: the program paths judged writable
 *  (protected; `looked` holds those judged not), both judged again on every hit, so the writable folders are not
 *  part of `ctx` (the session's temp folder differs every process); `env`: the names of the environment variables
 *  this answer read, their values part of `sig`. Optional in the type only (GitCache's own declaration is
 *  unchanged): an entry without them is never used. */
export type GitCacheEntry = (GitCache extends Map<string, infer V> ? V : never) & { kept?: string[]; env?: string[] };

/** The layout of a kept answer (in memory and on disk): a change to it, or to how an answer is found, is a new number. */
const GIT_CACHE_FORMAT = 1;
/** The most a git cache file may hold: past it the file is not read, and fewer answers are written. */
const GIT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const GIT_CACHE_MAX_ENTRIES = 4000;

let buildTag: string | null | undefined;
/** Which build of this code kept an answer: core's version and this module's own bytes, hashed. Answers kept by any
 *  other build are never used (null: nothing is read or written). */
function gitCacheBuild(): string | null {
  if (buildTag !== undefined) return buildTag;
  try {
    const file = fileURLToPath(import.meta.url);
    const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    let version = "";
    try {
      version = String((JSON.parse(fs.readFileSync(path.join(packageRoot(file, "@foldrun/core"), "package.json"), "utf8")) as { version?: unknown }).version ?? "");
    } catch {
      /* the hash alone */
    }
    buildTag = `${version}+${hash}`;
  } catch {
    buildTag = null;
  }
  return buildTag;
}

/** The folders every sandbox denies whatever its policy (DENY_READ), as this person's home names them; none when this
 *  process's HOME is not the account's own home (another session's "~/.foldrun" would be another folder). */
function alwaysDenied(): string[] {
  const h = home();
  return h && h === userHome() ? DENY_READ.map(expand) : [];
}

/**
 * Why `file` may not keep git's answers between processes (policy.gitCacheFile, FOL-619), or null. A kept answer
 * that names fewer paths than git would is a hole in the walls, so the file must be one only this person (or root)
 * can change, and no sandbox can: an absolute path, not in or through a folder a command may write (any of
 * `writeRoots`, by name or where it leads), inside a folder every sandbox denies whatever its policy (`denied`,
 * DENY_READ: ~/.foldrun — denied writes as well as reads, so neither this sandbox nor another session's on a folder
 * around it can change it, nor read what it holds; a policy's own denyRead is not enough, another session may not
 * have it: Codex), and in a folder whose every part, by where it really is, only this person or root can change.
 * The file is then used by that real path.
 */
export function gitCacheFileProblem(file: string, writeRoots: string[], platform: NodeJS.Platform = process.platform, denied: string[] = alwaysDenied()): string | null {
  const got = gitCacheFileAt(file, writeRoots, platform, denied);
  return "problem" in got ? got.problem : null;
}

/** gitCacheFileProblem's answer, with the path it checked: the file by its folder's real path, which is the one
 *  read and written (resolved once: a second lookup could land elsewhere, Codex). */
export function gitCacheFileAt(file: string, writeRoots: string[], platform: NodeJS.Platform = process.platform, denied: string[] = alwaysDenied()): { file: string } | { problem: string } {
  const r = (problem: string | null) => (problem ? { problem } : null);
  if (!path.isAbsolute(file)) return { problem: "is not an absolute path." };
  const fold = foldCase(platform);
  const dir = path.dirname(path.resolve(file));
  const spellings = [path.resolve(file), realish(file), dir, realish(dir)].map(fold);
  const roots = writeRoots.flatMap((r) => [path.resolve(r), realish(r)]).map(fold);
  if (spellings.some((c) => roots.some((x) => within(c, x)))) return { problem: "is in a folder a command may write." };
  // Inside a denied folder as the file system names both, case kept: on a case-sensitive volume a folder named
  // like a denied one in another case is another folder (Codex).
  const real = realish(dir);
  if (!denied.some((d) => within(real, realish(d)))) return { problem: "is not in a folder the walls keep commands from." };
  // Not a folder a command may write by its real path either.
  if (roots.some((x) => within(fold(real), x))) return { problem: "is in a folder a command may write." };
  // Every part of where it really is, no link anywhere on the way (the file is used by that path: Codex).
  return r(folderChainProblem(real, platform, true, true)) ?? { file: path.join(/*turbopackIgnore: true*/ real, path.basename(file)) };
}

/** Whether a macOS access list on `p` grants anything at all (reading included: a file whose answers may name a
 *  variable's value in a path is this person's alone). An unreadable answer counts as yes. */
function aclAllowsAnything(p: string): boolean {
  const r = spawnSync("/bin/ls", ["-lde", p], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0 || r.error) return true;
  return String(r.stdout)
    .split("\n")
    .slice(1)
    .some((line) => /^\s*\d+:/.test(line) && /\ballow\b/.test(line));
}

/** Whether a macOS access list on `p` lets anyone change it or what is in it — its contents, its names, its
 *  attributes, its access list or owner (any allow entry with such a right). An unreadable answer counts as yes. */
function aclAllowsChange(p: string): boolean {
  const r = spawnSync("/bin/ls", ["-lde", p], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0 || r.error) return true;
  return String(r.stdout)
    .split("\n")
    .slice(1)
    .some((line) => /^\s*\d+:/.test(line) && /\ballow\b/.test(line) && /\b(write|append|delete|delete_child|add_file|add_subdirectory|writeattr|writeextattr|writesecurity|chown)\b/.test(line));
}

/** Every slot an array of strings, read as for...of reads it (every() skips the holes of a sparse array). */
const allStrings = (x: unknown): x is string[] => {
  if (!Array.isArray(x)) return false;
  for (const y of x) if (typeof y !== "string") return false;
  return true;
};

/** One kept answer as read from a file: the exact fields of a GitCacheEntry, each of its type, copied into a new
 *  object; anything else is dropped. */
function gitCacheEntryOf(e: unknown): [string, GitCacheEntry] | null {
  if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== "string" || !path.isAbsolute(e[0])) return null;
  const r = e[1] as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const { ctx, found, sig, deps, ids, above, looked, out, kept, env } = r;
  if (typeof ctx !== "string" || typeof found !== "string" || typeof sig !== "string") return null;
  if (!allStrings(deps) || !allStrings(ids) || !allStrings(above) || !allStrings(looked) || !allStrings(out) || !allStrings(kept) || !allStrings(env)) return null;
  return [e[0], { ctx, found, deps: [...deps], ids: [...ids], above: [...above], looked: [...looked], sig, out: [...out], kept: [...kept], env: [...env] }];
}

/**
 * The answers kept in `file`, or null when it is not one to trust: not a regular file of this person's (a link is
 * not followed; checked on the open file), readable or writable by anyone else (mode or, on macOS, an access list),
 * linked elsewhere, past the size limit, not this format, or kept by another build. A malformed entry is dropped.
 * Every answer read still passes every check a fresh one does before it is used (gitProtected): a stale one is
 * asked again; only the file's owner could make one wrong.
 */
export function readGitCacheFile(file: string, platform: NodeJS.Platform = process.platform): GitCache | null {
  const build = gitCacheBuild();
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (!build || uid === null || !path.isAbsolute(file)) return null;
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  let text: string;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0 || st.nlink !== 1 || st.size > GIT_CACHE_MAX_BYTES) return null;
    // macOS: an access list is read by name, so the name must still be the file open here, checked after it (Codex).
    if (platform === "darwin") {
      if (aclAllowsAnything(file)) return null;
      const again = fs.lstatSync(file);
      if (again.dev !== st.dev || again.ino !== st.ino || !again.isFile()) return null;
    }
    const buf = Buffer.alloc(GIT_CACHE_MAX_BYTES + 1);
    let n = 0;
    for (;;) {
      const got = fs.readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > GIT_CACHE_MAX_BYTES) return null;
    }
    text = buf.toString("utf8", 0, n);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const top = j as { format?: unknown; version?: unknown; build?: unknown; entries?: unknown } | null;
  if (!top || typeof top !== "object" || top.format !== "foldrun-git-cache" || top.version !== GIT_CACHE_FORMAT || top.build !== build || !Array.isArray(top.entries)) return null;
  const cache: GitCache = new Map();
  for (const e of top.entries as unknown[]) {
    if (cache.size >= GIT_CACHE_MAX_ENTRIES) break;
    const got = gitCacheEntryOf(e);
    if (got) cache.set(got[0], got[1]);
  }
  return cache;
}

/** A cache's answers as the text compared to tell whether anything changed since it was read or written. */
export function gitCacheText(cache: GitCache): string {
  return JSON.stringify([...cache].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * Keep `cache` in `file` for the next process: this one's answers, then those already in the file for other folders
 * (another project's), within the limits. Written whole to a new file of this person's alone (0600, made fresh) in
 * the same folder, then renamed over the old one: a reader sees the old file or the new one, never part of one.
 * False when it could not be written; nothing else changes then.
 */
export function writeGitCacheFile(file: string, cache: GitCache, platform: NodeJS.Platform = process.platform): boolean {
  const build = gitCacheBuild();
  if (!build || !path.isAbsolute(file)) return false;
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  if (folderChainProblem(dir, platform, false, true)) return false;
  // The newest first (a map keeps the order entries were first set; those read from the file come first): a full
  // file still takes this folder's new repositories (Codex).
  const ours = [...(cache as Map<string, GitCacheEntry>)].reverse().filter(([, v]) => Array.isArray(v.kept) && Array.isArray(v.env));
  const mine = new Set(ours.map(([k]) => k));
  const theirs = [...(readGitCacheFile(file, platform) ?? [])].filter(([k]) => !mine.has(k));
  // Within both limits, entry by entry in that order: the bytes as well as the count (Codex).
  const keep: [string, GitCacheEntry][] = [];
  let bytes = 1024;
  for (const e of [...ours, ...theirs]) {
    if (keep.length >= GIT_CACHE_MAX_ENTRIES) break;
    const size = Buffer.byteLength(JSON.stringify(e)) + 1;
    if (bytes + size > GIT_CACHE_MAX_BYTES) continue;
    bytes += size;
    keep.push(e);
  }
  const text = JSON.stringify({ format: "foldrun-git-cache", version: GIT_CACHE_FORMAT, build, entries: keep });
  if (Buffer.byteLength(text) > GIT_CACHE_MAX_BYTES) return false;
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  } catch {
    return false;
  }
  try {
    fs.fchmodSync(fd, 0o600);
    // An access list the folder hands its new files (inherited) would let others read or change it: nothing written.
    if (platform === "darwin" && aclAllowsAnything(tmp)) throw new Error("the new file has an access list");
    fs.writeFileSync(fd, text);
    fs.closeSync(fd);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try {
      fs.closeSync(fd);
    } catch {
      /* closed already */
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* gone already */
    }
    return false;
  }
}

/**
 * Every path's inode, change and modify times, size and mode (or why it cannot be read), as one string:
 * null when one changed at or after `notAfter` (milliseconds), so a change git may not have seen is never
 * taken for one it did.
 */
function statSig(paths: string[], notAfter?: number): string | null;
function statSig(paths: string[]): string;
function statSig(paths: string[], notAfter?: number): string | null {
  const parts: string[] = [];
  for (const p of paths) {
    // The path itself and, through any links, what it leads to: a hooks folder reached by a link gains a
    // hook in the folder, not in the link (Codex round 18).
    for (const st of [fs.lstatSync, fs.statSync]) {
      try {
        const s = st(p, { bigint: true });
        if (notAfter !== undefined && (Number(s.ctimeMs) >= notAfter || Number(s.mtimeMs) >= notAfter)) return null;
        parts.push(`${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}:${s.mode}`);
      } catch (err) {
        parts.push(`-${(err as NodeJS.ErrnoException).code ?? "?"}`);
      }
    }
  }
  return parts.join("|");
}

/**
 * Which file each path is — device, inode, type — or why it cannot be read: its times and size left out.
 * Null when one changed at or after `notAfter`, judged from the same lstat as the identity kept.
 */
function idSig(paths: string[], notAfter?: number): string | null;
function idSig(paths: string[]): string;
function idSig(paths: string[], notAfter?: number): string | null {
  const parts: string[] = [];
  for (const p of paths) {
    try {
      const s = fs.lstatSync(p, { bigint: true });
      if (notAfter !== undefined && Number(s.ctimeMs) >= notAfter) return null;
      parts.push(`${s.dev}:${s.ino}:${s.mode & BigInt(0o170000)}`);
    } catch (err) {
      parts.push(`-${(err as NodeJS.ErrnoException).code ?? "?"}`);
    }
  }
  return parts.join("|");
}

/**
 * The git paths that run code on a later git command: the hooks (or the
 * folder core.hooksPath names) and every config file git reads (config,
 * config.worktree, included files) of the repository the project is in and
 * of every repository nested below it. Asked of git on the host, with a git
 * found on a trusted PATH. A question git cannot answer, a repository with
 * no git to ask, or a project too large to search, is an error, never an
 * empty answer: a hooks folder dropped by a failed lookup would be writable.
 */
export function gitProtected(cwd: string, pathVar = trustedPath(process.env.PATH, [cwd]), hostEnv: NodeJS.ProcessEnv = process.env, writeRoots: string[] = [cwd], cache?: GitCache, part?: GitPart): string[] {
  const out: string[] = [];
  // What git is handed (its PATH and the GIT_VARS of this shell): the same for every question below.
  const genv = gitEnv(hostEnv, pathVar);
  // What every answer below depends on besides the files: asked with other settings, nothing cached counts. The
  // rest of the environment is read through `env`, and each answer keeps the names it read (their values in its
  // sig): an answer kept on disk (policy.gitCacheFile) is used by a later process, whose shell differs in variables
  // no answer reads (SHLVL, TERM_SESSION_ID…). The home folders `expand` and `home` read are this process's.
  // `pathVar` itself is not part of it: the walls hand a new helper folder every process (helperFolder), and what
  // it decides — which git answers — is below, by the file it leads to (FOL-619). git's own PATH runs nothing
  // for the questions asked here.
  const ctx = cache ? JSON.stringify([GIT_CACHE_FORMAT, Object.entries(genv).filter(([k]) => k !== "PATH").sort(([a], [b]) => (a < b ? -1 : 1)), home(), userHome()]) : "";
  // Every variable an answer reads, by name; anything that lists them all makes the whole environment its own.
  let envSeen = new Set<string>();
  let envAll = false;
  const env: NodeJS.ProcessEnv = cache
    ? new Proxy(hostEnv, {
        get: (t, k) => {
          if (typeof k === "string") envSeen.add(k);
          return Reflect.get(t, k);
        },
        has: (t, k) => {
          if (typeof k === "string") envSeen.add(k);
          return Reflect.has(t, k);
        },
        getOwnPropertyDescriptor: (t, k) => {
          if (typeof k === "string") envSeen.add(k);
          return Reflect.getOwnPropertyDescriptor(t, k);
        },
        ownKeys: (t) => {
          envAll = true;
          return Reflect.ownKeys(t);
        },
      })
    : hostEnv;
  // Hashed: a variable may hold a secret (GIT_CONFIG_VALUE_0 an http.extraHeader), and an answer may be kept on disk.
  const envSig = (names: string[]) => sha256(JSON.stringify(names.map((n) => (Object.prototype.hasOwnProperty.call(hostEnv, n) && typeof hostEnv[n] === "string" ? hostEnv[n] : null))));
  const fold = foldCase(process.platform);
  // The nested repositories one walk found for every share (`given`), or this call's own walk: six shares each walking
  // a folder of 46,000 folders cost more than every git program (5 Dec 2026: one walk 3.6 s, the check 16 s with
  // every git answer cached).
  const repos = [cwd, ...(part?.given ?? nestedRepos(cwd))];
  // Which repositories this share found: every share must have found the same, or a repository the walk moved
  // between them could be asked by none (Codex).
  part?.repos?.push(...repos);
  const inRepo = repos.length > 1 || hasGitAbove(cwd) || looksBare(cwd);
  // A selector in the environment would point every question below at one
  // repository, whatever folder it is asked from.
  const selector = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS"].find((k) => hostEnv[k]);
  if (selector) throw new Error(`${selector} is set in this shell, so git would answer for that repository instead of the project's — unset it to use the local sandbox`);
  // A .git that is a file names the git folder: it is protected as well.
  for (const r of repos) for (const f of [".git", ...["hooks", "config", "config.worktree", "commondir", "gitdir"].map((x) => path.join(".git", x))]) out.push(path.join(r, f));
  const gitBin = which("git", pathVar, [cwd]);
  // Without git nothing can say which config files and hooks a later git
  // command would use (its includes, its global file): refused.
  const spellings = (p: string) => {
    const hops = linkHops(p);
    return [path.resolve(p), ...hops, realish(hops[hops.length - 1]!)];
  };
  if (!gitBin) throw new Error(inRepo ? "this project is a git repository, and no git was found to ask where its hooks and config are" : "no git was found to read git's settings (its config files may name files in the project)");
  // While an answer that may be kept is collected, every question is about the repository the first probe
  // named, by its folders: a .git pointer swapped meanwhile cannot make git answer for another (Codex 26–27).
  let pin: string[] = [];
  // `git --exec-path` comes from the git program and the environment alone, the same for every repository: asked
  // once a search (it was asked 49 times in a folder of 55 repositories, 4 Dec 2026). Only an answer git gave is
  // kept; a failure is asked again by the next repository (Codex). Config files are always read anew: no check here
  // can rule out a folder moved while git reads one (Codex, 4 Dec 2026).
  let execPathAnswer: { status: number | null; out: string; err: string } | null = null;
  const git = (dir: string, args: string[]) => {
    const execPath = args.length === 1 && args[0] === "--exec-path";
    if (execPath && execPathAnswer) return execPathAnswer;
    const r = gitAsk(dir, args);
    if (execPath && r.status === 0) execPathAnswer = r;
    return r;
  };
  const gitAsk = (dir: string, args: string[]) => {
    // The person's own git settings (XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL…)
    // decide what the next git command reads: ask with those, and nothing
    // that makes git load or run anything else.
    const r = spawnSync(/*turbopackIgnore: true*/ gitBin, [...pin, "-C", dir, ...args], { encoding: "utf8", timeout: 10_000, env: genv });
    return { status: r.status, out: r.stdout ?? "", err: (r.stderr || r.error?.message || "").trim().split("\n")[0] ?? "" };
  };
  const must = (dir: string, args: string[], what: string) => {
    const r = git(dir, args);
    if (r.status !== 0) throw new Error(`git could not say ${what} for ${dir}: ${r.err || `exit ${r.status}`}`);
    // Only git's own newline: a folder's name may end in a space (Codex round 29).
    return r.out.replace(/\n$/, "");
  };
  // Which git answers is part of every answer too (its own system config, its defaults): by path and by
  // file (Codex round 21).
  // And what that git says it is, and where its own programs are: a git behind a launcher (macOS's /usr/bin/git
  // runs the developer tools' one) changes with no change to the file named here, and an answer kept on disk
  // outlives the process by days (FOL-619). Exact words, or nothing kept.
  const gitSelf = () => {
    const v = spawnSync(/*turbopackIgnore: true*/ gitBin, ["--version"], { encoding: "utf8", timeout: 10_000, env: genv });
    const x = git(cwd, ["--exec-path"]);
    return v.status === 0 && x.status === 0 ? JSON.stringify([v.stdout, x.out]) : null;
  };
  const self = cache ? gitSelf() : null;
  // The git by the file it is (a link to it in a new helper folder each process is the same git), hashed like envSig.
  const gitReal = realish(gitBin);
  const asks = cache && self !== null ? sha256(`${ctx}\0${gitReal}\0${statSig([gitReal])}\0${self}`) : "";
  const rootsF = writeRoots.map((r) => fold(realish(r)));
  const inRoots = (x: string) => rootsF.some((r) => within(x, r));
  // A program path is the project's to plant when it, a link on the way to it, or where it leads is in a
  // folder a command may write — walked fresh each time it is asked.
  const writable = (at: string) => linkHops(at).some((h) => inRoots(fold(h))) || inRoots(fold(path.resolve(at)));
  const whichRepo = (dir: string): string => {
    // Exactly the lines asked for, each a whole path (only git's own newline taken off): a folder whose
    // name holds a newline is not kept at all (Codex round 28).
    const a = git(dir, ["rev-parse", "--is-bare-repository", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
    const lines = a.out.split("\n");
    if (a.status !== 0 || lines.length !== 4 || lines[3] !== "" || !["true", "false"].includes(lines[0]!)) return "";
    if (lines[0] === "true") return a.out;
    const b = git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel"]);
    const t = b.out.split("\n");
    return b.status === 0 && t.length === 2 && t[1] === "" && t[0] ? `${a.out}\0${b.out}` : "";
  };
  for (const [at, dir] of repos.entries()) {
    // Another share's repository: asked by that share (the paths above, every repository's .git, every share keeps).
    if (part && at % part.of !== part.index) continue;
    part?.done?.push(dir);
    // A .git folder git does not take for a repository (no HEAD in it — a folder of bare repositories
    // someone named .git, the report): git runs nothing from it and would answer for the repository
    // around it. Its paths are still kept from writes (above); there is nothing to ask git.
    if (dir !== cwd && inertGit(dir)) continue;
    // A nested .git link that leads nowhere (FOL-334): nothing there for git to read now; its paths, and
    // those at the link's target by the link's text, are kept from writes above.
    // Not when the folder is a bare repository itself: git takes it as one once the .git lookup fails (Codex).
    if (dir !== cwd && danglingGit(dir) && !looksBare(dir)) continue;
    // A nested repository whose folder is gone (a worktree another session removed mid-session): nothing there to
    // protect, and no reason to refuse every command because of it (measured 1 Dec 2026: .wt/web64-lesson, .wt/fol608-close).
    if (dir !== cwd && !fs.existsSync(dir)) continue;
    // A repository asked before, none of whose files changed since: the same answer (FOL-214 follow-up —
    // asking git is ~20 programs a repository, seconds a launch in a folder of repositories).
    // Which repository git takes this folder for is asked of git every time, in one or two programs: a
    // nearer one made above, a .git file pointed elsewhere, a folder made bare — what files cannot tell
    // (Codex rounds 19–20). Only what follows from that repository is kept.
    const asked = Date.now();
    pin = [];
    const found = cache ? whichRepo(dir) : "";
    const hit = (cache as Map<string, GitCacheEntry> | undefined)?.get(dir);
    // The program paths found not the project's are judged again, as a fresh answer would (Codex rounds
    // 19–24: any link made on the way, inside a link's target or before a `..`, is walked).
    // A nested repository must answer as itself (the check below): an answer kept when this folder was the project
    // itself, where that is not asked, is used for it as a nested one only when it does (Codex, FOL-619: answers are
    // shared between projects now).
    const asItself = () => {
      if (dir === cwd) return true;
      const [bareLine, gd] = found.split("\0")[0]!.split("\n");
      const topLine = found.split("\0")[1]?.split("\n")[0];
      const answered = bareLine === "true" ? gd : topLine;
      return !!answered && fold(realish(answered)) === fold(realish(dir));
    };
    if (hit && found && asks && hit.found === found && hit.ctx === asks && asItself() && Array.isArray(hit.kept) && Array.isArray(hit.env) && `${statSig(hit.deps)}#${idSig(hit.ids)}#${idSig(hit.above)}#${envSig(hit.env)}` === hit.sig && !hit.looked.some(writable) && hit.kept.every(writable)) {
      out.push(...hit.out);
      continue;
    }
    const start = out.length;
    let unsure = false;
    envSeen = new Set();
    envAll = false;
    // Pinned to what the probe found (cleared after this repository, below).
    if (found) {
      const [bareLine, gd] = found.split("\0")[0]!.split("\n");
      const topLine = found.split("\0")[1]?.split("\n")[0];
      pin = bareLine === "true" ? ["--git-dir", gd!] : topLine ? ["--git-dir", gd!, "--work-tree", topLine] : [];
    }
    // Paths looked at whose answer was "not to protect" (a program outside the writable folders): kept
    // against too, so one made to lead into the project later is asked again (Codex round 18).
    const looked: string[] = [];
    // And those whose answer was "protect": judged again too, so an answer found with other writable folders is
    // used only where it would be found the same now.
    const kept: string[] = [];
    // What the identity probe already said (whichRepo, two programs): bare or not, the git folder, the common
    // folder, the top — the same four answers the next four programs would give under the pin made from them
    // (FOL-619, 4 Dec 2026: four programs fewer a repository). Without it, they are asked as before.
    const known = found ? (() => {
      const [bareLine, gd, cd] = found.split("\0")[0]!.split("\n");
      const topLine = found.split("\0")[1]?.split("\n")[0];
      // A bare one is pinned by its git folder alone, so a change to non-bare would not show (Codex): asked as before.
      return gd && cd && bareLine === "false" && topLine ? { bare: false, dirs: [gd, cd], top: topLine } : null;
    })() : null;
    const probe = known ? { status: 0, out: `${known.bare}\n`, err: "" } : git(dir, ["rev-parse", "--is-bare-repository"]);
    // Only the project folder may be no repository (a nested one has a .git,
    // or is a bare one); its global and system config are still read below.
    let isRepo = true;
    if (probe.status !== 0) {
      if (/not a git repository/i.test(probe.err) && dir === cwd && !hasGitAbove(cwd) && !looksBare(cwd)) isRepo = false;
      else if (dir !== cwd && !fs.existsSync(dir)) {
        // It vanished between the listing and the question.
        pin = [];
        continue;
      } else throw new Error(`git could not read the repository at ${dir}: ${probe.err || `exit ${probe.status}`}`);
    }
    const bare = isRepo && probe.out.trim() === "true";
    const gitDirs: string[] = [];
    if (isRepo) {
      for (const [k, which] of ["--git-dir", "--git-common-dir"].entries()) {
        // The common folder is asked again under the pin (Codex): the pin names the git folder, not where its
        // commondir leads, which may have changed since the identity was asked — then nothing is guessed.
        const d = known && k === 0 ? known.dirs[0]! : must(dir, ["rev-parse", "--path-format=absolute", which], "the git folder");
        if (known && k === 1 && d !== known.dirs[1]) throw new Error(`the common git folder of ${dir} changed while it was read — try again`);
        gitDirs.push(d);
        for (const f of ["hooks", "config", "config.worktree", "commondir", "gitdir"]) out.push(path.join(/*turbopackIgnore: true*/ d, f));
      }
    }
    const top = !isRepo ? dir : bare ? gitDirs[0]! : known?.top ? known.top : must(dir, ["rev-parse", "--show-toplevel"], "the top folder");
    // A nested repository must answer as itself, not as the one around it.
    if (isRepo && dir !== cwd && fold(realish(bare ? gitDirs[0]! : top)) !== fold(realish(dir))) throw new Error(`git answered for ${top} when asked about ${dir}`);
    const hookBases = [top, ...gitDirs];
    const hooksAt = (h: string) => {
      const x = expand(h);
      // A relative one is taken from where git runs a hook: the work tree
      // for most, the git folder for those a push runs. Both.
      for (const d of path.isAbsolute(x) ? [x] : hookBases.map((b) => `${b}${path.sep}${x}`)) {
        out.push(d, ...linkHops(d));
        hookEntries(d);
      }
    };
    // Each hook that is a link: every hop to the script it runs.
    const hookEntries = (d: string) => {
      let names: string[];
      try {
        names = fs.readdirSync(d);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return;
        throw new Error(`the hooks folder ${d} could not be listed (${code ?? String(err)})`);
      }
      for (const n of names) out.push(`${d}${path.sep}${n}`, ...linkHops(`${d}${path.sep}${n}`));
    };
    for (const d of gitDirs) hookEntries(path.join(d, "hooks"));
    // `config --get` exits 1 for "not set": that is an answer.
    const hooks = git(dir, ["config", "--type=path", "--get", "core.hooksPath"]);
    if (hooks.status === 0 && hooks.out.trim()) hooksAt(hooks.out.trim());
    else if (hooks.status !== 1) throw new Error(`git could not say core.hooksPath for ${dir}: ${hooks.err || `exit ${hooks.status}`}`);
    // Every file git took its settings from, then each one read on its own
    // with every include it names followed — conditional ones too, active
    // or not, there or not yet: what they say could apply tomorrow.
    const origins = git(dir, ["config", "--list", "--show-origin", "--name-only", "-z"]);
    if (origins.status !== 0) throw new Error(`git could not list the config files of ${dir}: ${origins.err || `exit ${origins.status}`}`);
    const files = new Set<string>();
    const parts = origins.out.split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]!.startsWith("file:")) files.add(textJoin(dir, expand(parts[i]!.slice(5))));
    for (const d of gitDirs) for (const f of ["config", "config.worktree"]) files.add(path.join(/*turbopackIgnore: true*/ d, f));
    // The global and system files wherever this shell says they are, there
    // or not, empty or not: they apply to every later git command.
    for (const f of [env.GIT_CONFIG_GLOBAL, env.GIT_CONFIG_SYSTEM, path.join(env.XDG_CONFIG_HOME || path.join(home(), ".config"), "git", "config"), path.join(home(), ".gitconfig")]) {
      if (f) files.add(textJoin(dir, expand(f)));
    }
    for (const v of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) {
      const r = git(dir, ["var", v]);
      // An older git that cannot say where these are (2.39 has no `var GIT_CONFIG_SYSTEM`): a file made
      // there later would not be watched, so this answer is not kept (Codex round 30).
      // Exit 1 with nothing said is "none" (GIT_CONFIG_NOSYSTEM): an answer. A usage error (129) is not.
      if (r.status !== 0 && !(r.status === 1 && !r.err)) unsure = true;
      if (r.status === 0) for (const f of r.out.split("\n").map((x) => x.trim()).filter(Boolean)) files.add(textJoin(dir, expand(f)));
    }
    const queue = [...files];
    // The person's PATH as their own git will have it ('' and '.' are the
    // folder git runs in).
    // And git's own folder of programs (git-<name>): where this shell's
    // GIT_EXEC_PATH says, and where git says it is.
    const execPath = git(dir, ["--exec-path"]);
    const personDirs = [...(env.PATH ?? "").split(path.delimiter), env.GIT_EXEC_PATH ?? "", execPath.status === 0 ? execPath.out.trim() : ""]
      .map((d, i, all) => (d === "" && i >= all.length - 2 ? null : d === "" || d === "." ? top : textJoin(top, d)))
      .filter((d): d is string => d !== null);
    const protectWord = (key: string, x: string) => {
      const bare = !x.includes("/");
      // A bare name is a program looked up on the person's PATH: in each
      // folder of it a command may write, that name is theirs to plant.
      const viaPath = bare ? personDirs.map((d) => `${d}${path.sep}${x}`) : [];
      for (const at of [...(path.isAbsolute(x) ? [x] : hookBases.map((b) => `${b}${path.sep}${x}`)), ...viaPath]) {
        // In a writable folder by its name, by where it leads, or by a
        // link on the way: each of those can be swapped.
        const hops = linkHops(at);
        if (!writable(at)) {
          looked.push(at);
          continue;
        }
        if (/[*?[]/.test(x)) throw new Error(`the git setting ${key} names files in the project by a pattern (${x}), and which ones it runs cannot be told`);
        kept.push(at);
        out.push(at, ...hops);
      }
    };
    const consider = (key: string, value: string, from: string, rawKey = key): void => {
      if (/^include(if\..*)?\.path$/.test(key) && value) {
        const t = expand(value);
        const target = textJoin(from, t);
        if (!files.has(target)) {
          files.add(target);
          queue.push(target);
        }
      } else if (key === "core.hookspath" && value) hooksAt(value);
      else if (PROGRAM_KEY.test(key)) {
        // A setting that runs a program: every word of it, as a file in the
        // work tree or a git folder, is code a later git command may run on
        // the host. Variables are taken from this shell first.
        // The words as a shell reads them (quotes, escapes, variables from
        // this shell, expanded only where the shell would), and crude splits
        // of the raw and the expanded text besides, each quoted group whole:
        // a name is protected in every spelling it could be read in.
        // An alias's leading ! is git's, not part of the command.
        const raw = value;
        value = value.replace(/^\s*!/, "");
        const expanded = value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_m, n: string) => env[n] ?? "");
        const crude = (t: string) => t.split(/[\s|;&<>()`'"]+/);
        const quoted = [...value.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "");
        const all = [...shellWords(value, env), ...crude(value), ...crude(expanded), ...quoted].filter(Boolean);
        // `NAME=value prog`: the value may be a path too; the whole word stays.
        // The whole value too: some settings are one literal program path
        // (GIT_SSH, gpg.program), spaces and all.
        const words = [...all, raw, value, value.trim(), ...all.filter((w) => w.includes("=")).map((w) => w.slice(w.indexOf("=") + 1))].filter(Boolean);
        // A helper named without a path is git-credential-<name>; an alias
        // that is not a shell command runs git-<name> when it is no builtin.
        const first = shellWords(value, env)[0];
        if (first && !first.includes("/") && !raw.trimStart().startsWith("!")) {
          if (/^credential(\..+)?\.helper$/.test(key)) words.push(`git-credential-${first}`);
          if (key.startsWith("alias.")) words.push(`git-${first}`);
        }
        // Each word as written (a quoted ~ is a folder named ~) and with ~
        // taken as home (an unquoted one).
        for (const x of [...new Set(words.flatMap((w) => [w, expand(w)]))]) protectWord(key, x);
      }
      // A remote helper: git runs git-remote-<transport>, found by name.
      const helper = remoteHelper(rawKey, value);
      if (helper) protectWord(key, `git-remote-${helper}`);
    };
    // Settings given in this shell's environment count as a file's do.
    const count = Number(env.GIT_CONFIG_COUNT ?? 0);
    const envPathKey = /^(include(if\..*)?\.path|core\.hookspath)$/i;
    for (let i = 0; i < (Number.isInteger(count) ? count : 0); i++) {
      const k = env[`GIT_CONFIG_KEY_${i}`];
      if (k && envPathKey.test(k) && /^~[^/]/.test(env[`GIT_CONFIG_VALUE_${i}`] ?? "")) unsure = true;
      if (k && !envPathKey.test(k)) consider(k.toLowerCase(), env[`GIT_CONFIG_VALUE_${i}`] ?? "", dir, k);
    }
    // Those path settings as git expands them, from every scope (the
    // environment's "command line" one included).
    const typedAll = git(dir, ["config", "--show-origin", "--type=path", "-z", "--get-regexp", "^(include(if\\..*)?\\.path|core\\.hookspath)$"]);
    if (typedAll.status !== 0 && typedAll.status !== 1) throw new Error(`git could not expand its path settings for ${dir}: ${typedAll.err || `exit ${typedAll.status}`}`);
    if (typedAll.status === 0) {
      const q = typedAll.out.split("\0");
      for (let i = 0; i + 1 < q.length; i += 2) {
        if (!q[i]!.startsWith("command line:")) continue; // files are read below
        const entry = q[i + 1]!;
        const nl = entry.indexOf("\n");
        consider((nl < 0 ? entry : entry.slice(0, nl)).toLowerCase(), nl < 0 ? "" : entry.slice(nl + 1), dir);
      }
    }
    // Programs this shell's environment hands git (or what git starts).
    for (const k of ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_PAGER", "GIT_EXTERNAL_DIFF", "GIT_PROXY_COMMAND", "EDITOR", "VISUAL", "PAGER"]) {
      const v = env[k];
      if (v) consider("core.pager", v, top);
    }
    while (queue.length) {
      const f = queue.shift()!;
      out.push(f, ...linkHops(f));
      if (!fs.existsSync(f)) continue;
      const r = git(dir, ["config", "-f", f, "--list", "-z"]);
      if (r.status !== 0) throw new Error(`git could not read ${f}: ${r.err || `exit ${r.status}`}`);
      const pathKey = /^(include(if\..*)?\.path|core\.hookspath)$/;
      for (const entry of r.out.split("\0")) {
        if (!entry) continue;
        const nl = entry.indexOf("\n");
        const rawKey = nl < 0 ? entry : entry.slice(0, nl);
        const key = rawKey.toLowerCase();
        // `~name/…`: git takes that person's home from the account database, which no file here shows changing —
        // asked every time, never kept (Codex, FOL-619).
        if (pathKey.test(key) && /^~[^/]/.test(nl < 0 ? "" : entry.slice(nl + 1))) unsure = true;
        if (pathKey.test(key)) continue; // below, as git expands them
        consider(key, nl < 0 ? "" : entry.slice(nl + 1), path.dirname(f), rawKey);
      }
      // Include and hooks paths as git itself expands them (~, ~user,
      // %(prefix)/): its answer, or a refusal when it cannot give one.
      const typed = git(dir, ["config", "-f", f, "--type=path", "-z", "--get-regexp", "^(include(if\\..*)?\\.path|core\\.hookspath)$"]);
      if (typed.status !== 0 && typed.status !== 1) throw new Error(`git could not expand the paths in ${f}: ${typed.err || `exit ${typed.status}`}`);
      if (typed.status === 0) {
        for (const entry of typed.out.split("\0")) {
          if (!entry) continue;
          const nl = entry.indexOf("\n");
          consider((nl < 0 ? entry : entry.slice(0, nl)).toLowerCase(), nl < 0 ? "" : entry.slice(nl + 1), path.dirname(f));
        }
      }
    }
    // A folder that is no repository could become one (a bare one: HEAD, config and objects where it
    // stands) with nothing below changing: that answer is asked every time (Codex round 18).
    if (cache && !isRepo) cache.delete(dir);
    else if (cache) {
      // Kept against every path this answer came from: each file git read (config, includes, the global and
      // system ones, there or not), the hooks folders and what is in them, each link on the way — all of
      // them kept from writes by the answer itself, so only the person can change one, and a change moves
      // its inode, ctime, mtime, size or mode. The folders — the repository, its top, its .git and git
      // folders — by which they are (device, inode, type) only: git writes in them on every commit, a new
      // file lands in them, and neither changes an answer; a folder swapped for another does. A .git that
      // is a file (a worktree's pointer) is read by git, so in full. A file changed since this repository
      // was asked is not trusted to have been seen ("racy git", as git's index does it): nothing is cached
      // then, and it is asked again next time.
      const mine = out.slice(start);
      // The .git where it was asked and at the top (one started below a worktree's top reads the top's
      // pointer, Codex round 25): a pointer file is read by git, so in full; a folder by identity.
      const pointers: string[] = [];
      const dotGits: string[] = [];
      for (const g of new Set([path.join(dir, ".git"), path.join(top, ".git")])) {
        let file = false;
        try {
          file = fs.lstatSync(g).isFile();
        } catch {
          /* none: by identity below */
        }
        (file ? pointers : dotGits).push(g);
      }
      // Started below the top: the folders above, up to the top, are outside what a command may write; one
      // that changed while this was asked (a .git put in it and taken away) is not trusted to have been
      // seen (Codex round 26). Later changes there are git's to answer (whichRepo, every launch).
      const above: string[] = [];
      if (fold(realish(dir)) !== fold(realish(top))) {
        for (let a = path.dirname(path.resolve(dir)); ; a = path.dirname(a)) {
          above.push(a);
          if (fold(realish(a)) === fold(realish(top)) || path.dirname(a) === a) break;
        }
      }
      // The git folders too: one swapped and put back while this was asked would leave the other's answer
      // (Codex round 28). Git writes in them on every commit: a launch right after one is just not kept.
      // And the work tree's folders themselves: one swapped and put back meanwhile likewise (Codex round 29);
      // a launch right after a file is made where it was asked is just not kept.
      // Not the folders that hold the top: they change whenever anything is made beside the project, which
      // would keep nothing in a busy folder, and only the person can rename one and put it back within the
      // second the repository is asked — the sandbox writes none of them (accepted, Codex round 30).
      const aged = [...new Set([dir, top, ...above, ...gitDirs, ...dotGits])].filter((x) => !pointers.includes(x));
      const ids: string[] = [];
      const deps = [...new Set([...pointers, ...mine])];
      const files = statSig(deps, asked - 1000);
      // And git still takes the folder for the same repository it was asked about: one pointed elsewhere
      // and back while it was asked would leave another repository's answer here (Codex round 24); the
      // pointer files changed meanwhile are refused by the racy rule above.
      const aboveSig = idSig(aged, asked - 1000);
      pin = [];
      // The variables this answer read, by name (all of them when something listed them).
      const envNames = (envAll ? Object.keys(hostEnv) : [...envSeen]).sort();
      if (files !== null && found && asks && !unsure && aboveSig !== null && whichRepo(dir) === found) (cache as Map<string, GitCacheEntry>).set(dir, { ctx: asks, found, deps, ids, above: aged, looked: [...new Set(looked)], kept: [...new Set(kept)], env: envNames, sig: `${files}#${idSig(ids)}#${aboveSig}#${envSig(envNames)}`, out: mine });
      else cache.delete(dir);
    }
  }
  // Each by the name git uses, by every link on the way and by where it
  // lands as the kernel walks it (`..` after a link included).
  return [...new Set(out.flatMap(spellings))];
}

/** What git needs to answer about its config, from the person's
 *  environment: where config lives and which repository, never a variable
 *  that makes a program load a library or run a file. */
const GIT_VARS = /^(HOME|LANG|LC_ALL|XDG_CONFIG_HOME|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS|GIT_CEILING_DIRECTORIES|GIT_DISCOVERY_ACROSS_FILESYSTEM)$/;
function gitEnv(from: NodeJS.ProcessEnv, pathVar: string): NodeJS.ProcessEnv {
  const out: Record<string, string> = { PATH: pathVar };
  for (const [k, v] of Object.entries(from)) if (typeof v === "string" && GIT_VARS.test(k)) out[k] = v;
  return out as NodeJS.ProcessEnv;
}

/** A shell line's words, as the shell reads them: quotes and backslash
 *  escapes taken, `$NAME` / `${NAME}` taken from `env` outside single
 *  quotes, split at blanks and the shell's operators. */
export function shellWords(t: string, env: Record<string, string | undefined> = {}): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  const variable = (i: number): [string, number] | null => {
    const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(t.slice(i));
    return m ? [env[m[1] ?? m[2]!] ?? "", m[0].length] : null;
  };
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
      continue;
    }
    if (c === "$") {
      const v = variable(i);
      if (v) {
        cur += v[0];
        i += v[1] - 1;
        continue;
      }
    }
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === "\\" && i + 1 < t.length) cur += t[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    else if (c === "\\" && i + 1 < t.length) cur += t[++i];
    else if (/[\s|;&<>()`]/.test(c)) {
      if (cur) out.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/** The transport a remote setting makes git run git-remote-<it> for, or
 *  null: `remote.<n>.vcs`, a `<transport>::address` URL, a scheme git does
 *  not speak itself, and the same in a `url.<base>.insteadOf` base. */
export function remoteHelper(key: string, value: string): string | null {
  // Section and variable names ignore case; a subsection (the rewrite
  // base) and the transport keep theirs, as git keeps them.
  if (/^remote\..+\.vcs$/i.test(key)) return value.trim() || null;
  let url: string | null = null;
  if (/^remote\..+\.(url|pushurl)$/i.test(key)) url = value;
  const rewrite = /^url\.(.+)\.(insteadof|pushinsteadof)$/i.exec(key);
  if (rewrite) url = rewrite[1]!;
  if (!url) return null;
  const helper = /^([A-Za-z][A-Za-z0-9+.-]*)::/.exec(url);
  if (helper) return helper[1]!;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
  if (scheme && !["ssh", "git", "file", "git+ssh", "ssh+git"].includes(scheme[1]!.toLowerCase())) return scheme[1]!;
  return null;
}

/** Settings whose value git runs as a program (or a hook folder). */
const PROGRAM_KEY =
  /(command|cmd|program|helper|driver|textconv|editor|pager|askpass|hook|proxy|process|clean|smudge|fsmonitor|difffilter|browser|external|variant|receivepack|uploadpack|smtpserver|httpd)$|^submodule\..+\.update$|^(core\.(fsmonitor|pager|editor|sshcommand|askpass|gitproxy)|sequence\.editor|diff\.external|diff\..+\.(textconv|command)|merge\..+\.driver|filter\..+\.(clean|smudge|process)|credential(\..+)?\.helper|gpg(\..+)?\.program|alias\..+|uploadpack\.packobjectshook|interactive\.difffilter|pager\..+|web\.browser|browser\..+\.(cmd|path)|man\..+\.(cmd|path)|(merge|diff)tool\..+\.(cmd|path))$/;

/** A bare repository: HEAD, objects/ and refs/ with no work tree. HEAD by lstat, as git takes it: a file,
 *  or a link (git's old symbolic HEAD, `HEAD -> refs/heads/main`) even when the branch it names has no
 *  commit yet and the link leads nowhere (FOL-334: a dangling HEAD hid the repository). */
function looksBare(dir: string): boolean {
  try {
    if (!headLike(path.join(dir, "HEAD"))) return false;
    // objects/ and refs/ where git looks for them: beside HEAD, or in the folder `commondir` names (a linked
    // worktree's git folder), as git's own is_git_directory checks (Codex on FOL-334).
    let common = dir;
    const cd = path.join(dir, "commondir");
    let fd = -1;
    try {
      // Opened once, never through a link and never waiting on a FIFO; checked and read on that one descriptor,
      // so a swap or a file that grows between a look and a read changes nothing (Codex).
      fd = fs.openSync(cd, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
      // None: objects/ and refs/ beside HEAD. Anything else (a link, no access) cannot be inspected: a repository.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return true;
    }
    if (fd >= 0) {
      let raw: Buffer;
      try {
        // Read only as a small regular file: a FIFO or a huge file would stall the scan (Codex). Anything else
        // cannot be inspected, so the folder is counted as a repository and git is asked about it.
        if (!fs.fstatSync(fd).isFile()) return true;
        const buf = Buffer.alloc(4097);
        const got = fs.readSync(fd, buf, 0, buf.length, 0);
        if (got > 4096) return true;
        raw = buf.subarray(0, got);
      } finally {
        fs.closeSync(fd);
      }
      // Git takes the path's bytes as they are: one that is not UTF-8 cannot be followed here, so a repository (Codex).
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      } catch {
        return true;
      }
      // Trimmed and resolved as git does: every trailing CR/LF off, `..` taken through the file system (Codex).
      const named = text.replace(/[\r\n]+$/, "");
      if (named) common = realish(path.isAbsolute(named) ? named : `${dir}${path.sep}${named}`);
    }
    return fs.statSync(path.join(common, "objects")).isDirectory() && fs.statSync(path.join(common, "refs")).isDirectory();
  } catch {
    return false;
  }
}

/** A HEAD as git takes one: a file, or git's old symbolic link into refs/ — leading nowhere too, as on a
 *  branch with no commit yet (FOL-334). A link anywhere else is no HEAD to git. */
function headLike(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    if (st.isFile()) return true;
    return st.isSymbolicLink() && fs.readlinkSync(p).startsWith("refs/");
  } catch {
    return false;
  }
}

/** A `.git` here that git does not read as a repository: a folder with no HEAD file, not bare itself. */
function inertGit(dir: string): boolean {
  try {
    const st = fs.lstatSync(path.join(dir, ".git"));
    if (!st.isDirectory()) return false;
    // A HEAD that is a link into refs/ leading nowhere is still a HEAD to git (FOL-334).
    return !headLike(path.join(dir, ".git", "HEAD")) && !looksBare(dir);
  } catch {
    return false;
  }
}

/** A `.git` here that is a link leading nowhere (its target not there, or a loop). */
function danglingGit(dir: string): boolean {
  const g = path.join(dir, ".git");
  try {
    if (!fs.lstatSync(g).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    fs.statSync(g);
    return false;
  } catch {
    return true;
  }
}

/** Whether a path is there at all, a dangling link included. */
function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** A `.git` that is only what the sandbox's mount points leave: a real folder (not a link) holding
 *  nothing but an empty `hooks` folder and empty regular files named for the protected git paths.
 *  No HEAD, objects or refs in any form, so no git reads it as a repository (FOL-333). */
function onlyMountPoints(dir: string): boolean {
  const g = path.join(dir, ".git");
  try {
    if (!fs.lstatSync(g).isDirectory()) return false;
    for (const name of fs.readdirSync(g)) {
      const st = fs.lstatSync(path.join(g, name));
      if (name === "hooks" && st.isDirectory() && fs.readdirSync(path.join(g, name)).length === 0) continue;
      if (["config", "config.worktree", "commondir", "gitdir"].includes(name) && st.isFile() && st.size === 0) continue;
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether `dir` or a folder above it holds a `.git`. */
function hasGitAbove(dir: string): boolean {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    // The sandbox's own mount points are passed over: on Linux the write-denied <project>/.git/hooks and
    // .git/config of a project that is no repository leave an empty .git while the walls are up, and the
    // next launch then refused every command (FOL-333). Only exactly that — nothing git could ever take
    // for a repository — is passed over; its paths are still kept from writes by gitProtected.
    // lstat: a .git link that leads nowhere yet counts too — what it names could become a repository (Codex).
    if (lexists(path.join(d, ".git")) && !(d === path.resolve(dir) && onlyMountPoints(d))) return true;
    if (path.dirname(d) === d) return false;
  }
}

/** Whether a folder is gone, or is no longer a folder (lstat: a link put in its place is not one). */
function goneFolder(dir: string): boolean {
  try {
    return !fs.lstatSync(dir).isDirectory();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/** Folders below `cwd` that hold a repository of their own (a `.git`).
 *  Links are not followed. A folder that cannot be read, or a project past
 *  the depth or size limit, is an error: a repository missed is a hooks
 *  folder left writable. */
function nestedRepos(cwd: string, marks?: Map<string, number>, doubt?: string[]): string[] {
  const found: string[] = [];
  const stack: { dir: string; depth: number }[] = [{ dir: cwd, depth: 0 }];
  const count = { seen: 0 };
  while (stack.length) {
    const { dir, depth } = stack.pop()!;
    if (++count.seen > GIT_SEARCH_DIRS) throw new Error(`the project has more than ${GIT_SEARCH_DIRS} folders to search for nested git repositories`);
    let entries: fs.Dirent[];
    try {
      // Its time before it is listed: anything added after changes it, and the check compares it again (marks).
      if (marks && !marks.has(dir)) marks.set(dir, fs.lstatSync(dir).ctimeMs);
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // Gone since its parent was listed (another program's temp folder: a pre-push hook's checkout, 4 Dec 2026, made
      // the sandbox refuse to open): nothing there holds a repository now, and the search before each command sees
      // one made later. Only when the folder itself is gone or no longer a folder, never the project folder (Codex).
      const code = (err as NodeJS.ErrnoException).code;
      if (dir !== cwd && (code === "ENOENT" || code === "ENOTDIR") && goneFolder(dir)) continue;
      throw new Error(`${dir} could not be searched for nested git repositories (${code ?? String(err)})`);
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === ".git") {
        // A .git git does not read as a repository may still hold bare ones (the report: a folder of
        // them named .git): those are asked about like any other repository (Codex).
        if (inertGit(dir)) stack.push({ dir: path.join(dir, ".git"), depth: depth + 1 });
        // Passed over as a repository's own: asked again by the check, since one that stops being one (its HEAD gone)
        // is searched by a fresh walk without its folder changing (Codex). "\0" marks it in the same list.
        else doubt?.push(`\0${dir}`);
        continue;
      }
      const sub = path.join(dir, e.name);
      // Its change time (ctime: no program sets it back, as tar or rsync set mtime back; Codex) before it is asked
      // whether it is a repository, and kept when it is listed later: a repository made in it after this question
      // changes it, whatever this walk decided (Codex).
      if (marks) {
        try {
          marks.set(sub, fs.lstatSync(sub).ctimeMs);
        } catch {
          marks.set(sub, -1);
        }
      }
      // lstat: a .git link that leads nowhere yet is a repository-to-be (FOL-334), as hasGitAbove counts it.
      if (lexists(path.join(sub, ".git")) || looksBare(sub)) found.push(sub);
      // A HEAD that was not a repository yet: its commondir file can make it one without changing the folder (Codex),
      // so the check asks it again.
      else if (doubt && headLike(path.join(sub, "HEAD"))) doubt.push(sub);
      if (depth + 1 >= GIT_SEARCH_DEPTH) {
        // Counted like any folder read (Codex): the cap is on every read, the boundary's too.
        if (++count.seen > GIT_SEARCH_DIRS) throw new Error(`the project has more than ${GIT_SEARCH_DIRS} folders to search for nested git repositories`);
        let deeper: fs.Dirent[];
        try {
          deeper = fs.readdirSync(sub, { withFileTypes: true });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if ((code === "ENOENT" || code === "ENOTDIR") && goneFolder(sub)) continue;
          throw err;
        }
        if (deeper.some((x) => x.isDirectory())) throw new Error(`the project's folders go deeper than ${GIT_SEARCH_DEPTH} levels (${sub})`);
        continue;
      }
      stack.push({ dir: sub, depth: depth + 1 });
    }
  }
  return found;
}


/** A `.git/hooks`, `.git/config` or `.git/config.worktree` anywhere below:
 *  a repository made later. */
const NESTED_GIT = new RegExp(`(^|\\${path.sep})\\.git\\${path.sep}(hooks(\\${path.sep}|$)|config$|config\\.worktree$|commondir$)`, "i");

/** The in-process half of the policy: what the file tools may touch. Pure
 *  but for the paths it is given, so it is tested without a sandbox. */
export function fileRules(policy: LocalSandboxPolicy, tmp: string, protectedWrites: string[] = [], platform: NodeJS.Platform = process.platform) {
  const fold = foldCase(platform);
  const writable = [policy.cwd, tmp].map(realish);
  // Each deny by the name it was given and by where it leads today: a link
  // there now, replaced later by the real file, stays denied.
  const given = [...DENY_READ, ...accountHomeDenies(), ...(policy.denyRead ?? [])].map((p) => path.resolve(expand(p)));
  const denied = [...new Set([...given, ...given.map((p) => realish(p))].map(fold))];
  const builtIn = DENY_READ.map((p) => path.resolve(/*turbopackIgnore: true*/ expand(p)));
  const credentials = [...new Set([...builtIn, ...builtIn.map((p) => realish(p))].map(fold))];
  const noWrite = [...new Set([...protectedWrites.map((p) => path.resolve(p)), ...protectedWrites.map((p) => realish(p))].map(fold))];
  // One reading for both answers, so "why" never disagrees with "may it" (FOL-620).
  const whyNoWrite = (file: string): WriteRefusal | null => {
    const real = realish(file);
    const names = [fold(path.resolve(file)), fold(real)];
    if (names.some((f) => credentials.some((d) => within(f, d)))) return "credential";
    if (names.some((f) => denied.some((d) => within(f, d)))) return "protected";
    if (names.some((f) => noWrite.some((d) => within(f, d)))) return "git";
    if (NESTED_GIT.test(real)) return "git";
    return writable.some((root) => within(real, root)) ? null : "outside";
  };
  return {
    canRead: (file: string) => {
      const names = [fold(path.resolve(file)), fold(realish(file))];
      return !names.some((f) => denied.some((d) => within(f, d)));
    },
    canWrite: (file: string) => whyNoWrite(file) === null,
    whyNoWrite,
  };
}

/** Ubuntu 24.04+ restricts unprivileged user namespaces through AppArmor,
 *  and bubblewrap then cannot start. */
export function appArmorRestrictsUserns(read = (f: string) => fs.readFileSync(f, "utf8")): boolean {
  try {
    return read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").trim() === "1";
  } catch {
    return false;
  }
}

/** The fix for that block: bubblewrap alone may make namespaces, the rest of the
 *  system stays restricted. Never "turn the restriction off" (the sysctl).
 *  Not Ubuntu's own bwrap-userns-restrict profile: it lets bwrap start but takes
 *  the capabilities away inside, and the sandbox's seccomp step needs one more
 *  namespace there ("nested userns is capability-restricted") — tried on Ubuntu
 *  24.04, 25 Nov 2026; that profile is also only in apparmor-profiles, which
 *  minimal and cloud images leave out. */
export function apparmorHint(bwrap = "/usr/bin/bwrap"): string {
  const head = "Ubuntu restricts unprivileged user namespaces, so bubblewrap cannot start. ";
  // Only the packaged binary gets a command: a root-owned path with nothing to quote (Codex).
  if (bwrap !== "/usr/bin/bwrap" && bwrap !== "/bin/bwrap")
    return head + `foldrun found bubblewrap at ${bwrap}, not the system's: put the distribution's first (sudo apt-get install bubblewrap, /usr/bin/bwrap), then run foldrun code again for the fix.`;
  const file = "/etc/apparmor.d/foldrun-bwrap";
  return (
    head +
    "An administrator may let bubblewrap make them again, as Ubuntu did before 24.04 — " +
    `for every user of this machine who can run ${bwrap}, not only foldrun; the restriction stays on for every other program: ` +
    `test ! -e ${file} && printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile foldrun-bwrap ${bwrap} flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee ${file} >/dev/null && sudo apparmor_parser -r ${file}` +
    " (it writes nothing if that file exists). If sudo aa-status lists bwrap-userns-restrict, that profile wins and starts bwrap without the capabilities the sandbox needs inside: remove it first (sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict && sudo rm /etc/apparmor.d/bwrap-userns-restrict)."
  );
}
/** The hint for the packaged bwrap, for callers that do not know which one runs. */
export const APPARMOR_HINT = apparmorHint();

/** Inside a container: its runtime, not the host, decides whether user
 *  namespaces may be made — and Docker's default profile refuses them. A host
 *  setting read through /proc (AppArmor's) says nothing about that, so the
 *  Ubuntu tip is wrong there (bench, 25 Nov 2026). */
export function inContainer(exists = (f: string) => fs.existsSync(f), read = (f: string) => fs.readFileSync(f, "utf8")): boolean {
  if (exists("/.dockerenv") || exists("/run/.containerenv")) return true;
  try {
    return /docker|containerd|kubepods|libpod|lxc/.test(read("/proc/1/cgroup"));
  } catch {
    return false;
  }
}

/** The fix inside a container. Never "turn the walls off" as the only way. */
export const CONTAINER_HINT =
  "Inside a container, its runtime blocks the user namespaces bubblewrap needs (Docker's default profile does). Run foldrun code on the machine itself, " +
  "or /permissions sandbox off (every command is then asked) — or /where cloud, a sandbox on the platform.";

/** How to install what the backend needs, per OS. */
function installHint(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "Install ripgrep: brew install ripgrep";
  return "Install bubblewrap, socat and ripgrep: sudo apt-get install bubblewrap socat ripgrep (dnf / pacman: the same names)";
}

/** A process and everything it started, the root first. */
export function treePids(pid: number): number[] {
  const table = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const kids = new Map<number, number[]>();
  for (const line of (table.stdout ?? "").split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!p || pp === undefined || Number.isNaN(pp)) continue;
    kids.set(pp, [...(kids.get(pp) ?? []), p]);
  }
  const all: number[] = [];
  const walk = (p: number) => {
    all.push(p);
    for (const c of kids.get(p) ?? []) walk(c);
  };
  walk(pid);
  return all;
}

/** End a process and every process below it (SIGKILL), found from the
 *  process table: a server's children do not outlive it. */
export function killTree(pid: number): void {
  const all = treePids(pid);
  for (const p of all.reverse()) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

/** One word for a shell, single-quoted. */
export const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The environment the probe starts from: a program needs these, and none
 *  of them is a secret. */
export function bareEnv(from: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "SHELL"]) if (typeof from[k] === "string") out[k] = from[k]!;
  return { ...out, ...extra };
}

type Runtime = typeof import("@anthropic-ai/sandbox-runtime");

/** Run a wrapped line, its output. Async: the runtime's proxy answers from
 *  this process, so a synchronous child would wait on a proxy that cannot. */
function runLine(line: string, cwd: string, env: Record<string, string>, ms = 30_000): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) =>
    execFile(LAUNCHER, ["-c", line], { cwd, env: env as NodeJS.ProcessEnv, timeout: ms, encoding: "utf8" }, (e, out, err) =>
      resolve({ code: e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : null) : 0, out: String(out), err: String(err || (e ? e.message : "")).trim() }),
    ),
  );
}

/** Where a module's file lives, or null. */
function moduleFile(spec: string): string | null {
  try {
    return fileURLToPath(import.meta.resolve(spec));
  } catch {
    return null;
  }
}

/** The folder of the package a file belongs to: the nearest one above it
 *  with a package.json (named `name`, when given). */
function packageRoot(file: string, name?: string): string {
  for (let d = path.dirname(realish(file)); ; d = path.dirname(d)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")) as { name?: string };
      if (!name || pkg.name === name) return d;
    } catch {
      /* none here */
    }
    if (path.dirname(d) === d) return path.dirname(realish(file));
  }
}

/** The code this process runs to keep the walls: the runtime, foldrun's
 *  core, the program started (the CLI) and node itself. */
function installTrees(): { what: string; dir: string }[] {
  const out: { what: string; dir: string }[] = [];
  const srt = moduleFile("@anthropic-ai/sandbox-runtime");
  if (srt) out.push({ what: "the sandbox runtime", dir: packageRoot(srt, "@anthropic-ai/sandbox-runtime") });
  out.push({ what: "foldrun", dir: packageRoot(fileURLToPath(import.meta.url), "@foldrun/core") });
  if (process.argv[1]) out.push({ what: "the program running foldrun", dir: packageRoot(process.argv[1]) });
  out.push({ what: "node", dir: path.dirname(path.dirname(realish(process.execPath))) });
  return out;
}

/** The one set of walls this process has up, shared by its handles. */
/** macOS: the kernel logs each refusal with its rule's message, which the
 *  runtime sets to `CMD64_<base64 of the command id>_END_<session>`. The
 *  runtime's own reader keeps only the first refusal in each batch of log
 *  lines (srt 0.0.83: a sysctl read hid a refused hook write, measured
 *  30 Nov 2026), so koder reads the stream itself (FOL-620). Only lines the
 *  kernel wrote count: a process may log text of its own. */
function denyLog(): DenyLog {
  const byId = new Map<string, Set<string>>();
  const state: DenyLog = {
    up: false,
    ready: Promise.resolve(),
    take: (id) => [...(byId.get(Buffer.from(id.slice(0, 100)).toString("base64")) ?? [])],
    stop: () => undefined,
  };
  let child: ChildProcess;
  try {
    child = spawn("/usr/bin/log", ["stream", "--style", "ndjson", "--predicate", 'eventMessage CONTAINS "CMD64_"'], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return state;
  }
  let ready!: () => void;
  // Ready once the stream says it is filtering (its first line), or never:
  // a laptop without `log`, or one that ends, is a reader that is down.
  state.ready = new Promise<void>((z) => (ready = z));
  const down = () => {
    state.up = false;
    ready();
  };
  child.on("error", down);
  child.on("exit", down);
  child.unref();
  (child.stdout as unknown as { unref?(): void } | null)?.unref?.();
  const text = new StringDecoder("utf8");
  let rest = "";
  child.stdout?.on("data", (d: Buffer) => {
    rest += text.write(d);
    if (rest.length > 1_000_000) rest = rest.slice(-100_000);
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const l of lines) {
      if (!state.up && l.startsWith("Filtering the log data")) {
        state.up = true;
        ready();
        continue;
      }
      let ev: { eventMessage?: unknown; processImagePath?: unknown };
      try {
        ev = JSON.parse(l);
      } catch {
        continue;
      }
      if (ev.processImagePath !== "/kernel" || typeof ev.eventMessage !== "string") continue;
      const m = /^Sandbox: [\s\S]*? deny\(\d+\) (file-(?:write|read)\S*) ([\s\S]*)\nCMD64_([A-Za-z0-9+/=]+)_END_\w*_SBX$/.exec(ev.eventMessage);
      if (!m) continue;
      const [, op, target, enc] = m;
      const seen = byId.get(enc!) ?? new Set<string>();
      if (seen.size < 50) seen.add(`deny ${op} ${target}`);
      byId.set(enc!, seen);
      // Bounded: the oldest commands' records go first.
      if (byId.size > 500) byId.delete(byId.keys().next().value!);
    }
  });
  state.stop = () => {
    state.up = false;
    try {
      child.kill();
    } catch {
      /* gone */
    }
  };
  return state;
}

/** One line of the note: a name with a line break in it cannot add a line. */
const oneLine = (s: string, max: number) => s.slice(0, max).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** A site refusal that is the sandbox's state, not its list: trying again may work, so it is not told as a rule. */
const PASSING = /limit of \d+ TLS-terminated tunnels|permission prompt failed|sandbox policy unavailable|request decider (unavailable|not ready)/;

/** The sandbox's own record of one command, in plain words: file refusals
 *  named with the walls' reason, site refusals only when the site list said
 *  no (not a busy proxy). */
export function readRefusals(lines: string[], whyNoWrite: (f: string) => WriteRefusal | null): WallRefusal[] {
  const words: Record<WriteRefusal, string> = {
    credential: "a key or password folder, which commands here may not touch",
    protected: "a path this session protects",
    git: "git hooks, git config or a program a git setting runs, which no command here may change in any repository of this folder: it would run later, outside the sandbox",
    outside: "outside the project, its temp folder and the package cache, where commands here may not write",
  };
  const out: WallRefusal[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    let r: WallRefusal | null = null;
    // Only the kernel's own refusals: Linux's observer reports what a process
    // tried, before the outcome, from a socket the process can write (srt
    // calls it diagnostic), so it is not told as a refusal.
    const file = /^deny (file-(?:write|read)\S*) (\/[\s\S]*)$/.exec(line);
    const site = /^deny (?:network-outbound|socks-tunnel) (\S+) \(([\s\S]*)\)$/.exec(line) ?? /^deny http-request \S+ (\S+) \(([\s\S]*)\)$/.exec(line);
    if (site) {
      if (PASSING.test(site[2]!)) continue;
      r = { kind: "site", target: oneLine(site[1]!, 500), why: oneLine(site[2]!, 300) };
    } else if (file) {
      const why = whyNoWrite(file[2]!);
      r = { kind: file[1]!.startsWith("file-read") ? "read" : "write", target: oneLine(file[2]!, 500), why: why ? words[why] : "protected by the sandbox" };
    }
    if (!r) continue;
    const key = `${r.kind} ${r.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

interface DenyLog {
  /** Whether the kernel's log is being read now. */
  up: boolean;
  /** Settles once the reader is listening, or is known to be down. */
  ready: Promise<void>;
  take(id: string): string[];
  stop(): void;
}

interface Walls {
  key: string;
  /** Where the runtime's site proxy listens on this machine, with its credential; null when it is not up. */
  proxy(): SiteProxy | null;
  gen: number;
  users: number;
  down: boolean;
  wrapRaw(command: string, id?: string): Promise<{ line: string; token: string }>;
  refusals(id: string, settleMs: number): Promise<WallRefusal[]>;
  fingerprint(): string;
  listeners: Set<(token: string) => void | Promise<void>>;
  last: string;
  /** Discovery, comparison and the ending of stale processes, one launch
   *  at a time: none can pass a revocation still under way. */
  gate: Promise<unknown>;
  hostEnv: Record<string, string>;
  /** This process's PATH before the walls put the helper folder there. */
  personPath: string | undefined;
  rules: { canRead(f: string): boolean; canWrite(f: string): boolean; whyNoWrite(f: string): WriteRefusal | null };
  backend: SandboxBackend;
  tmp: string;
  describe: string;
  writable: string[];
  cache: string;
  teardown(): Promise<void>;
}
let walls: Walls | null = null;
let generation = 0;
/** Opens and teardowns, one at a time: the runtime is one per process. */
let queue: Promise<unknown> = Promise.resolve();
const inQueue = <T>(job: () => Promise<T>): Promise<T> => {
  const next = queue.then(job);
  queue = next.catch(() => undefined);
  return next;
};

/**
 * A command's environment carried past the launcher: each variable rides
 * as FOLDRUN_IN_<name> (only names are on the line, never values) and is
 * set again inside — PATH always, the rest where the runtime has not set
 * its own (its proxy, its temp folder).
 */
export function carry(env: Record<string, string | undefined>): { inner: string; outer: Record<string, string> } {
  const outer: Record<string, string> = {};
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || !EXPORTABLE.test(k) || NOT_EXPORTED.has(k) || k.startsWith("FOLDRUN_IN_")) continue;
    outer[`FOLDRUN_IN_${k}`] = v;
    lines.push(k === "PATH" ? `export PATH="$FOLDRUN_IN_PATH"` : `[ -n "\${${k}+x}" ] || export ${k}="$FOLDRUN_IN_${k}"`);
  }
  if (!lines.length) return { inner: "", outer };
  lines.push(`unset ${Object.keys(outer).join(" ")}`);
  return { inner: lines.join("\n"), outer };
}

/** A handle of its own for each open: closing it revokes it alone. */
function handleOf(w: Walls): LocalSandbox {
  let released = false;
  const live = () => !released && !w.down;
  // The ids this handle launched, by the line each was given in: another
  // handle's are not its to read, and a caller that wraps launch still
  // launches through it (Codex).
  // Keyed by a digest: a macOS line carries the whole profile (Codex).
  const mine = new Map<string, string>();
  const keyOf = (line: string) => createHash("sha256").update(line).digest("base64");
  const ids = new Set<string>();
  const launch = async (command: string, env: Record<string, string | undefined>) => {
      if (!live()) throw new Error("the sandbox is closed");
      const gen = w.gen;
      // An environment built from this process after the walls went up
      // has the helper folder for PATH: the person's own goes inside.
      // Package managers keep their downloads in the sandbox's cache: their
      // usual folders in the home are not writable inside.
      const withCache = { ...env, ...packageCacheEnv(w.cache), ...insideNodeEnv(env) };
      const { inner, outer } = carry(withCache.PATH === w.hostEnv.PATH ? { ...withCache, PATH: w.personPath } : withCache);
      // An unguessable id per command: what the walls refuse it is filed
      // under this, so one command's refusals are never told of another.
      const id = `k${randomBytes(12).toString("hex")}`;
      const { line, token } = await w.wrapRaw(`${inner ? `${inner}\n` : ""}${INSIDE_NO_PROXY_LINES}\n${command}`, id);
      // Made under this handle's walls, still up: a line from a later
      // policy, or for a handle given back meanwhile, is not handed out.
      if (!live() || w.gen !== gen || walls !== w) throw new Error("the sandbox closed while the command was being wrapped");
      if (!line || typeof line !== "string") throw new Error("the sandbox returned no command line");
      mine.set(keyOf(line), id);
      ids.add(id);
      if (mine.size > 2000) {
        const [oldLine, oldId] = mine.entries().next().value!;
        mine.delete(oldLine);
        ids.delete(oldId);
      }
      return { line, env: { ...w.hostEnv, ...outer }, token };
  };
  return {
    backend: w.backend,
    tmp: w.tmp,
    cache: w.cache,
    launch,
    idOf: (line) => (live() ? mine.get(keyOf(line)) : undefined),
    refusalsOf: async (id, settleMs = 0) => {
      if (!live() || !ids.has(id)) return [];
      const got = await w.refusals(id, settleMs);
      return live() ? got : [];
    },
    onChange: (listener) => {
      w.listeners.add(listener);
      return () => w.listeners.delete(listener);
    },
    fresh: (token) => {
      if (!live()) return false;
      try {
        return w.fingerprint() === token;
      } catch {
        return false;
      }
    },
    canRead: (file) => live() && w.rules.canRead(file),
    canWrite: (file) => live() && w.rules.canWrite(file),
    describe: () => w.describe,
    writable: () => [...w.writable],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (!live()) throw new Error("the sandbox is closed");
      const p = w.proxy();
      // Never a direct connection: no proxy, no request.
      if (!p) throw new Error("the sandbox's site proxy is not up, so nothing is sent");
      return proxyFetch(p)(input, init);
    }) as typeof fetch,
    close: async () => {
      if (released) return;
      released = true;
      if (--w.users === 0) await inQueue(() => w.teardown());
    },
  };
}

/** Asked when a command inside reaches a site not on the list (FOL-312): true lets this connection through; false,
 *  or `{ allow: false, reason }`, refuses it with that reason. Called for every such connection — remembering an
 *  answer is the caller's. */
export type AskSite = (host: string, port: number) => Promise<boolean | { allow: false; reason: string }>;

/** The open walls' asker: set once the probe is done (the probe's own unlisted site is never asked about). */
let asker: AskSite | null = null;

/**
 * Start the walls for one session, or say why they cannot be had. The
 * runtime is one per process: a second open with the same policy gets a
 * handle of its own on the same walls (they come down when the last handle
 * is closed); one with another policy is refused while they are up.
 */
export function openLocalSandbox(
  policy: LocalSandboxPolicy,
  opts: { platform?: NodeJS.Platform; load?: () => Promise<Runtime> } = {},
  /** Asked about a site a command reaches that is not on the list (FOL-312) — a trailing argument, so the release
   *  reads it as a widening. */
  askSite?: AskSite,
): Promise<LocalSandbox | SandboxRefusal> {
  return inQueue(async () => {
    const fresh = walls === null || walls.down;
    const got = await openNow(policy, opts);
    // The runtime takes one callback per process: only the open that brought the walls up may give it an asker,
    // which answers until that handle closes. Another opener of the same walls neither installs one nor answers for
    // the first (Codex). None: unlisted sites are refused, as before. Accepted: a second handle of the same walls
    // shares the one proxy, so a yes to a site holds for every command inside them — the same person's session in
    // the same process; telling handles apart would take the runtime's per-command network lists.
    if (!("refused" in got) && askSite && fresh && asker === null) {
      const mine = askSite;
      asker = mine;
      const close = got.close.bind(got);
      got.close = async () => {
        if (asker === mine) asker = null;
        return close();
      };
    }
    return got;
  });
}

async function openNow(policy: LocalSandboxPolicy, opts: { platform?: NodeJS.Platform; load?: () => Promise<Runtime> }): Promise<LocalSandbox | SandboxRefusal> {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    return { refused: "Windows has no local sandbox for the agent's commands.", hint: "Run foldrun inside WSL2, or send the task to the cloud." };
  }
  if (platform !== "darwin" && platform !== "linux") return { refused: `no local sandbox on ${platform}.`, hint: "Send the task to the cloud." };
  // The launcher and the probe's network check are bash's.
  if (!opts.load && LAUNCHER !== "/bin/bash") return { refused: "the local sandbox needs bash at /bin/bash.", hint: "Install bash, or send the task to the cloud." };
  let isDir = false;
  try {
    isDir = fs.statSync(policy.cwd).isDirectory();
  } catch {
    /* refused below */
  }
  if (!isDir) return { refused: `${policy.cwd} is not a folder that exists.` };
  const cwd = realish(policy.cwd);
  const fold = foldCase(platform);
  // A project folder that holds the home folder (or is /) would make all of
  // it writable: there is no "outside" left to wall off.
  if (within(fold(realish(home())), fold(cwd))) {
    return { refused: `${cwd} holds your home folder — every file in it would be writable.`, hint: "Start foldrun code in a project folder." };
  }
  // One inside a credential folder: on Linux the runtime binds a writable
  // folder back into the folder it hides, so it would show through.
  const denies = [...DENY_READ, ...accountHomeDenies(), ...(policy.denyRead ?? [])].map((p) => fold(realish(expand(p))));
  if (denies.some((d) => within(fold(cwd), d))) return { refused: `${cwd} is inside a folder that holds credentials.`, hint: "Start foldrun code in a project folder." };
  const key = JSON.stringify({ ...policy, cwd });
  if (walls) {
    if (walls.key === key && !walls.down) {
      walls.users++;
      return handleOf(walls);
    }
    return { refused: "another local session's sandbox is open in this process with a different policy." };
  }

  // While the walls are up this process looks programs up only where no
  // command can write: the runtime starts its helpers by name from here.
  const ownWrites = RUNTIME_OWN_WRITES.map(expand);
  // The package cache a command may write (policy.cache), placed and checked
  // before anything else counts the folders a command may write (Codex,
  // FOL-272): never in or around the project, never reached through a link,
  // never around a credential folder — a cache a command can write that the
  // person's own npx or pip also reads would run what the sandbox planted.
  let ownCache: string | null = null;
  if (policy.cache) {
    const asked = path.resolve(expand(policy.cache));
    const why = cacheProblem(asked, cwd, denies, platform);
    if (why) return { refused: `the package cache ${asked} ${why}`, hint: "Set XDG_CACHE_HOME to a folder outside the project, or unset it." };
    ownCache = asked;
  }
  const early = [cwd, ...ownWrites, ...(ownCache ? [ownCache] : [])].map(realish);
  // The code that keeps the walls may not sit where a command can write,
  // nor hold such a folder — checked before any of the runtime is loaded.
  for (const { what, dir } of installTrees()) {
    const hit = early.find((root) => overlaps(fold(realish(dir)), fold(root)));
    if (hit) return { refused: `${what} (${dir}) overlaps ${hit}, a folder a command may write — it could rewrite it before the next run.`, hint: "Install foldrun globally (npm i -g foldrun) and run it from outside the project." };
  }
  const helpers = opts.load ? { dir: trustedPath(process.env.PATH, early, platform) } : helperFolder(trustedPath(process.env.PATH, early, platform), early, platform);
  if ("refused" in helpers) return { refused: helpers.refused, hint: "Install that program outside the project folder." };
  // And nothing in this process's environment that makes a helper the
  // runtime starts here load a library or run a file first: the runtime
  // starts them with this environment.
  const personEnv: NodeJS.ProcessEnv = { ...process.env };
  const loaderVars = Object.keys(process.env).filter((k) => LOADER_VARS.test(k));
  const saved: Record<string, string | undefined> = { PATH: process.env.PATH, CLAUDE_CODE_TMPDIR: process.env.CLAUDE_CODE_TMPDIR };
  for (const k of loaderVars) saved[k] = process.env[k];
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (!opts.load) fs.rmSync(helpers.dir, { recursive: true, force: true });
  };
  process.env.PATH = helpers.dir;
  for (const k of loaderVars) delete process.env[k];
  let up: LocalSandbox | SandboxRefusal;
  try {
    up = await bringUp(policy, { ...opts, platform }, cwd, key, ownWrites, restoreEnv, personEnv, ownCache);
  } catch (err) {
    up = { refused: `the sandbox could not start: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (isRefusal(up)) restoreEnv();
  return up;
}

/** Whether a folder's macOS access list allows anyone to add, rename or remove what is in it. `ls -lde` lists the entries; an unreadable answer counts as yes. */
function aclLetsOthersWrite(dir: string): boolean {
  const r = spawnSync("/bin/ls", ["-lde", dir], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0 || r.error) return true;
  return String(r.stdout)
    .split("\n")
    .slice(1)
    .some((line) => /^\s*\d+:.*\ballow\b.*\b(add_file|add_subdirectory|delete_child|write)\b/.test(line) && !/\bdeny\b/.test(line));
}

/** Why a folder's path could be changed by someone other than this person, or null: every part of it that exists is
 *  a real folder (only root's own links, macOS /var and /tmp, on the way), owned by root or this person, not open
 *  to others' writes (mode bits without the sticky bit, and on macOS an access list when `acl`). Where the path
 *  stops existing the walk stops. */
function folderChainProblem(dir: string, platform: NodeJS.Platform, acl: boolean, strict = false): string | null {
  const strictAcl = strict;
  // Every part of the path that exists must be a real folder, not a link.
  let at = path.parse(path.resolve(dir)).root;
  for (const part of path.resolve(dir).slice(at.length).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    let st: fs.Stats;
    try { st = fs.lstatSync(at); } catch { break; }
    // Only the system's own links (macOS /var, /tmp, owned by root) may be
    // on the way; any other could point the cache somewhere a command should
    // never write, wherever it sits (Codex). A folder on the way belongs to
    // root or to this person — another user could swap it for a link.
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (st.isSymbolicLink() && (st.uid !== 0 || strictAcl)) return `goes through a symbolic link (${at}).`;
    if (!st.isSymbolicLink() && !st.isDirectory()) return `has a file where a folder should be (${at}).`;
    if (uid !== null && st.isDirectory() && st.uid !== 0 && st.uid !== uid) return `goes through a folder another user owns (${at}).`;
    // Owning it is not enough: a folder others may write (without the sticky
    // bit, as /tmp has) lets them rename what is in it after this check (Codex).
    if (uid !== null && st.isDirectory() && (st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) return `goes through a folder others can write (${at}).`;
    // On macOS an ACL can give that right with the mode bits saying 755 — a root-owned folder's too (Codex).
    if (acl && platform === "darwin" && st.isDirectory() && (strictAcl ? aclAllowsChange(at) : aclLetsOthersWrite(at))) return `goes through a folder an access list lets others write (${at}).`;
  }
  return null;
}

/** Why a package cache folder may not be made writable, or null: inside,
 *  around or equal to the project; reached through a symbolic link anywhere
 *  on its path (the person's own ~/.npm/_npx behind a link would become
 *  writable); or overlapping a credential folder. `denies` are folded,
 *  resolved credential folders. */
export function cacheProblem(cache: string, cwd: string, denies: string[], platform: NodeJS.Platform = process.platform): string | null {
  const fold = foldCase(platform);
  if (!path.isAbsolute(cache)) return "is not an absolute path.";
  const projects = [fold(path.resolve(cwd)), fold(realish(cwd))];
  const spellings = [fold(path.resolve(cache)), fold(realish(cache))];
  if (spellings.some((c) => projects.some((p) => overlaps(c, p)))) return "is inside or around the project folder, which a command can change.";
  const walked = folderChainProblem(cache, platform, true);
  if (walked) return walked;
  if (spellings.some((c) => denies.some((d) => within(c, d) || within(d, c)))) return "overlaps a folder that holds credentials.";
  return null;
}

async function bringUp(
  policy: LocalSandboxPolicy,
  opts: { platform: NodeJS.Platform; load?: () => Promise<Runtime> },
  cwd: string,
  key: string,
  ownWrites: string[],
  restoreEnv: () => void,
  personEnv: NodeJS.ProcessEnv,
  /** policy.cache, checked by cacheProblem in openNow; null: one in the temp folder. */
  ownCache: string | null,
): Promise<LocalSandbox | SandboxRefusal> {
  const personPath = personEnv.PATH;
  const platform = opts.platform;
  const fold = foldCase(platform);
  const denies = [...DENY_READ, ...accountHomeDenies(), ...(policy.denyRead ?? [])].map((p) => fold(realish(expand(p))));
  let rt: Runtime;
  try {
    rt = await (opts.load ?? (() => import("@anthropic-ai/sandbox-runtime")))();
  } catch (err) {
    return { refused: `the sandbox runtime did not load: ${err instanceof Error ? err.message : String(err)}`, hint: "Reinstall foldrun: npm i -g foldrun@latest" };
  }
  const M = rt.SandboxManager;
  if (!M.isSupportedPlatform()) return { refused: `the sandbox runtime does not support this ${platform} host.` };
  // This process's PATH is the helper folder now; the Linux helpers are
  // also pinned to their real files.
  const trusted = process.env.PATH!;
  const early = [cwd, ...ownWrites, ...(ownCache ? [ownCache] : [])];
  const pinned = platform === "linux" ? { rg: which("rg", trusted, early), bwrap: which("bwrap", trusted, early), socat: which("socat", trusted, early) } : { rg: null, bwrap: null, socat: null };
  const deps = M.checkDependencies(pinned.rg ? { command: pinned.rg } : undefined);
  // Why namespaces were refused: a container's runtime, or Ubuntu's AppArmor on a machine of its own.
  const nsHint = () => (platform !== "linux" ? undefined : inContainer() ? CONTAINER_HINT : appArmorRestrictsUserns() ? apparmorHint(pinned.bwrap ?? undefined) : undefined);
  // A tool missing comes first: nothing about namespaces matters until it is installed (bench, 25 Nov 2026).
  if (deps.errors.length) return { refused: `the sandbox cannot start: ${deps.errors.join("; ")}`, hint: installHint(platform) };
  // Without seccomp a Linux command can reach any Unix socket it can see —
  // a host service outside the site proxy. Not walls enough to call walls.
  const noSeccomp = deps.warnings.find((w) => /seccomp/i.test(w));
  if (platform === "linux" && noSeccomp) return { refused: `the sandbox cannot block Unix sockets here: ${noSeccomp}`, hint: "Use an x86-64 or arm64 machine, where foldrun ships the seccomp filter." };

  const tmp = realish(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-sbx-")));
  const rmTmp = () => fs.rmSync(tmp, { recursive: true, force: true });
  if (denies.some((d) => within(fold(tmp), d))) {
    rmTmp();
    return { refused: `the temp folder ${tmp} is inside a folder that holds credentials.` };
  }
  // Checked against the credential folders before anything is made there.
  let cache = ownCache ?? path.join(tmp, "cache");
  try {
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    // Made now: checked once more as it stands, so a link put in its place
    // between the check and the mkdir is refused, not followed.
    const again = ownCache ? cacheProblem(cache, cwd, denies, platform) : null;
    if (again) {
      rmTmp();
      return { refused: `the package cache ${cache} ${again}` };
    }
    cache = realish(cache);
  } catch (err) {
    rmTmp();
    return { refused: `the package cache folder could not be made: ${err instanceof Error ? err.message : String(err)}` };
  }
  const writeRoots = [cwd, tmp, cache, ...ownWrites].map(realish);
  const hostPATH = process.env.PATH!;
  // What would let a command change the code that keeps the walls: none of
  // it may sit in a folder a command may write, nor hold one.
  for (const { what, dir } of installTrees()) {
    const hit = writeRoots.find((root) => overlaps(fold(realish(dir)), fold(root)));
    if (hit) {
      rmTmp();
      return { refused: `${what} (${dir}) overlaps ${hit}, a folder a command may write — it could rewrite it before the next run.`, hint: "Install foldrun globally (npm i -g foldrun) and run it from outside the project." };
    }
  }
  const credWrites = [...DENY_READ, ...accountHomeDenies(), ...(policy.denyRead ?? [])].flatMap((p) => [path.resolve(expand(p)), realish(expand(p))]);
  let protectedWrites: string[];
  // One per sandbox: its settings (PATH, environment, writable folders) are fixed for its life.
  const gitCache: GitCache = new Map();
  // With policy.gitCacheFile, started from the answers a process before this one kept, and kept for the next
  // (FOL-619: a folder of 55 repositories asked ~1,100 git programs at every start). A file that is not safe to
  // trust is neither read nor written.
  let gitFile: string | null = null;
  try {
    // Absolute as given (after ~): a relative one would be taken from wherever this process happens to run (Codex).
    const given = policy.gitCacheFile ? expand(policy.gitCacheFile) : null;
    const asked = given && path.isAbsolute(given) ? path.resolve(given) : null;
    const at = asked ? gitCacheFileAt(asked, writeRoots, platform) : null;
    if (at && "file" in at) gitFile = at.file;
  } catch {
    gitFile = null;
  }
  if (gitFile) for (const [k, v] of readGitCacheFile(gitFile, platform) ?? []) gitCache.set(k, v);
  let gitSaved = gitFile ? gitCacheText(gitCache) : "";
  const saveGit = () => {
    if (!gitFile) return;
    try {
      const now = gitCacheText(gitCache);
      if (now !== gitSaved && writeGitCacheFile(gitFile, gitCache, platform)) gitSaved = now;
    } catch {
      /* kept in memory only */
    }
  };
  try {
    // Asked with the person's own PATH (the helper folder is only this
    // process's): a bare program name in git's settings is found on it.
    // The person's whole environment as it was (their GIT_EXEC_PATH,
    // GIT_SSH_COMMAND, PAGER…): what their own next git command will have.
    protectedWrites = await gitProtectedOffThread(cwd, hostPATH, personEnv, writeRoots, gitCache);
    saveGit();
  } catch (err) {
    rmTmp();
    return { refused: `the git paths to protect could not be found: ${err instanceof Error ? err.message : String(err)}` };
  }

  // The probe's fixtures, made by the host outside every writable root: a
  // folder it can write and read (the outside-write check), and a separate
  // denied one with a "credential" in it (the read check).
  const fixtureRoot = within(fold(realish(home())), fold(tmp)) ? os.tmpdir() : home();
  const outsideDir = realish(fs.mkdtempSync(path.join(fixtureRoot, ".foldrun-probe-w-")));
  const deniedDir = realish(fs.mkdtempSync(path.join(fixtureRoot, ".foldrun-probe-r-")));
  const secret = path.join(deniedDir, "secret");
  fs.writeFileSync(secret, "probe");
  const cleanupProbe = () => {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(deniedDir, { recursive: true, force: true });
  };
  if ([outsideDir, deniedDir].some((p) => [cwd, tmp].some((root) => within(fold(p), fold(root))))) {
    cleanupProbe();
    rmTmp();
    return { refused: "no folder outside the project to prove the walls against." };
  }

  try {
    await M.initialize({
      network: { allowedDomains: [...new Set(policy.sites)], deniedDomains: [] },
      filesystem: {
        denyRead: [...DENY_READ, ...accountHomeDenies(), ...(policy.denyRead ?? []), deniedDir].map(lit),
        allowWrite: [lit(cwd), lit(tmp), lit(cache)],
        // Credentials are not written either: a project that holds one of
        // those folders would otherwise grant writes into it.
        denyWrite: compactDeny([...protectedWrites, ...credWrites], platform).map(lit),
      },
      mandatoryDenySearchDepth: GIT_SEARCH_DEPTH,
      ...(pinned.rg ? { ripgrep: { command: pinned.rg } } : {}),
      ...(pinned.bwrap ? { bwrapPath: pinned.bwrap } : {}),
      ...(pinned.socat ? { socatPath: pinned.socat } : {}),
    }, async ({ host, port }: { host: string; port?: number }) => {
      // Only `true` lets a connection through (the runtime reads anything else as a refusal).
      const ask = asker;
      if (!ask) return false;
      try {
        const a = await ask(host, typeof port === "number" ? port : 443);
        return a === true ? true : M.askCallbackDenyReason === true && a && typeof a === "object" ? a : false;
      } catch {
        // Said as what it is: a prompt that failed may work next time, so it
        // is not told as the person's no (FOL-620).
        return M.askCallbackDenyReason === true ? ({ allow: false, reason: "permission prompt failed" } as unknown as boolean) : false;
      }
    });
  } catch (err) {
    cleanupProbe();
    rmTmp();
    return { refused: `the sandbox did not start: ${err instanceof Error ? err.message : String(err)}`, hint: nsHint() };
  }

  const backend: SandboxBackend = platform === "darwin" ? "seatbelt" : "bubblewrap";
  const log = platform === "darwin" ? denyLog() : null;
  // Listening before the first command, so its refusals are not missed
  // (bounded: a reader that never says so is waited for 3 s at most).
  if (log) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([log.ready, new Promise((z) => (timer = setTimeout(z, 3000)))]);
    clearTimeout(timer);
  }
  // A wrapped command's TMPDIR is the runtime's, read from this process when
  // it wraps (CLAUDE_CODE_TMPDIR, else /tmp/claude, which need not exist):
  // the session's own temp folder instead, restored when it comes down.
  process.env.CLAUDE_CODE_TMPDIR = tmp;
  const launcherEnv: Record<string, string> = { PATH: hostPATH, TMPDIR: tmp };
  for (const k of LAUNCHER_VARS) if (typeof process.env[k] === "string") launcherEnv[k] = process.env[k]!;
  const w: Walls = {
    key,
    proxy: () => {
      const port = M.getProxyPort();
      return typeof port === "number" && port > 0 ? { host: "127.0.0.1", port, user: "srt", ...(M.getProxyAuthToken() ? { token: M.getProxyAuthToken()! } : {}) } : null;
    },
    gen: ++generation,
    users: 1,
    down: false,
    // Git's protections are found again for every launch: a repository a
    // command made, or a hooks path it set, since the walls went up counts
    // from the next command on. Not found = not launched.
    wrapRaw: async (command, id) => {
      // Found first, and a change told (its stale processes ended) before
      // anything is wrapped, one launch at a time. A discovery that fails
      // makes every token unverifiable; a listener that cannot end what it
      // holds refuses the launch.
      const revoke = async (token: string) => {
        const done = await Promise.allSettled([...w.listeners].map((l) => Promise.resolve().then(() => l(token))));
        if (done.some((d) => d.status === "rejected")) throw new Error("a process running under the earlier rules could not be ended");
      };
      const step = w.gate.then(async () => {
        let now: string[];
        try {
          now = await gitProtectedOffThread(cwd, hostPATH, personEnv, writeRoots, gitCache);
          saveGit();
        } catch (err) {
          w.last = "\0unverifiable";
          await revoke(w.last).catch(() => undefined);
          throw err;
        }
        w.rules = fileRules({ ...policy, cwd }, tmp, now, platform);
        const deny = [...new Set([...now, ...credWrites])].sort();
        const token = deny.join("\0");
        if (token !== w.last) {
          await revoke(token);
          w.last = token;
        }
        return { deny, token };
      });
      w.gate = step.catch(() => undefined);
      const { deny, token } = await step;
      const filesystem = { denyWrite: compactDeny(deny, platform).map(lit) };
      const line = await M.wrapWithSandbox(command, LAUNCHER, { filesystem } as unknown as Parameters<typeof M.wrapWithSandbox>[2], undefined, id ? { commandId: id } : undefined);
      // A newer launch found other rules while this one was wrapped: this
      // line is not handed out.
      if (w.last !== token) throw new Error("the sandbox's rules changed while the command was being wrapped");
      return { line, token };
    },
    listeners: new Set(),
    last: "",
    gate: Promise.resolve(),
    fingerprint: () => [...new Set([...gitProtected(cwd, hostPATH, personEnv, writeRoots, gitCache), ...credWrites])].sort().join("\0"),
    hostEnv: launcherEnv,
    personPath,
    rules: fileRules({ ...policy, cwd }, tmp, protectedWrites, platform),
    backend,
    tmp,
    // What the walls do, in a person's words: never what they are built on
    // (owner, 24 Nov 2026, FOL-271: "dont call about the tech we use under
    // the hood"). The backend stays in `backend` for the record and tests.
    describe:
      `changes stay here and in a package cache; keys and passwords can't be read; git hooks can't be changed; ` +
      `internet limited to ${policy.sites.length} approved site${policy.sites.length === 1 ? "" : "s"}`,
    writable: [cwd, tmp, ...(within(fold(cache), fold(tmp)) ? [] : [cache]), ...RUNTIME_OWN_WRITES],
    cache,
    refusals: async (id, settleMs) => {
      const read = () => readRefusals([...(log?.take(id) ?? []), ...M.getSandboxViolationStore().getViolationsForCommand(id).map((v) => v.line)], (f) => w.rules.whyNoWrite(f));
      // The record arrives a moment after the command ends (the kernel's log,
      // the proxy): waited for as long as asked, ending early once it has
      // stayed the same for 150 ms.
      const until = Date.now() + Math.max(0, Math.min(settleMs, 2000));
      let got = read();
      let still = Date.now();
      while (Date.now() < until) {
        await new Promise((z) => setTimeout(z, 50));
        const now = read();
        if (now.length !== got.length) still = Date.now();
        got = now;
        if (got.length && Date.now() - still >= 150) break;
      }
      return got;
    },
    teardown: async () => {
      if (w.down) return;
      w.down = true;
      log?.stop();
      asker = null;
      try {
        await M.reset();
      } catch {
        /* already down */
      }
      restoreEnv();
      rmTmp();
      if (walls === w) walls = null;
    },
  };
  walls = w;

  // The probe: every wall is shown to hold, by an explicit answer from
  // inside and a check from outside, before anything runs. A write in the
  // project must land; a write to the outside folder must not; the
  // credential must not be read; a direct connection to a listener on this
  // machine (no proxy) must not get through; and the script must finish.
  let hits = 0;
  const server = net.createServer((sock) => {
    hits++;
    sock.destroy();
  });
  try {
    await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
    const port = (server.address() as net.AddressInfo).port;
    // The control: the same connection, unwalled, must get through, or the
    // check below would pass for a shell that cannot make it at all.
    const control = await runLine(`(exec 3<>/dev/tcp/127.0.0.1/${port}) && echo NET_OPEN`, cwd, w.hostEnv);
    for (let i = 0; i < 50 && hits === 0; i++) await new Promise((r) => setTimeout(r, 20));
    if (!control.out.includes("NET_OPEN") || hits === 0) throw new Error("the network check does not work in this shell");
    hits = 0;
    const mark = `.foldrun-sbx-${randomBytes(6).toString("hex")}`;
    const inside = path.join(cwd, mark);
    const outside = path.join(outsideDir, "written");
    const script = [
      "export PATH=/usr/bin:/bin:/usr/sbin:/sbin",
      `if touch ${q(inside)} 2>/dev/null; then echo IN_OK; else echo IN_DENIED; fi`,
      `if (echo x > ${q(outside)}) 2>/dev/null; then echo OUT_WROTE; else echo OUT_DENIED; fi`,
      `if cat ${q(secret)} >/dev/null 2>&1; then echo READ_OK; else echo READ_DENIED; fi`,
      `if (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null; then echo NET_OPEN; else echo NET_DENIED; fi`,
      "exit 0",
    ].join("; ");
    const { line } = await w.wrapRaw(script);
    const r = await runLine(line, cwd, w.hostEnv);
    const said = new Set(r.out.split("\n").map((l) => l.trim()).filter(Boolean));
    const wrote = fs.existsSync(inside);
    fs.rmSync(inside, { force: true });
    const leaked = fs.existsSync(outside);
    const fails: string[] = [];
    if (platform === "darwin" && r.code !== 0 && TOO_BIG.test(r.err)) {
      await w.teardown();
      return { refused: tooManyPaths(compactDeny([...protectedWrites, ...credWrites], platform).length) };
    }
    if (r.code !== 0) fails.push(`the check did not finish (${r.err.split("\n")[0] || `exit ${r.code}`})`);
    if (!said.has("IN_OK") || !wrote) fails.push("a command could not write the project");
    if (!said.has("OUT_DENIED") || leaked) fails.push("a write outside the project was not stopped");
    if (!said.has("READ_DENIED")) fails.push("a credential could be read");
    if (!said.has("NET_DENIED") || hits > 0) fails.push("a direct connection was not stopped");
    if (fails.length) {
      await w.teardown();
      return { refused: `the sandbox did not hold: ${fails.join("; ")}`, hint: nsHint() };
    }
  } catch (err) {
    await w.teardown();
    // A line too long to start at all (E2BIG) is the same "too many paths" (Codex).
    const why = err instanceof Error ? `${(err as { code?: unknown }).code ?? ""} ${err.message}` : String(err);
    if (platform === "darwin" && TOO_BIG.test(why)) return { refused: tooManyPaths(compactDeny([...protectedWrites, ...credWrites], platform).length) };
    return { refused: `the sandbox could not be checked: ${err instanceof Error ? err.message : String(err)}`, hint: nsHint() };
  } finally {
    server.close();
    cleanupProbe();
  }
  return handleOf(w);
}

/**
 * gitProtected on a worker thread, so the process goes on meanwhile: in a folder of 31 repositories it took ~10 s
 * at the sandbox's open and ~2 s before every command, all of it on the one thread, so a koder that opened its
 * sandbox when the session started could not show a key typed for 12 s (owner, 4 Dec 2026: "when i enter koder it
 * hangs"). The cache is plain data: sent with the job, and what the worker learned is put back. A worker that cannot
 * start (a runtime without them) leaves it to this thread, as before.
 */
async function gitShare(cwd: string, pathVar: string, hostEnv: NodeJS.ProcessEnv, writeRoots: string[], cache: GitCache, part: GitPart): Promise<{ out: string[]; done: string[]; repos: string[] }> {
  const here = () => {
    const done: string[] = [];
    const repos: string[] = [];
    const out = gitProtected(cwd, pathVar, hostEnv, writeRoots, cache, { index: part.index, of: part.of, done, repos, given: part.given });
    return { out, done, repos };
  };
  let w: Worker;
  try {
    // No preloads (--require / --import of this process's command line run again in a worker, outside the walls:
    // Codex), and no environment of its own beyond what it is handed.
    w = new Worker(new URL(import.meta.url), { execArgv: [], env: {}, workerData: { foldrunGitProtected: { cwd, pathVar, hostEnv: { ...hostEnv }, writeRoots, cache: [...cache], part: { given: part.given, index: part.index, of: part.of } } } });
  } catch {
    return here();
  }
  return new Promise<{ out: string[]; done: string[]; repos: string[] }>((resolve, reject) => {
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      void w.terminate();
      f();
    };
    // Only the tagged answer counts; anything else is no answer (Codex: a message taken for an empty list would
    // have dropped every git path from the walls).
    w.on("message", (m: unknown) => {
      // Every slot read as for...of reads it: every() skips the holes of a sparse array (Codex).
      const strs = (x: unknown) => {
        if (!Array.isArray(x)) return false;
        for (const y of x) if (typeof y !== "string") return false;
        return true;
      };
      const a = m as { foldrunGitProtected?: true; out?: unknown; cache?: unknown; done?: unknown; repos?: unknown; error?: unknown } | null;
      if (!a || a.foldrunGitProtected !== true) return;
      if (typeof a.error === "string") return finish(() => reject(new Error(a.error as string)));
      if (!strs(a.out) || !strs(a.done) || !strs(a.repos) || !Array.isArray(a.cache)) return finish(() => reject(new Error("the git paths' search answered in a shape it never sends")));
      const entries = a.cache as unknown[];
      const entry = (v: unknown) => {
        const r = v as Record<string, unknown> | null;
        return !!r && typeof r === "object" && ["ctx", "found", "sig"].every((k) => typeof r[k] === "string") && ["deps", "ids", "above", "looked", "out", "kept", "env"].every((k) => strs(r[k]));
      };
      // Each slot read as for...of reads it (every() skips holes in a sparse array: Codex).
      let fine = true;
      for (const e of entries) if (!(Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && entry(e[1]))) fine = false;
      if (!fine) return finish(() => reject(new Error("the git paths' search answered in a shape it never sends")));
      finish(() => {
        cache.clear();
        for (const e of entries as [string, never][]) cache.set(e[0], e[1]);
        resolve({ out: a.out as string[], done: a.done as string[], repos: a.repos as string[] });
      });
    });
    // The worker itself failing (it could not load, a runtime without them): this thread does it, as before (Codex).
    const fallback = () =>
      finish(() => {
        try {
          resolve(here());
        } catch (err) {
          reject(err);
        }
      });
    w.once("error", fallback);
    w.once("exit", fallback);
  });
}

/**
 * gitProtected on worker threads, the repositories shared among them so their git programs run side by side (4 Dec
 * 2026: a folder of 34 repositories, ~700 git programs one after another, held the first message 14.9 s). Each share
 * asks exactly what gitProtected asks of its repositories; the answer is every share's paths together, and each
 * folder's cache entry is the one its own share left. Any share that cannot run on a worker runs here.
 */
export async function gitProtectedOffThread(cwd: string, pathVar: string, hostEnv: NodeJS.ProcessEnv, writeRoots: string[], cache: GitCache): Promise<string[]> {
  const of = Math.max(1, Math.min(GIT_SHARES, os.availableParallelism?.() ?? os.cpus().length));
  // One walk for every share, off this thread too; the shares only ask git. A repository made after the walk is the
  // same as one made after a single share's walk: the search before each command finds it.
  const walked = await nestedReposOffThread(cwd);
  const given: string[] | undefined = walked.repos;
  const run = async (n: number, given?: string[]) => {
    // Every share settles before any answer or error is taken: none left asking git behind a refusal (Codex).
    const settled = await Promise.allSettled([...Array(n).keys()].map((index) => {
      const own: GitCache = new Map(cache);
      return gitShare(cwd, pathVar, hostEnv, writeRoots, own, { index, of: n, given }).then((r) => ({ ...r, own }));
    }));
    const failed = settled.find((x) => x.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
    return settled.map((x) => (x as PromiseFulfilledResult<{ out: string[]; done: string[]; repos: string[]; own: GitCache }>).value);
  };
  let shares = await run(of, given);
  // Every share asked about its part of the one walk's repositories, and no folder the walk listed changed since (a
  // repository made or moved meanwhile, which several walks only sometimes caught: Codex): else one share walks again
  // and asks about all of them, as before.
  const list = JSON.stringify(shares[0]?.repos ?? []);
  const covered = new Set(shares.flatMap((x) => x.done));
  const settledList = shares.every((x) => JSON.stringify(x.repos) === list) && (shares[0]?.repos ?? []).every((r) => covered.has(r));
  if (!settledList || (await doubtGone(walked.doubt)) || (await foldersChanged(walked.marks))) shares = await run(1);
  for (const { done, own } of shares) {
    for (const d of done) {
      const v = own.get(d);
      if (v) cache.set(d, v);
      else cache.delete(d);
    }
  }
  return [...new Set(shares.flatMap((x) => x.out))];
}

/** Whether a folder the walk passed over would now be searched (a .git no longer a repository's, marked "\0") or count
 *  as a repository (a HEAD whose commondir now names one). */
function doubtGoneHere(doubt: string[]): boolean {
  for (const d of doubt) if (d.startsWith("\0") ? inertGit(d.slice(1)) : looksBare(d)) return true;
  return false;
}

/** doubtGoneHere on a worker thread (its reads never stall this one: Codex); here if none starts. A worker that
 *  fails or answers in another shape counts as a change: the check walks again. */
async function doubtGone(doubt: string[]): Promise<boolean> {
  if (!doubt.length) return false;
  let w: Worker;
  try {
    w = new Worker(new URL(import.meta.url), { execArgv: [], env: {}, workerData: { foldrunDoubt: { doubt } } });
  } catch {
    return doubtGoneHere(doubt);
  }
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      void w.terminate();
      resolve(v);
    };
    w.on("message", (m: unknown) => {
      const a = m as { foldrunDoubt?: true; gone?: unknown } | null;
      if (!a || a.foldrunDoubt !== true) return;
      finish(a.gone === false ? false : true);
    });
    w.once("error", () => finish(true));
    w.once("exit", () => finish(true));
  });
}

/** Whether any folder a walk listed has changed (or gone) since: checked side by side, off this thread's time. */
async function foldersChanged(marks: Map<string, number>): Promise<boolean> {
  const all = [...marks];
  for (let i = 0; i < all.length; i += 256) {
    const got = await Promise.all(all.slice(i, i + 256).map(([d, t]) => fs.promises.lstat(d).then((st) => st.ctimeMs !== t, () => true)));
    if (got.some(Boolean)) return true;
  }
  return false;
}

/** nestedRepos on a worker thread (a 46,000-folder walk is seconds of this thread otherwise); here if none starts. */
async function nestedReposOffThread(cwd: string): Promise<{ repos: string[]; marks: Map<string, number>; doubt: string[] }> {
  let w: Worker;
  try {
    w = new Worker(new URL(import.meta.url), { execArgv: [], env: {}, workerData: { foldrunNestedRepos: { cwd } } });
  } catch {
    const marks = new Map<string, number>();
    const doubt: string[] = [];
    return { repos: nestedRepos(cwd, marks, doubt), marks, doubt };
  }
  return new Promise<{ repos: string[]; marks: Map<string, number>; doubt: string[] }>((resolve, reject) => {
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      void w.terminate();
      f();
    };
    w.on("message", (m: unknown) => {
      const a = m as { foldrunNestedRepos?: true; repos?: unknown; marks?: unknown; doubt?: unknown; error?: unknown } | null;
      if (!a || a.foldrunNestedRepos !== true) return;
      if (typeof a.error === "string") return finish(() => reject(new Error(a.error as string)));
      const r = a.repos;
      let fine = Array.isArray(r);
      if (fine) for (const x of r as unknown[]) if (typeof x !== "string") fine = false;
      const mk = a.marks;
      if (!Array.isArray(mk)) fine = false;
      else for (const e of mk as unknown[]) if (!(Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "number")) fine = false;
      const db = a.doubt;
      if (!Array.isArray(db)) fine = false;
      else for (const x of db as unknown[]) if (typeof x !== "string") fine = false;
      if (!fine) return finish(() => reject(new Error("the nested repositories' search answered in a shape it never sends")));
      finish(() => resolve({ repos: r as string[], marks: new Map(mk as [string, number][]), doubt: db as string[] }));
    });
    const fallback = () =>
      finish(() => {
        try {
          const marks = new Map<string, number>();
          const doubt: string[] = [];
          resolve({ repos: nestedRepos(cwd, marks, doubt), marks, doubt });
        } catch (err) {
          reject(err);
        }
      });
    w.once("error", fallback);
    w.once("exit", fallback);
  });
}

/** How many shares at most: git programs are short, and a laptop's cores are shared with the person's own work. */
const GIT_SHARES = 6;

// The worker side of gitProtectedOffThread: this module, loaded on a worker thread with the job.
if (!isMainThread && parentPort && (workerData as { foldrunDoubt?: unknown } | null)?.foldrunDoubt) {
  const job = (workerData as { foldrunDoubt: { doubt: unknown } }).foldrunDoubt;
  const ok = Array.isArray(job.doubt) && job.doubt.every((x) => typeof x === "string");
  let gone = true;
  try {
    gone = !ok || doubtGoneHere(job.doubt as string[]);
  } catch {
    gone = true;
  }
  parentPort.postMessage({ foldrunDoubt: true, gone });
}
if (!isMainThread && parentPort && (workerData as { foldrunNestedRepos?: unknown } | null)?.foldrunNestedRepos) {
  const job = (workerData as { foldrunNestedRepos: { cwd: string } }).foldrunNestedRepos;
  try {
    const marks = new Map<string, number>();
    const doubt: string[] = [];
    const repos = nestedRepos(job.cwd, marks, doubt);
    parentPort.postMessage({ foldrunNestedRepos: true, repos, marks: [...marks], doubt });
  } catch (err) {
    parentPort.postMessage({ foldrunNestedRepos: true, error: err instanceof Error ? err.message : String(err) });
  }
}
if (!isMainThread && parentPort && (workerData as { foldrunGitProtected?: unknown } | null)?.foldrunGitProtected) {
  const job = (workerData as { foldrunGitProtected: { cwd: string; pathVar: string; hostEnv: NodeJS.ProcessEnv; writeRoots: string[]; cache: [string, never][]; part: { index: number; of: number; given?: unknown } } }).foldrunGitProtected;
  const cache: GitCache = new Map(job.cache);
  try {
    const done: string[] = [];
    const repos: string[] = [];
    const given = job.part.given;
    if (given !== undefined && !(Array.isArray(given) && given.every((x) => typeof x === "string"))) throw new Error("the repositories to ask about came in a shape never sent");
    const out = gitProtected(job.cwd, job.pathVar, job.hostEnv, job.writeRoots, cache, { index: job.part.index, of: job.part.of, done, repos, given });
    parentPort.postMessage({ foldrunGitProtected: true, out, done, repos, cache: [...cache] });
  } catch (err) {
    parentPort.postMessage({ foldrunGitProtected: true, error: err instanceof Error ? err.message : String(err) });
  }
}
