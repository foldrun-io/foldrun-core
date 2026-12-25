// Execute the programs declared by folder tools. Arguments become --name value pairs.
import type { UseSlots } from "./limits.ts";
import type { PaidWait, PersonWaits } from "./operator.ts";
import { browseTrail, browserPressure, isGalleryWeb, type BrowserReporter } from "./browser-events.ts";
import { browseActionNames } from "./browser-pod.ts";
import net from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { z } from "zod";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { runInContainer } from "./container.ts";
import { hostSafeEnv } from "./host-env.ts";
import { workspaceLinkEnv } from "./confine.ts";
import { platform } from "./platform.ts";
import { previewOrKeep, RESULT_KEEP_CHARS } from "./tool-output.ts";
import { toolSites } from "./network.ts";
import { INTERPRETER_BY_EXT } from "./tool-sort.ts";

// Outside the web tool a script's only clock is the `timeout:` its own tool.md declares. There
// was a two-minute default and a ten-minute cap here; both were the
// platform's opinion about how long a person's script may take, and the
// deploy watcher had to be taught to call its tool four times to outlast the
// cap. The platform orchestrates; it does not decide that.
const timeoutFor = (spec: ScriptSpec) => (spec.timeout ? spec.timeout * 1000 : undefined);
// Collected up to this, then previewed and kept (tool-output.ts): the model
// sees the head and where the rest is, instead of a cut with the rest gone.
const MAX_OUTPUT = RESULT_KEEP_CHARS;

export interface ScriptSpec {
  name: string;
  /** The gallery wrapper opts into the web budget and fd 3 protocol. */
  galleryWeb?: true;
  /** Path relative to the agent dir — or empty when `code` carries the
   *  script inline. Exactly one of the two is the program. */
  run: string;
  description: string;
  /** The tool.md body, for the model: how to call it and what it means. */
  guide?: string;
  args: Record<string, string>; // arg name → description
  interpreter?: string; // optional override, e.g. "python3", "bash"
  /** Seconds this script may run — for the crawl that legitimately takes
   *  five minutes. Unset means no platform clock; there was a two-minute
   *  default and a ten-minute cap here and both were removed (see the note
   *  above `timeoutFor`). */
  timeout?: number;
  /** The script itself, when the tool is a single markdown file with its
   *  code in a fenced block. Materialised to a file at call time — the
   *  execution path is the same either way, only where the bytes start
   *  differs. */
  code?: string;
  /** Extension for the materialised file, from the fence's language tag —
   *  it picks the interpreter the same way a run: path's extension does. */
  codeExt?: string;
  /** `secrets: proxied` — this program sends its secrets through the egress
   *  proxy (it reads FOLDRUN_EGRESS and sends ${NAME} placeholders), so the
   *  step need not materialise real values into the sandbox for it. The
   *  default, `materialised`, is a program that reads values from its
   *  environment and needs them real — a browser seeding cookies. */
  secrets?: "proxied" | "materialised";
  /** `outward: true` — this program makes something happen outside (sends,
   *  posts, orders). On a test run a step that grants it is handed no real
   *  secret at all, whatever their names. */
  outward?: boolean;
  /** `test_mode: allow` — a reader that happens to use a send-capable
   *  secret's name (a GBP reader on a GBP token): on a test run the step
   *  still gets the real values. An `outward` tool in the same step wins. */
  testMode?: "allow";
  /** `network: [api.example.com]` in the tool's definition — the sites its
   *  program reaches, added to the step's list when the tool is granted
   *  (network.ts toolSites). */
  network?: string[];
}

export function parseScripts(raw: unknown): ScriptSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: ScriptSpec[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const name = typeof e.name === "string" ? e.name : null;
    const run = typeof e.run === "string" ? e.run : null;
    const code = typeof e.code === "string" ? e.code : null;
    if (!name || (!run && !code)) continue;
    const args: Record<string, string> = {};
    if (e.args && typeof e.args === "object" && !Array.isArray(e.args)) {
      for (const [k, v] of Object.entries(e.args as Record<string, unknown>)) {
        if (/^[a-z][a-z0-9_]*$/i.test(k)) args[k] = String(v);
      }
    }
    const timeout = Number(e.timeout);
    out.push({
      name: name.replace(/[^a-zA-Z0-9_]/g, "_"),
      run: run ?? "",
      // The gallery ships the same dispatcher on the shelf and in installed
      // copies. A tool named web can also be someone's own run.mjs.
      ...(name === "web" && /^(?:account|organization|workspace|project)\/tools\/web\/run\.mjs$/.test(run ?? "") &&
        "action" in args && "actions" in args && "live" in args ? { galleryWeb: true } : {}),
      ...(code ? { code, codeExt: typeof e.codeExt === "string" ? e.codeExt : ".mjs" } : {}),
      description: typeof e.description === "string" ? e.description : "",
      ...(typeof e.guide === "string" && e.guide.trim() ? { guide: e.guide } : {}),
      args,
      interpreter: typeof e.interpreter === "string" ? e.interpreter : undefined,
      secrets: e.secrets === "proxied" ? "proxied" : undefined,
      outward: e.outward === true ? true : undefined,
      testMode: e.test_mode === "allow" ? "allow" : undefined,
      ...(toolSites(e.network).length ? { network: toolSites(e.network) } : {}),
      timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
    });
  }
  return out;
}

/** Interpreter names that mean a language rather than a binary, and the
 *  extension whose prepared interpreter serves them. */
const GENERIC_INTERPRETER: Record<string, string> = {
  python: ".py",
  python3: ".py",
  "/usr/bin/python3": ".py",
  "/usr/bin/env python3": ".py",
};

// Pick how to execute a file when no interpreter is declared.
//
// Exported because the tool tester has to make the same choice, and used to
// make it from its own shorter table — which knew .js but not .mjs, so the
// Test button spawned every .mjs tool as a program and reported EACCES for a
// tool that runs perfectly. Two tables, one of them wrong.
export function commandFor(
  spec: ScriptSpec,
  abs: string,
  overrides: Record<string, string> = {},
): { cmd: string; args: string[] } {
  if (spec.interpreter) {
    // `interpreter: python3` names the language, not a particular binary, and
    // it is how most tool files are written. Taken literally it ran the bare
    // system python beside a venv built for this very tool, and the tool
    // died on its first import ("No module named openpyxl") while the log
    // above it said the runtime was cached. A generic python name is served
    // by the prepared venv when there is one; a path or anything else is
    // still obeyed as written.
    const lang = GENERIC_INTERPRETER[spec.interpreter.trim()];
    if (lang && overrides[lang]) return { cmd: overrides[lang], args: [abs] };
    return { cmd: spec.interpreter, args: [abs] };
  }
  const ext = path.extname(abs).toLowerCase();
  // A prepared runtime (venv, npm prefix) wins over the host interpreter.
  if (overrides[ext]) return { cmd: overrides[ext], args: [abs] };
  const interp = INTERPRETER_BY_EXT[ext];
  return interp ? { cmd: interp, args: [abs] } : { cmd: abs, args: [] };
}

// Inside the image the interpreter is the distro's, not a host venv path.
function containerInterpreter(abs: string): string {
  return INTERPRETER_BY_EXT[path.extname(abs).toLowerCase()] ?? abs;
}

// Site traversals save their frontier on their own clocks. Leave them
// and Docker under the declared script timeout.
function boundedWeb(spec: ScriptSpec, values: Record<string, string>, exec: ExecutionContext | null) {
  if (exec?.executor === "docker" || !isGalleryWeb(spec)) return false;
  const action = values.action?.trim().toLowerCase();
  return action !== "crawl" && action !== "map" &&
    !(action === "browse" && (values.mode === "crawl" || values.mode === "map"));
}

// The parent clock covers routing, service queueing, probes and cleanup too.
export function webBudget(values: Record<string, string>, outerMs: number) {
  const total = Math.max(0, Math.min(600_000, outerMs));
  const margin = Math.min(30_000, total / 5);
  const browse = values.action?.trim().toLowerCase() === "browse";
  const long = !browse || browseActionNames(values.actions).includes("wait");
  const work = Math.floor(Math.min(long ? Infinity : 300_000, total - margin));
  // Reserve at least half the margin for termination and returning the result.
  return { work, hard: work + Math.min(3000, Math.floor(margin / 2)), browse };
}

export function runScript(
  cwd: string,
  spec: ScriptSpec,
  values: Record<string, string>,
  env: Record<string, string>,
  libraryTools: string,
  interpreters: Record<string, string>,
  exec: ExecutionContext | null,
  /** A stop for the call (the MCP request's): the script ends with it. */
  signal?: AbortSignal,
  report?: BrowserReporter,
  remainingMs = Infinity,
  /** The live control token (serveBrowserGate): stdin of a gallery web browse call only. */
  liveToken?: string,
): Promise<{ code: number | null; out: string }> {
  const started = performance.now();
  const budget = boundedWeb(spec, values, exec) ? webBudget(values, Math.min(timeoutFor(spec) ?? Infinity, remainingMs)) : null;
  if (budget && budget.work <= 0) return Promise.resolve({ code: 1, out: "web timed out during setup" });
  if (budget) env = { ...env, FOLDRUN_WEB_BUDGET_MS: String(budget.work) };
  // An inline-code tool has no file yet: write it inside the agent's own
  // directory — already an allowed root — and run it like any other script.
  // Materialised per call rather than per build, so an edit to the tool's
  // markdown is live on the next call with nothing to clean up but one file.
  if (!spec.run && spec.code) {
    const dir = path.join(cwd, ".tool-code");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${spec.name}${spec.codeExt ?? ".mjs"}`);
    fs.writeFileSync(file, spec.code, { mode: 0o755 });
    spec = { ...spec, run: `.tool-code/${spec.name}${spec.codeExt ?? ".mjs"}` };
  }

  return new Promise((resolve) => {
    const abs = resolveRunPath(cwd, spec.run, libraryTools);
    if (abs === null) return resolve({ code: null, out: `retired scripts directory: put ${path.basename(spec.run)} beside tool.md` });
    const workspaceRoot = path.resolve(cwd, "..", "..");
    const allowedRoots = [path.resolve(cwd), workspaceRoot, libraryTools]
      .filter(Boolean)
      .map((p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return p;
      }
    });
    let real: string;
    try {
      real = fs.realpathSync(abs);
    } catch {
      return resolve({ code: null, out: `script not found: ${spec.run}` });
    }
    if (retiredProgramTarget(real, allowedRoots[1]!, allowedRoots[2] ?? "")) {
      return resolve({ code: null, out: `retired scripts directory: put ${path.basename(spec.run)} beside tool.md` });
    }
    // Containment, not a string prefix. `startsWith` called
    // `<workspace>-attacker/steal.py` a path inside `<workspace>`, because it
    // is — as text. The question is whether one path is under another, and
    // only path.relative answers that.
    const within = (root: string) => {
      const rel = path.relative(root, real);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };
    if (!allowedRoots.some(within)) {
      return resolve({ code: null, out: `script path escapes the project: ${spec.run}` });
    }

    const { cmd, args } = commandFor(spec, abs, interpreters);
    // Declared args become long flags: --customer_id 123
    for (const key of Object.keys(spec.args)) {
      if (values[key] !== undefined && values[key] !== "") {
        args.push(`--${key}`, values[key]);
      }
    }

    // Container path: same command, executed inside an isolated container
    // with only the agent's directory (plus declared shared dirs) mounted.
    if (exec && exec.executor === "docker") {
      // `workspace/…` is the workspace root on the host (the step's link)
      // and in a run container; here there is no link, so each such
      // argument is staged: copied in, pointed at, and copied back after.
      const workspaceRoot = path.resolve(cwd, "..", "..");
      const staged: { host: string; container: string }[] = [];
      const inContainer = (p: string) => {
        const w = stageWorkspaceArg(p, workspaceRoot);
        if (!w) return containerPath(p, cwd, exec.mounts);
        if (!staged.some((s) => s.host === w.host)) staged.push(w);
        return w.container;
      };
      const argv = [
        // The interpreter inside the image, not the host's venv path.
        spec.interpreter ?? containerInterpreter(abs),
        ...args.map(inContainer),
      ].filter(Boolean) as string[];
      // Drop the host interpreter that commandFor prepended, if any.
      if (argv[1] === argv[0]) argv.splice(1, 1);
      runInContainer({
        agentDir: path.resolve(cwd),
        readOnly: exec.mounts,
        staged,
        image: exec.image,
        argv,
        env,
        timeoutMs: timeoutFor(spec),
        network: exec.network,
        maxOutput: MAX_OUTPUT,
      }).then(resolve, (err) =>
        resolve({ code: null, out: `container error: ${err instanceof Error ? err.message : String(err)}` }),
      );
      return;
    }

    // Not process.env: on a platform that is every tenant's root key and
    // the datastore credentials. The child starts from the allowlisted
    // base and gets what the agent declared, by name — see host-env.ts.
    // In a run container `env` already carries the container's whole
    // environment, which is the boundary, so nothing is lost there.
    const terminal = process.stdout.isTTY || process.stdin.isTTY;
    const ownGroup = process.platform !== "win32" && (!!budget || !terminal);
    // A fatal record wins even when output has been truncated, or an exit
    // handler or a descendant holds the pipes open.
    const trail = budget?.browse ? browseTrail(report ?? (() => {}), (kind, phase, acted) => {
      const bytes = Number(env.FOLDRUN_STEP_MEMORY_BYTES);
      const limit = bytes > 0 ? ` (step limit ${bytes / 2 ** 30} GiB)` : "";
      const cause = kind === "browser.crash" ? "the browser crashed or ran out of memory" : "the call timed out";
      const unknown = acted ? ". outcome_unknown: an action may have succeeded. Inspect the page before repeating it" : "";
      terminate(`web browse during ${phase}: ${cause}${limit}${unknown}.`);
    }) : undefined;
    if (trail) env.FOLDRUN_BROWSE_EVENTS = "1";
    const token = trail && liveToken;
    if (token) env.FOLDRUN_LIVE_TOKEN_STDIN = "1";
    const child = spawn(cmd, args, {
      cwd,
      env: workspaceLinkEnv({ ...hostSafeEnv(), ...env }, cwd),
      timeout: budget ? undefined : timeoutFor(spec),
      stdio: trail ? ["pipe", "pipe", "pipe", "pipe"] : "pipe",
      // Web needs group cleanup even at a terminal. Other interactive
      // scripts stay in the foreground group for Ctrl-C as before.
      detached: ownGroup,
    });
    if (trail) child.stdio[3]?.on("data", trail.read);
    // A pipe here is a socket pair, which /proc/<pid>/fd cannot reopen.
    // Nothing is ever sent to any other script: closed, so one that reads its
    // input ends instead of waiting (and being paid for) for ever.
    child.stdin?.on("error", () => {}).end(token ? token + "\n" : undefined);
    // A stopped step stops its script: the call's stop kills it (its group
    // when it has one). A container run's script is not followed — as on
    // the SDK path before.
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (ownGroup && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { /* already gone */ }
    };
    if (terminal && ownGroup) {
      // Forward Ctrl-C before any host handler can exit. With no host
      // handler, restore the default interrupt after the last forwarder.
      const interrupt = () => {
        kill("SIGINT");
        if (!process.listenerCount("SIGINT")) process.kill(process.pid, "SIGINT");
      };
      process.prependOnceListener("SIGINT", interrupt);
      child.once("close", () => process.off("SIGINT", interrupt));
    }
    const stop = () => { stopped = true; kill("SIGKILL"); };
    let stopped = false;
    let failure: string | undefined;
    let cleanup: NodeJS.Timeout | undefined;
    const graceMs = budget ? Math.min(250, Math.floor(budget.work / 20)) : 250;
    const terminate = (message: string) => {
      if (failure) return;
      failure = message;
      if (watchdog) clearTimeout(watchdog);
      kill("SIGTERM");
      // Allow exit handlers to run, but never wait indefinitely for a
      // descendant holding a pipe. Stop the group before allowing a retry.
      cleanup = setTimeout(() => {
        kill("SIGKILL");
        for (const stream of child.stdio) stream?.destroy();
        signal?.removeEventListener("abort", stop);
        // Normally close follows the kill. Bound that wait too.
        cleanup = setTimeout(() => resolve({ code: 1, out: message }), graceMs);
      }, graceMs);
    };
    const watchdog = budget && setTimeout(() => {
      trail?.finish("browse.timeout");
      terminate(trail
        ? `web browse timed out during ${trail.phase}. outcome_unknown: an action may have succeeded. Inspect the page before repeating it.`
        : "web timed out");
    }, Math.max(1, budget.hard - (performance.now() - started)));
    child.once("close", () => {
      if (watchdog) clearTimeout(watchdog);
      trail?.finish();
    });
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    child.on("close", () => signal?.removeEventListener("abort", stop));
    let out = "";
    const append = (chunk: Buffer) => {
      if (out.length < MAX_OUTPUT) out += chunk.toString();
    };
    child.stdout!.on("data", append);
    child.stderr!.on("data", append);
    child.on("error", (err) => resolve({ code: null, out: `failed to start: ${err.message}` }));
    child.on("close", (code) => {
      if (failure) {
        clearTimeout(cleanup);
        if (ownGroup) kill("SIGKILL"); // a descendant may have closed its pipes
        return resolve({ code: 1, out: failure });
      }
      resolve({
        code,
        out:
          (stopped ? "stopped: the agent was stopped\n" : "") +
          (out.length > MAX_OUTPUT
            ? `${out.slice(0, MAX_OUTPUT)}\n…[truncated]`
            : out || "(no output)"),
      });
    });
  });
}

/**
 * A host path as the script's container sees it: under the agent's own
 * directory it is /workspace, under a mounted folder it is that mount, and
 * anything else (an argument that only looks like a path) is left alone.
 * Containment, not a text prefix: `<ws>/scripts-old/x.py` is not under
 * `<ws>/scripts`. The longest mount wins, so a nested one is not shadowed.
 */
export function containerPath(p: string, agentDir: string, mounts: Record<string, string>): string {
  if (!path.isAbsolute(p)) return p;
  const under = (root: string) => {
    const rel = path.relative(root, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)) ? rel : null;
  };
  const own = under(path.resolve(agentDir));
  if (own !== null) return path.posix.join("/workspace", own.split(path.sep).join("/"));
  const hit = Object.entries(mounts)
    .map(([host, mount]) => ({ mount, rel: under(path.resolve(host)), len: host.length }))
    .filter((m) => m.rel !== null)
    .sort((a, b) => b.len - a.len)[0];
  return hit ? path.posix.join(hit.mount, hit.rel!.split(path.sep).join("/")) : p;
}

/** Where a `project/…` or legacy `workspace/…` script argument is staged in a script container,
 *  or null when it is not one (or climbs out of the workspace). */
export function stageWorkspaceArg(arg: string, workspaceRoot: string): { host: string; container: string } | null {
  const prefix = /^(?:project\/+|workspace(?:\/+|$))/.exec(arg);
  if (!prefix) return null;
  const rel = arg.slice(prefix[0].length);
  const host = path.resolve(workspaceRoot, rel);
  const within = path.relative(workspaceRoot, host);
  if (within.startsWith("..") || path.isAbsolute(within)) return null;
  return { host, container: path.posix.join("/workspace-root", within.split(path.sep).join("/")) };
}

export interface ExecutionContext {
  /** "docker" nests each script in its own container; "sandbox" spawns it
   *  directly inside the isolation the step already has. */
  executor: "docker" | "sandbox";
  image: string;
  /** Extra read-only mounts for workspace and account folder tools. */
  mounts: Record<string, string>;
  /** Whether scripts may reach the network. */
  network: boolean;
}

/**
 * A step's web.browse uses as files 1..limit in a folder: making one reserves
 * it, atomically, whoever does it — the limit's own count for a browse call,
 * or a fetch (the web tool's climb.mjs) that is about to open the browser.
 */
function useSlots(dir: string, limit: number): UseSlots {
  const mine: string[] = [];
  return {
    used: () => { try { return fs.readdirSync(dir).length; } catch { return limit; } },
    take: () => {
      for (let i = 1; i <= limit; i++) {
        const file = path.join(dir, String(i));
        try { fs.closeSync(fs.openSync(file, "wx")); mine.push(file); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false; }
      }
      return false;
    },
    give: () => { const file = mine.pop(); if (file) fs.rmSync(file, { force: true }); },
  };
}

export interface ScriptToolResult {
  dispose?: () => void;
  setStepClock?: (remainingMs: () => number) => void;
  browseSlots?: (limit: number) => UseSlots;
  server: ReturnType<typeof createSdkMcpServer> | null;
  toolNames: string[];
  promptLines: string[];
  drainLog: () => string[];
}

// `run:` accepts:
//   project/tools/<t>/x.py  a folder tool's own code, in this workspace
//   organization/tools/<t>/x.py    a folder tool's own code, in the library
//
// The tools/ forms are written by readToolDir rather than by hand: a folder
// tool's definition says `run: run.mjs` and never names its own scope, which
// is what lets the same folder be copied into a workspace or installed at the
// account without an edit.
function retiredProgramTarget(file: string, workspaceRoot: string, libraryTools: string) {
  return /^(?:agents\/[^/]+\/|library\/)?scripts(?:\/|$)/.test(path.relative(workspaceRoot, file)) ||
    (libraryTools && /^scripts(?:\/|$)/.test(path.relative(path.dirname(libraryTools), file)));
}

export function resolveRunPath(agentDir: string, run: string, libraryTools: string): string | null {
  const workspaceRoot = path.resolve(agentDir, "..", "..");

  if (/^(?:project|workspace|organization|account)\/scripts\//.test(run)) {
    const normalized = path.posix.normalize(run);
    return /^(?:project|workspace|organization|account)\/tools\//.test(normalized) ? resolveRunPath(agentDir, normalized, libraryTools) : null;
  }
  const projectTool = /^(?:project|workspace)\/tools\//.exec(run);
  if (projectTool) {
    const file = path.resolve(workspaceRoot, "tools", run.slice(projectTool[0].length));
    return retiredProgramTarget(file, workspaceRoot, libraryTools) ? null : file;
  }
  const libraryTool = /^(?:organization|account)\/tools\//.exec(run);
  if (libraryTool) {
    const rel = run.slice(libraryTool[0].length);
    const own = path.resolve(libraryTools, rel);
    if (retiredProgramTarget(own, workspaceRoot, libraryTools)) return null;
    // A gallery tool nobody installed has no copy in the library. In a
    // sandbox the gallery is laid down under the library, so the path above
    // is it; a run on the host has no such merge, so it looks on the shelf.
    const gallery = platform.galleryDir();
    if (!fs.existsSync(own) && gallery) {
      const shelf = path.resolve(gallery, "tools", rel);
      if (fs.existsSync(shelf)) return shelf;
    }
    return own;
  }
  const file = path.resolve(agentDir, run);

  if (/^(?:shared|library)\//.test(run) ||
      retiredProgramTarget(file, workspaceRoot, libraryTools)) return null;
  return file;
}

/**
 * The schema a script's arguments are offered to the model under. Every
 * argument becomes a command-line flag, so it is text on the way out — but a
 * model reading "depth: how many results (default 20)" sends 10, the number,
 * and the SDK refuses the call before the handler's String() ever runs; on
 * the fast tier the model then announced a retry and ended its turn. A
 * number or a boolean is accepted and written out as the text it would
 * have been.
 */
export function scriptArgShape(args: Record<string, string>): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [arg, desc] of Object.entries(args)) {
    shape[arg] = z.union([z.string(), z.number(), z.boolean()]).optional().describe(desc);
  }
  return shape;
}

// A read of the live page as the person left it: live=true and nothing that
// acts on the page (no js, url, steps …). max_output only bounds the answer.
// The only browse call let through after a handback (FOL-822).
export function handbackInspection(values: Record<string, string>, liveDefault = ""): boolean {
  return /^(true|1)$/i.test(values.live || liveDefault) &&
    Object.entries(values).every(([k, v]) => !v || ["action", "live", "session", "max_output"].includes(k));
}

// The driver and the live owner use one synchronous interlock. A refused
// operation is never retained for execution after a handback.
export function browserGate(wait: (held: boolean) => void | false) {
  let active = 0, finishing = false, changed: string | undefined, lost: string | undefined, holding = "live";
  let revoke: (() => void) | undefined;
  let release: (() => void) | undefined, settled = Promise.resolve();
  return {
    onControl(owner: { onControl: () => void }) { owner.onControl(); },
    busy: () => active > 0 || (finishing && !release),
    enter(inspect = false, session = "live", end = false) {
      // A revoke the owner never confirmed: it may still drive this browser.
      if (lost && !(end && session === lost)) return `The handback of live session ${lost} was not confirmed, so a person may still be driving it. Close it with live=end session=${lost} before using the browser again.`;
      if (release || finishing) return "A person is driving. Wait for handback and inspect the page before acting.";
      // Closing the browser is always safe; acting on it needs an inspection.
      if (changed && !(end && session === changed) && (!inspect || session !== changed)) return `A person drove the browser, so this call was not run. Inspect the page as the person left it first: call web with only action=browse live=true session=${changed} (no js, url, steps or other options). Then act on what you see.`;
      active++;
    },
    leave(inspected = false, session = "live", ended = false) {
      active--;
      if (inspected && changed === session) changed = undefined;
      if (ended && lost === session) lost = undefined;
      if (ended && changed === session) changed = undefined;
    },
    take(session = "live", onExpiry?: () => void) {
      if (active || finishing || release || (changed && changed !== session) || wait(true) === false) return false;
      revoke = onExpiry;
      holding = session;
      settled = new Promise(resolve => { release = () => { changed = session; resolve(); }; });
      return true;
    },
    expire() {
      if (!revoke) return this.release();
      // Keep the interlock until the owner detaches and acknowledges
      // through the same release as an explicit handback.
      revoke();
    },
    release(unconfirmed = false) {
      if (!release) return;
      wait(false);
      release(); release = revoke = undefined;
      if (unconfirmed) lost = holding;
    },
    finish() { finishing = true; return settled; },
  };
}

/** Enforce the local paid deadline even if the controller never hands back.
 * PersonWaits counts the union of previous browser, question and hook waits. */
export function paidBrowserGate(waits: PersonWaits, allowance: PaidWait, browserSec: number, report: (held: boolean) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopClock = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    allowance.end();
    waits.end();
    report(false);
  };
  const gate = browserGate(held => {
    if (held) {
      const left = browserSec - waits.waitedMs() / 1000;
      if (!(left > 0 && allowance.leftNow() > 0)) return false;
      const { deadline } = allowance.begin(left);
      waits.start();
      timer = setTimeout(() => { stopClock(); gate.expire(); }, Math.max(0, deadline - Date.now()));
      report(true);
    } else stopClock();
  });
  return gate;
}

// The driver and the persistent browser are separate processes. Keep the
// gate in the driver so take races synchronously with tool entry and finish.
export const liveControlToken = () => randomBytes(32).toString("hex");

// The agent's tools run as the same user, so the path alone proves nothing:
// a connection first sends the step's token, which only a gallery web browse
// call is given, on its stdin (runScript).
export async function serveBrowserGate(gate: ReturnType<typeof browserGate>, control: { bootstrap: string; pod: string },
  socket = "/opt/runner/job/live-control.sock", token: string) {
  const expected = Buffer.from("auth " + token);
  // One bootstrap per pod, across connections: two owners accepted before
  // either authenticated must not both receive it (server.close() keeps
  // connections it already accepted).
  let delivered = false;
  const server = net.createServer(conn => {
    conn.on("error", () => {});
    let taken = false, revoked = false, authed = false;
    const release = (unconfirmed = false) => {
      if (taken) gate.release(unconfirmed);
      taken = false;
      conn.setTimeout(0);
    };
    // The socket closing after a revoke the owner never confirmed is not a handback.
    conn.once("close", () => release(revoked));
    const lines = createInterface({ input: conn });
    lines.on("error", () => conn.destroy());
    lines.on("line", action => {
      if (!authed) {
        const got = Buffer.from(action);
        if (!token || delivered || got.length !== expected.length || !timingSafeEqual(got, expected)) return conn.destroy();
        authed = delivered = true;
        return gate.onControl({ onControl() {
          server.close(); // one bootstrap per pod
          conn.write(JSON.stringify(control) + "\n");
        } });
      }
      const take = /^take ([A-Za-z0-9._-]{1,64})$/.exec(action);
      if (take && !taken) taken = gate.take(take[1], () => {
        revoked = true;
        conn.write('"revoke"\n');
        conn.setTimeout(5000, () => conn.destroy());
      });
      else if (action === "release" && taken) release();
      else return conn.destroy();
      conn.write(JSON.stringify(taken) + "\n");
    });
  });
  server.listen(socket);
  await once(server, "listening");
  fs.chmodSync(socket, 0o600);
  server.unref();
  return server;
}

export function buildScriptTools(
  agentDir: string,
  scripts: ScriptSpec[],
  env: Record<string, string>,
  libraryTools = "",
  interpreters: Record<string, string> = {},
  exec: ExecutionContext | null = null,
  /** Whether the agent can read files back (Read or Grep): only then is a
   *  long output kept in a file and previewed (tool-output.ts). */
  readable: () => boolean = () => false,
  report?: BrowserReporter,
  gate?: ReturnType<typeof browserGate>,
  liveToken?: string,
): ScriptToolResult {
  if (scripts.length === 0) {
    return { server: null, toolNames: [], promptLines: [], drainLog: () => [] };
  }
  const log: string[] = [];

  let remainingMs = () => Infinity;
  let slots: { dir: string; limit: number } | null = null;
  const slotDirs: string[] = [];
  let reading = 0;
  let pages = 0;
  const sample = report && browserPressure(report);
  let sampling: NodeJS.Timeout | undefined;
  let browsing = 0;
  const sessions = new Set<string>();
  const tools = scripts.map((spec) => {
    const shape = scriptArgShape(spec.args);
    return tool(
      spec.name,
      `${spec.description || `Run ${spec.run}.`} Runs the project script ${spec.run}; returns its output. ` +
        `Credentials it needs are already in its environment.` +
        (spec.guide ? `\n\nHow to use it (from its tool.md):\n${spec.guide}` : ""),
      shape,
      async (args, extra) => {
        const started = Date.now();
        const values = Object.fromEntries(
          Object.entries(args ?? {}).map(([k, v]) => [k, v === undefined ? "" : String(v)]),
        );
        const browserCall = spec.name === "web" && values.action?.trim().toLowerCase() === "browse";
        // An explicit read of the live page is safe immediately after handback.
        const inspect = handbackInspection(values, env.FOLDRUN_BROWSER_LIVE);
        const session = values.session || "live";
        const ending = /^end$/i.test(values.live || "");
        const denied = browserCall && gate?.enter(inspect, session, ending);
        if (denied) return { content: [{ type: "text" as const, text: denied }], isError: true };
        // Browse in markdown writes its page to outputs/page.md. Such calls that run together
        // write page-2.md, page-3.md … so none takes another's place.
        const writesPage = browserCall && values.mode?.trim().toLowerCase() === "markdown";
        if (writesPage && !reading++) pages = 0;
        const page = writesPage ? ++pages : 0;
        const bounded = boundedWeb(spec, values, exec);
        const browse = sample && bounded && browserCall;
        let result;
        try {
          if (browse) {
            browsing++;
            sample();
            sampling ??= setInterval(sample, 2000).unref();
          }
          const callEnv = {
            ...env,
            // A fetch may open the browser: held to the same web.browse limit as a browse call.
            ...(slots && isGalleryWeb(spec) ? { FOLDRUN_WEB_BROWSES_DIR: slots.dir, FOLDRUN_WEB_BROWSES_LIMIT: String(slots.limit) } : {}),
            ...(page > 1 ? { FOLDRUN_BROWSER_PAGE_FILE: `page-${page}.md` } : {}),
          };
          result = await runScript(agentDir, spec, values, callEnv, libraryTools, interpreters, exec,
            (extra as { signal?: AbortSignal } | undefined)?.signal, report, bounded ? remainingMs() : Infinity, liveToken);
          if (browse && result.code === 0) {
            const live = (values.live || env.FOLDRUN_BROWSER_LIVE || "").toLowerCase();
            if (live === "end") sessions.delete(session);
            else if (live === "true" || live === "1") sessions.add(session);
          }
        } finally {
          if (writesPage) reading--;
          if (browserCall) gate?.leave(inspect && result?.code === 0, session, ending && result?.code === 0);
          if (browse && !--browsing && !sessions.size) {
            clearInterval(sampling);
            sampling = undefined;
          }
        }
        const { code, out } = result;
        // The arguments, on the record. Without them a run says a script was
        // called and not what it was asked to do — and for a script that
        // writes to someone else's system, "it ran" is not an account of what
        // happened. Model-supplied strings only: secrets reach a script
        // through its environment, never through these.
        const shown = Object.entries(values)
          .filter(([, v]) => v !== "")
          .map(([k, v]) => `${k}=${v.length > 80 ? `${v.slice(0, 77)}…` : v}`)
          .join(", ");
        log.push(
          `${spec.name}(${shown}) → exit ${code ?? "error"} ` +
            `(${Date.now() - started}ms, ${exec?.executor ?? "sandbox"})`,
        );
        return {
          content: [{ type: "text" as const, text: `exit ${code ?? "error"}\n\n${previewOrKeep(out, { dir: agentDir, readable }, spec.name)}` }],
          isError: code !== 0,
        };
      },
    );
  });

  return {
    dispose: () => {
      clearInterval(sampling);
      for (const dir of slotDirs) fs.rmSync(dir, { recursive: true, force: true });
    },
    setStepClock: clock => { remainingMs = clock; },
    browseSlots: limit => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-browses-"));
      slotDirs.push(dir);
      slots = { dir, limit };
      return useSlots(dir, limit);
    },
    server: createSdkMcpServer({ name: "foldrun_scripts", version: "1.0.0", alwaysLoad: true, tools }),
    toolNames: scripts.map((s) => `mcp__foldrun_scripts__${s.name}`),
    promptLines: scripts.map(
      (s) =>
        `- **${s.name}** — ${s.description || `runs ${s.run}`}${
          Object.keys(s.args).length ? ` Arguments: ${Object.keys(s.args).join(", ")}.` : ""
        }`,
    ),
    drainLog: () => log.splice(0, log.length),
  };
}
