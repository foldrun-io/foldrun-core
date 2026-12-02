// FOL-668: a step may use the stored answer of an earlier step that was given exactly the same thing.
//
// Design: foldrun-infra docs/step-reuse-plan.md (three Codex rounds, 3 Dec 2026). The rule it came to: a step
// may reuse only if what it can see is pinned before it runs, and nothing it does can leave a mark. v1 is a
// read-only checker over declared files, in a sandbox. Everything here is pure: no file, store or clock is read
// except where a function takes it as an argument, so each rule has a unit test of its own.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FlowStep } from "./store.ts";
import { builtinToolNames, linkedToolNames, TOOL_MAP } from "./tool-names.ts";

/** Raised by hand whenever what goes into a key, or what a tool, parser or executor does with the same bytes,
 *  changes meaning: every older entry then misses. */
export const REUSE_KEY_VERSION = 1;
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
  if (step.inputs === undefined) out.push("reuse: — needs inputs: (the workspace/… files the step reads, or none), so what it saw can be pinned");
  if (step.subflow) no(`[[flow:${step.subflow}]]`, "another flow's steps are not one answer");
  if (step.run !== undefined) no("run:", "a command's effects are outside what is kept");
  if (step.approve) no("approve", "a person's decision is not replayed");
  if (step.ask !== undefined) no("ask:", "a person's answer is not replayed");
  if (step.waitFor !== undefined || step.waitSecs !== undefined) no("wait:", "a reused step does not wait");
  if (step.delegate?.length) no("delegate:", "another agent's work is not pinned");
  if (step.loop !== undefined || step.until !== undefined) no("loop:/until:", "a loop asks again by design");
  if (step.each !== undefined) no("each:", "every instance would read the same inputs:; write one step per item with its own paths");
  if (step.verify !== undefined && !replyOnlyVerify(step.verify)) {
    no("this verify:", "only checks of the reply itself (contains:, not-contains:, matches:) can be checked again on a stored answer; a shell command, file: or judge: reads the folder now or calls a model");
  }
  return out;
}

/** `contains:`, `not-contains:` and `matches:` read only the reply. */
export function replyOnlyVerify(verify: string): boolean {
  return /^\s*(contains|not-contains|matches):/i.test(verify);
}

/** What `foldrun check` warns about `context:` (FOL-668), on the step as written. */
export function contextStepWarnings(step: FlowStep): string[] {
  if (step.context !== "inputs") return [];
  if (step.inputs === undefined) return ["context: inputs — without inputs: the step is handed only its instruction; name the files it should read (inputs: workspace/…), or write inputs: none if that is meant"];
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
export function reuseAgentProblem(front: ReuseAgentFront): string | null {
  const grants = builtinToolNames(front.tools, true).flatMap((t) => TOOL_MAP[t] ?? [t]);
  const taken = new Set(builtinToolNames(front.disallowedTools).flatMap((t) => TOOL_MAP[t] ?? [t]));
  const extra = grants.filter((t) => !READ_ONLY.has(t) && !taken.has(t));
  if (linkedToolNames(front.tools).length) return `its tools: name the project's own tools (${linkedToolNames(front.tools).join(", ")}); a reused step may only read (tools: [read])`;
  if (extra.length) return `its tools: grant ${[...new Set(extra)].join(", ")}; a reused step may only read (tools: [read])`;
  if (!taken.has("install")) return "every agent is given install unless it says disallowedTools: [install]; a reused step may only read";
  const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "" && !(typeof v === "object" && !Object.keys(v as object).length));
  if (has(front.secrets)) return "it declares secrets:, and a secret's rotation cannot be seen in what is kept";
  if (has(front.hooks)) return "it has hooks:, which can change what the step sees or answers";
  if (has(front.runtime)) return "it declares runtime:, whose install runs code before the first read";
  for (const k of ["mcpServers", "apis", "remotes", "agents", "subagents", "scripts"] as const) {
    if (has(front[k])) return `it declares ${k}:, which reach past the pinned files`;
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
  /** An A2A, end-customer or shared-session run, or one with held uploads, a snapshot or media. */
  specialRun: string | null;
}

/** Why this step, as it will really run, cannot reuse or be kept. null when it can. */
export function effectiveReuseProblem(v: EffectiveReuseView): string | null {
  const extra = v.allowedTools.filter((t) => !READ_ONLY.has(t));
  if (extra.length) return `it may use ${extra.join(", ")}; a reused step may only read`;
  if (v.secretNames.length) return `it is given secrets (${v.secretNames.join(", ")})`;
  if (v.hookNames.length) return `hooks run on it (${v.hookNames.join(", ")})`;
  if (v.runtimeDeclared) return "it declares a runtime";
  if (v.outward) return "it can act outward";
  if (!v.sandboxed) return "this install cannot give a step only its pinned files (it needs FOLDRUN_RUN_ISOLATION=container or the hosted sandbox)";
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

/** Resolve `inputs:` globs plus the step's own source paths under `root` into a sorted manifest. Symlinks are
 *  refused, not followed: a link could point outside what the key covers. Reads files; reads no clock. */
export function resolveManifest(
  root: string,
  globs: string[],
  sources: string[],
  io: { list: (root: string) => string[]; stat: (p: string) => { mtimeMs: number; size: number; isFile: boolean; isLink: boolean } | null; read: (p: string) => Buffer; match: (glob: string) => (rel: string) => boolean },
  keep?: (rel: string) => boolean,
): ManifestResult {
  const want = new Set<string>();
  if (globs.length) {
    const tests = globs.map((g) => io.match(g));
    for (const rel of io.list(root)) if (tests.some((t) => t(rel)) && (!keep || keep(rel))) want.add(rel);
  }
  for (const s of sources) want.add(s);
  const entries: ManifestEntry[] = [];
  const contents = new Map<string, Buffer>();
  let bytes = 0;
  for (const rel of [...want].sort()) {
    if (entries.length >= MANIFEST_MAX_FILES) return { entries: [], contents: new Map(), problem: `inputs: name more than ${MANIFEST_MAX_FILES} files` };
    const abs = `${root}/${rel}`;
    const st = io.stat(abs);
    if (!st) continue; // a source that does not exist (no skills/) pins as absent: absent is part of the set
    if (st.isLink) return { entries: [], contents: new Map(), problem: `${rel} is a symbolic link; a reused step's files are pinned by their bytes` };
    if (!st.isFile) continue;
    bytes += st.size;
    if (bytes > MANIFEST_MAX_BYTES) return { entries: [], contents: new Map(), problem: `inputs: name more than ${MANIFEST_MAX_BYTES / 1024 / 1024} MB` };
    const body = io.read(abs);
    contents.set(rel, body);
    entries.push({ path: rel, sha256: crypto.createHash("sha256").update(body).digest("hex"), mtimeMs: Math.trunc(st.mtimeMs), size: body.length });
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
  route: { provider: string | null; model: string; translator: string | null; effort: string | null; maxOutputTokens: number | null; maxTurns: number | null; limits: Record<string, number> };
  manifest: ManifestEntry[];
  runtime: { image: string; size: string };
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
  resultDigest: string;
  conclusion?: string | null;
  data?: unknown;
}

/** Can this kept entry stand for a step starting at `now`? */
export function entryUsable(e: ReuseEntry, key: string, now: number): string | null {
  if (e.key !== key) return "another key";
  if (digestOf(e.result) !== e.resultDigest) return "the kept reply does not match its digest";
  const at = Date.parse(e.at);
  if (!Number.isFinite(at) || now - at > REUSE_MAX_AGE_MS || at > now + 60_000) return "older than 7 days";
  return null;
}

/** resolveManifest's io over the real filesystem. `list` walks without following links, skipping the folders a
 *  step never reads as input (runs/, the platform's own). */
export function fsManifestIo(match: (glob: string) => (rel: string) => boolean) {
  const SKIP = new Set(["runs", "node_modules", ".git"]);
  return {
    match,
    list(root: string): string[] {
      const out: string[] = [];
      const walk = (dir: string, rel: string) => {
        let names: fs.Dirent[];
        try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const d of names) {
          if (out.length > MANIFEST_MAX_FILES * 20) return;
          const r = rel ? `${rel}/${d.name}` : d.name;
          if (d.isDirectory()) { if (!(rel === "" && SKIP.has(d.name))) walk(path.join(dir, d.name), r); }
          else out.push(r); // files and links: a link is refused by stat below when it matches
        }
      };
      walk(root, "");
      return out;
    },
    stat(p: string) {
      try { const st = fs.lstatSync(p); return { mtimeMs: st.mtimeMs, size: st.size, isFile: st.isFile(), isLink: st.isSymbolicLink() }; } catch { return null; }
    },
    read: (p: string) => fs.readFileSync(p),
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
