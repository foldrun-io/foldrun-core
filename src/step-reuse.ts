// FOL-668: a step may use the stored answer of an earlier step that was given exactly the same thing.
//
// Design: foldrun-infra docs/step-reuse-plan.md (three Codex rounds, 3 Dec 2026). The rule it came to: a step
// may reuse only if what it can see is pinned before it runs, and nothing it does can leave a mark. v1 is a
// read-only checker over declared files, in a sandbox. Everything here is pure: no file, store or clock is read
// except where a function takes it as an argument, so each rule has a unit test of its own.

import { hookNames } from "./hooks.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openPlain, UnsafeFileError } from "./safe-open.ts";
import type { FlowStep } from "./store.ts";
import { TOOL_MAP, toolDenials, deniedRef, grantedOwnToolNames, keptScripts } from "./tool-names.ts";
import { refList } from "./refs.ts";

/** Raised by hand whenever what goes into a key, or what a tool, parser or executor does with the same bytes,
 *  changes meaning: every older entry then misses. */
// 2: disallowedTools: takes groups and own tools away (5 Dec 2026), so an
// answer kept under the old reading may have had more than the agent has now.
export const REUSE_KEY_VERSION = 2;
/** How long a kept answer may be used, from the run that produced it (never renewed by a reuse). */
export const REUSE_MAX_AGE_MS = 7 * 24 * 3600_000;

/** The SDK tools a reusable step may hold: reading, nothing else. */
const READ_ONLY = new Set(TOOL_MAP.read);

/** What the flow file says that makes `reuse: true` impossible, read on the step as written (`foldrun check`
 *  makes these errors; the runner refuses the same). Empty when the step does not ask for reuse. */
export function reuseStepProblems(step: FlowStep): string[] {
  if (!step.reuse) return [];
  const out: string[] = [];
  const no = (what: string, why: string) => out.push(`reuse: — ${what} cannot go with reuse: (${why})`);
  if (step.inputs === undefined) out.push("reuse: — needs inputs: (the workspace/… files the agent reads, or none), so what it saw can be pinned");
  if (step.subflow) no(`[[flow:${step.subflow}]]`, "another flow's agents are not one answer");
  if (step.run !== undefined) no("run:", "a command's effects are outside what is kept");
  if (step.approve) no("approve", "a person's decision is not replayed");
  if (step.ask !== undefined) no("ask:", "a person's answer is not replayed");
  if (step.waitFor !== undefined || step.waitSecs !== undefined) no("wait:", "a reused answer does not wait");
  if (step.delegate?.length) no("delegate:", "another agent's work is not pinned");
  if (step.loop !== undefined || step.until !== undefined) no("loop:/until:", "a loop asks again by design");
  if (step.each !== undefined) no("each:", "every instance would read the same inputs:; write one agent line per item with its own paths");
  if (step.verify !== undefined && !replyOnlyVerify(step.verify)) {
    no("this verify:", "only checks of the reply itself (contains:, not-contains:, matches:) can be checked again on a stored answer; a shell command, file: or judge: reads the folder now or calls a model");
  }
  return out;
}

/** The reply-reading half of step-exec's VERIFY_ASSERTION, exactly (case-sensitive, a non-empty value): anything it
 *  accepts, checkVerify also reads as an assertion and never as a shell command (tests/step-reuse.test.ts holds the
 *  two together). */
export const REPLY_ASSERTION = /^(contains|not-contains|matches):\s*([\s\S]+)$/;
/** `contains:`, `not-contains:` and `matches:` read only the reply. */
export function replyOnlyVerify(verify: string): boolean {
  return REPLY_ASSERTION.test(verify.trim());
}

/** What makes `context: inputs` impossible on a step as written (errors). Each would hand the step the earlier
 *  results under another name, or drop the setting silently (Codex FOL-668 r1, A2, A3). */
export function contextStepProblems(step: FlowStep): string[] {
  if (step.context === undefined) return [];
  const out: string[] = [];
  if (step.subflow) out.push(`context: — not on a [[flow:${step.subflow}]] line: set it on the agents of that flow`);
  if (step.context === "inputs" && (step.each === "items" || step.each === "lines")) {
    out.push(`context: inputs — each: ${step.each} hands every instance a piece of the earlier results; use each: rows of a file named in inputs:`);
  }
  return out;
}

/** What `foldrun check` warns about `context:` (FOL-668), on the step as written. */
export function contextStepWarnings(step: FlowStep): string[] {
  if (step.context !== "inputs") return [];
  if (step.inputs === undefined) return ["context: inputs — without inputs: the agent is handed only its instruction; name the files it should read (inputs: workspace/…), or write inputs: none if that is meant"];
  return [];
}

/** Agent frontmatter, as much of it as decides reuse. */
export interface ReuseAgentFront {
  tools?: unknown;
  disallowedTools?: unknown;
  secrets?: unknown;
  hooks?: unknown;
  runtime?: unknown;
  mcpServers?: unknown;
  apis?: unknown;
  remotes?: unknown;
  agents?: unknown;
  subagents?: unknown;
  scripts?: unknown;
  skills?: unknown;
}

/** Why an agent cannot run a `reuse:` step, read from its own frontmatter (check's view; the runner decides on
 *  the effective grants, which also count AGENTS.md and the tools' own secrets). null when it can. */
/** `isStartHook`: a name in `hooks:` that is an on: start hook — asked at the door before the run, never in the
 *  step, so it does not stop reuse (the runner's stepHookOpts drops it the same way, In/Out S3). */
export function reuseAgentProblem(front: ReuseAgentFront, isStartHook: (name: string) => boolean = () => false): string | null {
  // Denials read as the runner reads them (tool-names.ts toolDenials).
  const den = toolDenials(front.disallowedTools);
  const refs = refList(front.tools).filter((r) => r.mode !== "ask" && !deniedRef(r, den));
  const grants = refs.filter((r) => !r.linked).flatMap((r) => TOOL_MAP[r.name] ?? [r.name]);
  const taken = new Set([...den.sdk, ...den.platform]);
  const extra = grants.filter((t) => !READ_ONLY.has(t) && !taken.has(t));
  // Own tools are set up even in approval mode ({x: ask}), bare or linked:
  // any one left after disallowedTools: is a capability (grantedOwnToolNames).
  const linked = grantedOwnToolNames(front);
  if (extra.length) return `its tools: grant ${[...new Set(extra)].join(", ")}; an agent whose answer is reused may only read (tools: [read])`;
  if (linked.length) return `its tools: name the project's own tools (${linked.join(", ")}); an agent whose answer is reused may only read (tools: [read])`;
  if (!taken.has("install") && !taken.has("mcp__foldrun_install__install")) return "every agent is given install unless it says disallowedTools: [install]; an agent whose answer is reused may only read";
  const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "" && !(typeof v === "object" && !Object.keys(v as object).length));
  if (has(front.secrets)) return "it declares secrets:, and a secret's rotation cannot be seen in what is kept";
  // Names read as the runner reads them (hookNames: lists, `a, b`, [[links]]); an object (Claude Code's own hooks) stays as written.
  const stepHooks = Array.isArray(front.hooks) || typeof front.hooks === "string" ? hookNames(front.hooks).filter((h) => !isStartHook(h)) : front.hooks;
  if (has(stepHooks)) return "it has hooks:, which can change what the agent sees or answers";
  if (has(front.runtime)) return "it declares runtime:, whose install runs code before the first read";
  for (const k of ["mcpServers", "apis", "remotes", "agents", "subagents", "scripts"] as const) {
    // A denied inline script never runs (runner.ts), so only the kept ones count.
    if (has(k === "scripts" ? keptScripts(front.scripts, den) : front[k])) return `it declares ${k}:, which reach past the pinned files`;
  }
  return null;
}

/** The effective grants of a step as the runner built them (agentContext): the authoritative reuse check. */
export interface EffectiveReuseView {
  allowedTools: string[];
  secretNames: string[];
  hookNames: string[];
  runtimeDeclared: boolean;
  outward: boolean;
  sandboxed: boolean;
  testRun: boolean;
  /** Everything else the step could call or be told by: consulted colleagues, MCP servers, http and script tools,
   *  outside agents, sub-agents, delegates, a second model. Any one of them reaches past the pinned files. */
  reachesOut: string[];
  /** An A2A, end-customer or shared-session run, or one with held uploads, a snapshot or media. */
  specialRun: string | null;
}

/** Why this step, as it will really run, cannot reuse or be kept. null when it can. */
export function effectiveReuseProblem(v: EffectiveReuseView): string | null {
  const extra = v.allowedTools.filter((t) => !READ_ONLY.has(t));
  if (extra.length) return `it may use ${extra.join(", ")}; an agent whose answer is reused may only read`;
  if (v.secretNames.length) return `it is given secrets (${v.secretNames.join(", ")})`;
  if (v.hookNames.length) return `hooks run on it (${v.hookNames.join(", ")})`;
  if (v.runtimeDeclared) return "it declares a runtime";
  if (v.reachesOut.length) return `it can reach past its files (${v.reachesOut.join(", ")})`;
  if (v.outward) return "it can act outward";
  if (!v.sandboxed) return "this install cannot give an agent only its pinned files (it needs FOLDRUN_RUN_ISOLATION=container or the hosted sandbox)";
  if (v.testRun) return "this is a test run";
  if (v.specialRun) return v.specialRun;
  return null;
}

// ── the manifest: what the step can see, pinned once ─────────────────────────

/** One file the step may read: its path relative to the workspace (or `library/…`), its bytes' SHA-256 and its
 *  mtime. mtime is in the key on purpose: a step that runs `ls -l`-like reasoning over Glob output could answer
 *  differently for the same bytes, and a touched file missing a reuse costs one model call, never a wrong answer. */
export interface ManifestEntry {
  path: string;
  sha256: string;
  mtimeMs: number;
  size: number;
}

/** The most files and bytes one manifest may pin. Past either, the step runs fresh and is not kept. */
export const MANIFEST_MAX_FILES = 2_000;
export const MANIFEST_MAX_BYTES = 64 * 1024 * 1024;

export interface ManifestResult {
  entries: ManifestEntry[];
  /** The bytes each entry was hashed from, by path: what the sandbox is given, so the step reads exactly what
   *  the key says (a file changed between the hash and the copy cannot slip in). */
  contents: Map<string, Buffer>;
  /** Why no manifest could be made (too many files, a link out of the tree), or null. */
  problem: string | null;
}

/** The filesystem as resolveManifest reads it. `list` answers null when it could not see the whole tree (too many
 *  names, a folder it could not read): a partial manifest is no manifest. `read` takes the bytes and their
 *  metadata from one checked descriptor, never following a link (safe-open.ts). */
export interface ManifestIo {
  list(root: string): string[] | null;
  read(root: string, rel: string, maxBytes: number): { bytes: Buffer; mtimeMs: number } | "absent" | "link" | "not-file";
  match(glob: string): (rel: string) => boolean;
}

/** Resolve the step's `inputs:` (exactly as written) and its own sources (`sourceGlobs`, filtered by `keepSource`,
 *  plus the named `sources`) under `root` into a sorted manifest. A symlink is refused, not followed. Reads files;
 *  reads no clock. */
export function resolveManifest(
  root: string,
  inputs: string[],
  sourceGlobs: string[],
  sources: string[],
  io: ManifestIo,
  keepSource: (rel: string) => boolean = () => true,
): ManifestResult {
  const none = (problem: string): ManifestResult => ({ entries: [], contents: new Map(), problem });
  const want = new Set<string>();
  if (inputs.length || sourceGlobs.length) {
    const all = io.list(root);
    if (!all) return none("the project has more files than can be pinned, or a folder could not be read");
    const inTests = inputs.map((g) => io.match(g));
    const srcTests = sourceGlobs.map((g) => io.match(g));
    for (const rel of all) {
      if (inTests.some((t) => t(rel)) || (srcTests.some((t) => t(rel)) && keepSource(rel))) want.add(rel);
    }
  }
  for (const s of sources) want.add(s);
  const entries: ManifestEntry[] = [];
  const contents = new Map<string, Buffer>();
  let bytes = 0;
  for (const rel of [...want].sort()) {
    if (entries.length >= MANIFEST_MAX_FILES) return none(`inputs: name more than ${MANIFEST_MAX_FILES} files`);
    let got: ReturnType<ManifestIo["read"]>;
    try {
      got = io.read(root, rel, MANIFEST_MAX_BYTES - bytes);
    } catch (err) {
      return none(err instanceof Error ? err.message : String(err));
    }
    if (got === "absent" || got === "not-file") continue; // a source that does not exist pins as absent
    if (got === "link") return none(`${rel} is a symbolic link; a reused answer's files are pinned by their bytes`);
    bytes += got.bytes.length;
    contents.set(rel, got.bytes);
    entries.push({ path: rel, sha256: crypto.createHash("sha256").update(got.bytes).digest("hex"), mtimeMs: Math.trunc(got.mtimeMs), size: got.bytes.length });
  }
  return { entries, contents, problem: null };
}

// ── the key ───────────────────────────────────────────────────────────────────

/** Everything an answer depends on. Two steps with equal parts were given exactly the same thing. */
export interface ReuseKeyParts {
  tenant: string;
  workspace: string;
  agent: string;
  /** The whole system text, with the clock line written as the project's date and timezone. */
  system: string;
  /** The final user prompt, as the sandbox receives it. */
  prompt: string;
  /** As the executor will run it: the wire model, the effective output cap, the step's clock and money bounds. */
  route: { provider: string | null; model: string; translator: string | null; effort: string | null; maxOutputTokens: number | null; maxTurns: number | null; limits: Record<string, number>; timeoutSec: number | null; budgetUsd: number | null };
  manifest: ManifestEntry[];
  /** Every image the step could run on, and the code that drives it (core's version). */
  /** The images, the runner code, the size class, which executor runs it and the resources it is given: a step that
   *  passed on one may run out of memory on another (Codex FOL-668 r2). */
  runtime: { image: string; slimImage: string; core: string; size: string; executor?: string; resources?: { cpus: unknown; memory: unknown; disk: unknown } };
  checks: { verify: string | null; output: string | null; schema: unknown };
}

/** JSON with keys sorted at every depth, so the same parts always hash the same. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export function reuseKey(parts: ReuseKeyParts): string {
  return crypto.createHash("sha256").update(`foldrun-reuse:${REUSE_KEY_VERSION}\n${canonicalJson(parts)}`).digest("hex");
}

export function digestOf(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/** The whole answer a later step reads — the reply, its last turn and its data (and whether there is any) — as one
 *  digest. Evidence and kept entries are bound to this, never to the reply alone. */
export function answerDigest(a: { result: string | null; conclusion?: string | null; data?: unknown; hasData?: boolean }): string {
  const hasData = a.hasData ?? a.data !== undefined;
  return digestOf(canonicalJson({ result: a.result ?? "", conclusion: a.conclusion ?? null, hasData, data: hasData ? (a.data ?? null) : null }));
}

// ── what is kept ──────────────────────────────────────────────────────────────

/** One kept answer. The evidence is checked again on every hit: the source run, its attempt and the reply's
 *  digest must still say what this entry says. */
export interface ReuseEntry {
  key: string;
  run: string;
  step: number;
  attempt: string;
  at: string;
  result: string;
  /** answerDigest of result, conclusion and data. */
  resultDigest: string;
  conclusion?: string | null;
  /** Present (possibly null) exactly when the answer had data. */
  hasData?: boolean;
  data?: unknown;
}

/** Can this kept entry stand for a step starting at `now`? */
export function entryUsable(e: ReuseEntry, key: string, now: number): string | null {
  if (e.key !== key) return "another key";
  if (answerDigest({ result: e.result, conclusion: e.conclusion ?? null, data: e.data, hasData: e.hasData ?? e.data !== undefined }) !== e.resultDigest) return "the kept answer does not match its digest";
  const at = Date.parse(e.at);
  if (!Number.isFinite(at) || now - at > REUSE_MAX_AGE_MS || at > now + 60_000) return "older than 7 days";
  return null;
}

/** resolveManifest's io over the real filesystem. `list` walks without following links, skipping runs/ and the
 *  folders no step reads as input; it answers null rather than a partial list. */
export function fsManifestIo(match: (glob: string) => (rel: string) => boolean): ManifestIo {
  const SKIP = new Set(["runs", "node_modules", ".git"]);
  const LIMIT = MANIFEST_MAX_FILES * 50;
  return {
    match,
    list(root: string): string[] | null {
      const out: string[] = [];
      let whole = true;
      const walk = (dir: string, rel: string) => {
        if (!whole) return;
        let names: fs.Dirent[];
        try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { whole = false; return; }
        for (const d of names) {
          if (out.length >= LIMIT) { whole = false; return; }
          const r = rel ? `${rel}/${d.name}` : d.name;
          if (d.isDirectory()) { if (!(rel === "" && SKIP.has(d.name))) walk(path.join(dir, d.name), r); }
          else out.push(r); // a link is listed, and refused by read when it is wanted
        }
      };
      walk(root, "");
      return whole ? out : null;
    },
    read(root: string, rel: string, maxBytes: number) {
      const abs = path.join(root, rel);
      try {
        const lst = fs.lstatSync(abs);
        if (lst.isSymbolicLink()) return "link";
        if (!lst.isFile()) return "not-file";
      } catch {
        return "absent";
      }
      try {
        const { fd, st } = openPlain(abs, { root, maxBytes: Math.max(0, maxBytes) });
        try {
          const bytes = Buffer.alloc(st.size);
          let at = 0;
          while (at < st.size) {
            const n = fs.readSync(fd, bytes, at, st.size - at, at);
            if (n === 0) break;
            at += n;
          }
          return { bytes: bytes.subarray(0, at), mtimeMs: st.mtimeMs };
        } finally {
          fs.closeSync(fd);
        }
      } catch (err) {
        if (err instanceof UnsafeFileError) {
          if (/larger than/.test(err.message)) throw new Error(`inputs: name more than ${MANIFEST_MAX_BYTES / 1024 / 1024} MB`);
          return "link";
        }
        throw err;
      }
    },
  };
}

/** Kept answers on one machine: one file per key beside the project's runs (runs/ is the platform's, never
 *  deployed over or copied into a sandbox). */
export function localReuseStore(workspaceRoot: string) {
  const dir = path.join(workspaceRoot, "runs", ".reuse");
  const file = (key: string) => {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("not a reuse key");
    return path.join(dir, `${key}.json`);
  };
  return {
    async get(key: string): Promise<ReuseEntry | null> {
      try { return JSON.parse(fs.readFileSync(file(key), "utf8")) as ReuseEntry; } catch { return null; }
    },
    async put(entry: ReuseEntry): Promise<void> {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file(entry.key)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entry));
      fs.renameSync(tmp, file(entry.key));
    },
  };
}

/** The step's own source files, pinned beside its inputs: its agent folder (not outputs/ or inputs/, which are
 *  per run) and the project's AGENTS.md. Library and gallery files are not staged for a reused step; what of
 *  them reaches the prompt is in the system text, which the key covers. */
export function stepSourceGlobs(agent: string): string[] {
  return [`agents/${agent}/**`];
}
export function stepSourceFilter(agent: string): (rel: string) => boolean {
  return (rel) => !rel.startsWith(`agents/${agent}/outputs/`) && !rel.startsWith(`agents/${agent}/inputs/`);
}
