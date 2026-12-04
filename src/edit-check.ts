/**
 * The syntax guard on Edit and Write (FOL-292): the text a change would leave is parsed before it is written, and a
 * change that would turn a file that parses into one that does not is refused, the file left as it was. The model sees
 * where and why, and fixes its edit — the guard SWE-agent measured (15% → 18% resolved), syntax only here: undefined
 * names and type errors come with the language-server layer (FOL-297).
 *
 * Checkers read the text on stdin and execute nothing of it:
 * - JSON in this process (files that allow comments — tsconfig, .vscode, *.jsonc — are left alone);
 * - JavaScript with this process's own node (`--check`), its environment cleared, in a neutral folder, in the grammar
 *   the file is loaded as: .cjs a script, .mjs a module, .js by the nearest package.json's "type";
 * - Python with a system python3 (`compile`, which is not running it), only where the step may already run programs
 *   unasked (inside the local walls, or in a container): a python3 found on a PATH could be the project's own.
 * A check that cannot finish in time, or a checker that is missing or fails, never blocks the change: it goes through,
 * said "not checked".
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

/** How long the checks of one change may take together, both texts. */
export const CHECK_MS = 3000;
/** Inside the local walls every check spawns a sandboxed process (FOL-715): slow on a busy machine, so it gets longer.
 *  A check that runs out of time only lets the write through, said not checked — never a refusal. */
export const CHECK_MS_WALLED = 10_000;
/** Larger texts are not checked. */
export const CHECK_MAX_BYTES = 1_000_000;

export type Verdict =
  | { kind: "ok" }
  | { kind: "errors"; errors: string[] }
  | { kind: "unchecked"; why: string };

/** JSON files every reader takes strictly (npm, composer): a comment or a trailing comma breaks them. Every other
 *  .json is held only to JSON with comments and trailing commas — tsconfig, deno, babel and many more read it so, and a
 *  list of them never ends (Codex). */
const STRICT_JSON = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|composer\.json)$/;

/** JSON with comments and trailing commas, as plain JSON: comments become spaces and a comma before } or ] goes, never
 *  inside a string. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && !"\n\r\u2028\u2029".includes(text[i]!)) i++;
      // A line separator ends it but is no JSON whitespace: it goes with the comment.
      if (text[i] === "\u2028" || text[i] === "\u2029") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      // An unclosed comment is an error: left in, it fails the parse.
      if (end < 0) return out + text.slice(i);
      i = end + 2;
      out += " ";
    } else {
      out += c;
      i++;
    }
  }
  // Only a comma after a value: {,} and [,] stay errors.
  // Repeated: nested closers share characters between matches ("x",},}).
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/([^\s,[{])(\s*),(\s*[}\]])/g, "$1$2$3");
  }
  return out;
}

/** Which checker a file has, if any. */
export function checkerFor(file: string): "json" | "js" | "py" | null {
  const f = file.replace(/\\/g, "/");
  // Babel reads its JSON files as JSON5 and TypeScript its configs looser still (unquoted keys, an empty file): not
  // ours to judge — a tsconfig's errors come with the language-server layer (FOL-297).
  if (/(^|\/)(\.babelrc(\.json)?|babel\.config\.json|[tj]sconfig[^/]*\.json)$/.test(f)) return null;
  if (/\.jsonc?$/i.test(f)) return "json";
  if (/\.(js|cjs|mjs)$/i.test(f)) return "js";
  if (/\.py$/i.test(f)) return "py";
  return null;
}

/**
 * The grammar node loads a file in: .mjs a module, .cjs a script, a .js file by the nearest package.json's "type" —
 * "module" or "commonjs" when it says so, else either (node detects it, Codex). A package.json is read only when it is
 * a plain file of a sane size the walls let this session read (`canRead`): a pipe or a denied path decides nothing.
 */
export function jsMode(file: string, walled = false): "commonjs" | "module" | "either" {
  if (/\.mjs$/i.test(file)) return "module";
  if (/\.cjs$/i.test(file)) return "commonjs";
  // Inside the walls this process reads nothing on the project's word: a path the walls deny could be swapped in
  // between their check and the open (Codex). Either grammar then — never a refusal node would not give.
  if (walled) return "either";
  for (let d = path.dirname(path.resolve(file)); ; d = path.dirname(d)) {
    // node's package scope stops at a node_modules folder (Codex): no type found, either grammar.
    if (path.basename(d) === "node_modules") return "either";
    const pj = path.join(d, "package.json");
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(pj);
    } catch {
      // none here: further up
    }
    if (st) {
      // Read by a descriptor opened without waiting and judged by itself: a pipe swapped in after the stat cannot
      // hold this process, nor a file grown past the cap (Codex).
      const text = readBounded(pj, 1_000_000);
      if (text === null) return "either";
      try {
        const j = JSON.parse(text);
        return j && j.type === "module" ? "module" : j && j.type === "commonjs" ? "commonjs" : "either";
      } catch {
        return "either";
      }
    }
    if (path.dirname(d) === d) return "either";
  }
}

/** A system python3 that runs nothing else first. On macOS /usr/bin/python3 without the command line tools opens an
 *  install dialog, so it counts only when they are there. */
export function systemPython(platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): string | null {
  const darwinTools = exists("/Library/Developer/CommandLineTools/usr/bin/python3") || exists("/Applications/Xcode.app/Contents/Developer/usr/bin/python3");
  const dirs = platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : ["/usr/bin", "/usr/local/bin"];
  // The newest found first: newer Python reads more syntax, and an older one would refuse what the project's accepts.
  const versioned: string[] = [];
  for (let minor = 20; minor >= 8; minor--) for (const d of dirs) versioned.push(`${d}/python3.${minor}`);
  const plain = platform === "darwin" ? ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", ...(darwinTools ? ["/usr/bin/python3"] : [])] : ["/usr/bin/python3", "/usr/local/bin/python3"];
  return [...versioned, ...plain].find((p) => exists(p)) ?? null;
}

const PY_CHECK =
  "import sys\n" +
  "src = sys.stdin.buffer.read()\n" +
  "try:\n" +
  "    compile(src, sys.argv[1], 'exec', dont_inherit=True)\n" +
  "except (SyntaxError, ValueError) as e:\n" +
  "    print('%s:%s: %s: %s (checked with Python %d.%d)' % (getattr(e, 'lineno', None) or '?', getattr(e, 'offset', None) or '?', type(e).__name__, getattr(e, 'msg', None) or e, sys.version_info[0], sys.version_info[1]))\n" +
  "    sys.exit(1)\n";

/** Run one checker program with the text on stdin: exit 0 = parses, 1 = a syntax error (its words), else unchecked. */
type Runner = (program: string, args: string[], input: string, ms: number) => Promise<{ code: number | null; out: string; timedOut: boolean }>;

/** Directly, from a neutral folder, with nothing of this process's environment. */
export const runDirect: Runner = (program, args, input, ms) =>
  new Promise((resolve) => {
    const child = spawn(program, args, { cwd: "/", env: { PATH: "/usr/bin:/bin" } as Record<string, string> as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let out = "";
    let timedOut = false;
    const take = (b: Buffer) => {
      if (out.length < 20_000) out += b.toString("utf8");
    };
    child.stdout!.on("data", take);
    child.stderr!.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // gone
      }
    }, Math.max(1, ms));
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, out, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, timedOut });
    });
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(input);
  });

/** The grammar a package.json's text gives a .js file: its "type", or either when it says none or is not one. */
export function typeOf(text: string | null | undefined): "commonjs" | "module" | "either" {
  if (text === null) return "either";
  if (text === undefined) return "either";
  try {
    const j = JSON.parse(text);
    return j && j.type === "module" ? "module" : j && j.type === "commonjs" ? "commonjs" : "either";
  } catch {
    return "either";
  }
}

/** A file's text, read by a descriptor opened without waiting, only if it is a plain file of at most `max` bytes:
 *  null otherwise (a pipe, a device, too large, gone). */
export function readBounded(file: string, max = CHECK_MAX_BYTES): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(max + 1);
    let got = 0;
    while (got <= max) {
      const n = fs.readSync(fd, buf, got, max + 1 - got, got);
      if (n <= 0) break;
      got += n;
    }
    return got > max ? null : buf.subarray(0, got).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** node's words for a syntax error on stdin: "line L: SyntaxError: …". */
/**
 * The node that checks JavaScript: this process's own, or under Bun (whose --check is no check) a node binary in the
 * system's own places (Homebrew, /usr/local, /usr) — never bun itself, never one from PATH. Null when there is none.
 */
export function nodeForCheck(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!(globalThis as { Bun?: unknown }).Bun) return process.execPath;
  // Fixed system places only, never PATH: a project's node_modules/.bin (an npm script's PATH) would put a program
  // of the project's choosing in the checker's seat, run with no walls (Codex r2, 4 Dec 2026).
  // Not on Windows: its places come from the environment a project may set, and a stalled checker there cannot be
  // ended as a process group (Codex r4). The edit goes ahead unchecked, and says so.
  if (process.platform === "win32") return null;
  void env;
  const dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  // Where the program itself lives (after links) must be an install, not a folder someone builds node in: the
  // package managers' and the system's own places (Codex r3: /usr/local/bin/node may link into a checkout).
  const installed = ["/opt/homebrew/Cellar/", "/opt/homebrew/opt/", "/usr/local/Cellar/", "/usr/local/opt/", "/usr/local/bin/", "/usr/local/lib/nodejs/", "/usr/bin/", "/usr/lib/nodejs/"];
  for (const d of dirs) {
    const p = path.join(d, "node");
    try {
      const real = fs.realpathSync(p);
      if (/bun(\.exe)?$/i.test(path.basename(real))) continue;
      if (!installed.some((d) => real.startsWith(d.endsWith(path.sep) ? d : d + path.sep))) continue;
      fs.accessSync(real, fs.constants.X_OK);
      if (fs.statSync(real).isFile()) return real;
    } catch {
      /* not here */
    }
  }
  return null;
}

export function nodeError(out: string): string {
  const line = /\[stdin\]:(\d+)/.exec(out)?.[1];
  const msg = /^(SyntaxError: .*)$/m.exec(out)?.[1] ?? out.trim().split("\n").filter(Boolean).pop() ?? "syntax error";
  return `${line ? `line ${line}: ` : ""}${msg}`;
}

export interface CheckOptions {
  /** The step may run programs unasked here (local walls up, or a container): Python is checked too. */
  programs: boolean;
  /** How Python is run: through the walls when they are up. */
  runPython?: Runner;
  /** How node is run (tests). */
  runNode?: Runner;
  /** The local walls are up: no project file is read by this process to decide a grammar. */
  walled?: boolean;
  /** Inside the walls: the nearest package.json above `file`, read there — its text, null when there is none, or
   *  undefined when it could not be read (either grammar then). */
  manifest?: (file: string, ms: number) => Promise<string | null | undefined>;
  /** Milliseconds left for this check. */
  ms: number;
  python?: string | null;
}

/** Does `text`, as the content of `file`, parse? */
export async function checkText(file: string, text: string, o: CheckOptions): Promise<Verdict> {
  const kind = checkerFor(file);
  if (!kind) return { kind: "ok" };
  if (Buffer.byteLength(text) > CHECK_MAX_BYTES) return { kind: "unchecked", why: "the file is over 1 MB" };
  if (o.ms <= 0) return { kind: "unchecked", why: "no time was left to check it" };
  if (kind === "json") {
    const strict = STRICT_JSON.test(file.replace(/\\/g, "/"));
    try {
      // A byte-order mark is not part of the text (node, TypeScript and npm skip it).
      const body = text.replace(/^\uFEFF/, "");
      JSON.parse(strict ? body : stripJsonc(body));
      return { kind: "ok" };
    } catch (err) {
      return { kind: "errors", errors: [String(err instanceof Error ? err.message : err)] };
    }
  }
  if (kind === "js") {
    const until = Date.now() + o.ms;
    let mode = jsMode(file, o.walled === true);
    if (o.walled && mode === "either" && !/\.(mjs|cjs)$/i.test(file) && o.manifest) mode = typeOf(await o.manifest(file, o.ms));
    // On Bun, process.execPath is bun, whose --check passes broken code, and Bun's own parser runs macro imports
    // (code of the project's choosing, outside the walls: Codex, 4 Dec 2026). A real node checks it instead, run as
    // any check is; no node, no check.
    // A test's own runner is given the program's name only; it runs nothing of the project.
    const checker = o.runNode ? process.execPath : nodeForCheck();
    if (!checker) return { kind: "unchecked", why: "no node to check it with" };
    const once = async (asModule: boolean): Promise<Verdict> => {
      const args = asModule ? ["--input-type=module", "--check", "-"] : ["--check", "-"];
      const r = await (o.runNode ?? runDirect)(checker, args, text, until - Date.now());
      if (r.timedOut) return { kind: "unchecked", why: "the check took too long" };
      if (r.code === 0) return { kind: "ok" };
      // JSX (React projects keep it in .js) is no JavaScript node reads: its first < is this error — not ours to judge.
      if (r.code === 1 && /SyntaxError: Unexpected token '<'/.test(r.out)) return { kind: "unchecked", why: "it may be JSX" };
      if (r.code === 1 && /SyntaxError/.test(r.out)) return { kind: "errors", errors: [nodeError(r.out)] };
      return { kind: "unchecked", why: "the checker failed" };
    };
    if (mode !== "either") return once(mode === "module");
    // Either grammar: errors only when both say so; the module's words when it reads like one.
    const script = await once(false);
    if (script.kind !== "errors") return script;
    if (until - Date.now() <= 0) return { kind: "unchecked", why: "the check took too long" };
    const mod = await once(true);
    if (mod.kind !== "errors") return mod;
    return /^\s*(import|export)\b/m.test(text) ? mod : script;
  }
  // Python
  if (!o.programs) return { kind: "unchecked", why: "Python is checked only where commands run in a sandbox" };
  const py = o.python === undefined ? systemPython() : o.python;
  if (!py) return { kind: "unchecked", why: "no system python3 to check it with" };
  const r = await (o.runPython ?? runDirect)(py, ["-I", "-S", "-c", PY_CHECK, path.basename(file)], text, o.ms);
  if (r.timedOut) return { kind: "unchecked", why: "the check took too long" };
  if (r.code === 0) return { kind: "ok" };
  if (r.code === 1) {
    const m = /^(\?|\d+):(\?|\d+): (.*)$/m.exec(r.out);
    if (m) return { kind: "errors", errors: [`line ${m[1]}${m[2] !== "?" ? `:${m[2]}` : ""}: ${m[3]}`] };
  }
  return { kind: "unchecked", why: "the checker failed" };
}

export type Guard = { refuse: string } | { note: string | null };

/**
 * Whether a change may be written: refused only when it turns a file that parses (or a new file) into one that does
 * not — a file already broken may be repaired step by step, though a parser names only its first error (Codex).
 * Each check has its own deadline (FOL-715).
 */
export async function guardChange(
  file: string,
  /** What is there now (null: a new file), or how to read it — asked only when the change does not parse (Codex);
   *  { unreadable: true } when it cannot be read, which is never refused for. */
  beforeOf: string | null | (() => Promise<string | null | { unreadable: true }>),
  after: string,
  o: Omit<CheckOptions, "ms">,
  ms = CHECK_MS,
): Promise<Guard> {
  const now = await checkText(file, after, { ...o, ms });
  if (now.kind === "ok") return { note: null };
  if (now.kind === "unchecked") return { note: checkerFor(file) === "py" && !o.programs ? null : `syntax not checked: ${now.why}` };
  const got = typeof beforeOf === "function" ? await beforeOf() : beforeOf;
  if (got !== null && typeof got === "object") return { note: `syntax not checked against the file as it was: it could not be read` };
  const before = got;
  if (before !== null) {
    // The old text gets its own time (FOL-715): on a busy machine the sandboxed first check can use most of the
    // deadline, and a check that never ran must not read as a file that was already broken.
    const was = await checkText(file, before, { ...o, ms });
    if (was.kind === "unchecked") return { note: `syntax not checked against the file as it was: ${was.why}` };
    if (was.kind !== "ok") return { note: `it still does not parse: ${now.errors[0]}` };
  }
  return {
    refuse:
      `${before === null ? "not written" : "not applied"} — ${file} would ${before === null ? "not parse" : "stop parsing"}: ${now.errors.slice(0, 3).join("; ")}. ` +
      `The file is ${before === null ? "not created" : "unchanged"}. Fix the change; if the file is meant not to parse (a test fixture), send it again with allow_syntax_errors: true.`,
  };
}
