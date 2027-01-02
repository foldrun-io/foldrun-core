// Whole-step isolation: the model loop itself inside a container.
//
// container.ts isolates *declared script tools* — real code the author chose
// to ship. This isolates the rest: the agent's built-in Read/Write/Bash,
// which otherwise run in the server process behind path checks. Path checks
// are argument inspection; a container is an operating system saying no. The
// hosted platform runs every step this way (FOLDRUN_RUN_ISOLATION=container);
// the CLI keeps the in-process path, because on a laptop the "server process"
// is the user's own shell and there is nothing to protect it from.
//
// Shape: copy the workspace in, run the driver, stream events out as JSONL,
// copy changes back through a filter. Copying, not mounting, for the same
// reasons as container.ts — and because the copy-out filter is where the
// spec's write rules become physics: whatever happened inside, knowledge/,
// secrets and run history cannot come back changed, because they are not
// copied back at all (secrets and runs/ were never copied in).
//
// The runner image bundles @foldrun/core itself, so the driver runs the same
// executeStep the server would — one implementation, two homes.

import { driverBrowserEvent, type BrowserEvent } from "./browser-events.ts";
import { stepWaitAllowanceSec } from "./operator.ts";
import { setLongTimeout } from "./long-timeout.ts";
import type { PlacementKind, RefusedOutput, RoomLevel } from "./store.ts";
import type { PeerInfo } from "./operator.ts";
import { isHookRecord, startAsksOf, type HookRecord, type StartAsk } from "./hooks.ts";
import { platform } from "./platform.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { CAPTURE_CAP, isPlatformPath, type ApiSpec, type Effort, type ModelCall } from "./store.ts";
import { divertedSummary, isDivertedPath, overlayTestWrites } from "./test-mode.ts";
import { recordStepOutputs, stepBytesBudget, pinRunBase, type RunBase, type StepWrite } from "./workspace-revisions.ts";
import { copyTemp, dropCopy } from "./storage-copies.ts";
import { leftOutLine, storageLeftOut } from "./step-storage.ts";
import { copyBackKind, refusedLine, keptLine, type RefusedPath } from "./copy-back.ts";
import type { CallIo, EventExtra, ExecUsage, StartApproval } from "./step-exec.ts";
import type { TokenPrice } from "./catalog.ts";
import { parseSpend, type ModelSpend } from "./model-spend.ts";
import { isFileValue, fileContent, installKeyMaterial } from "./secrets.ts";
import { safeTenantSegment, systemInstallSh, SYSTEM_FROM_INPUT_SH, INSTALL_SOCKET, ROOT_ENV_RESET_SH, ROOT_SHELL_GUARD_SH, ROOT_ENV_FILE, STEP_ENV_FILE, stepEnvShell, rootEnvShell, SNAPSHOT_KEY_FILE, type RuntimeSpec } from "./runtime.ts";
import { egressCaSh, type NetworkLevel } from "./network.ts";
import { anyMemoryMi } from "./resources.ts";
import type { ScriptSpec } from "./script-tools.ts";
import { STARTUP_PHASES, type StartupPhase, type StartupPhases } from "./startup.ts";
import type { ConsultSpec } from "./agent-tools.ts";
import type { DelegateSpec, SubagentSpec } from "./subagents.ts";
import { isOperatorEvent, type OperatorEvent } from "./operator.ts";
import type { SearchRoot, RunDigest } from "./context-tools.ts";
import type { TranslatorSpec } from "./translator.ts";
import { parseBrowserPod, type BrowserPodOutcome } from "./browser-pod.ts";
import type { RemoteSpec } from "./a2a-remotes.ts";
import { validDisplay, type DisplayDeclared } from "./tool-titles.ts";
import { putStepState, getStepState, dropStepState } from "./step-state.ts";
import { stageRunInputs, type RunInputFile } from "./storage.ts";
import { INPUTS_DIR, stagedLine } from "./run-inputs.ts";
import { textBesideInputs } from "./input-text.ts";
import { openPlain, readPlain, readPlainText, UnsafeFileError } from "./safe-open.ts";
import { knownFdSha, knownFileSha, LARGE_FILE_BYTES } from "./file-sha.ts";

/** What crosses the boundary. Everything in here is values — pre-resolved
 *  secrets in headers, assembled prompt, serializable MCP configs. */
export interface ContainerStepInput {
  browserWaitSec?: number;
  agentRel: string; // "agents/<name>" inside the workspace
  /** run: (FOL-667) — run this command in place of the model; its stdin and input files beside it. */
  command?: string;
  commandStdin?: string;
  commandFiles?: { loop_notes?: string; previous?: string; item?: string; item_json?: string; event?: string; task?: string };
  /** Env variable names that hold the step's secrets (names, never values). */
  commandSecretNames?: string[];
  /** A person approved this step before it ran: its file tools may write
   *  configuration and code inside the sandbox too (FOL-96). */
  configWrites?: boolean;
  prompt: string;
  model: string;
  effort?: Effort | null;
  systemPrompt: string;
  allowed: string[];
  disallowedTools?: string[];
  toolSearch?: boolean;
  sdkToolReferences?: boolean;
  mcpNames: string[];
  /** http/stdio configs only — in-process servers are rebuilt inside. */
  mcpServers: Record<string, McpServerConfig>;
  apis: ApiSpec[]; // headers pre-substituted from the vault, host-side
  /** `remotes:` — outside A2A agents, each spec's `token` filled host-side
   *  (`${NAME}` for the egress proxy, or the value with no proxy), and the
   *  run and step its handles are kept under (a2a-tools.ts). */
  a2a?: { remotes: RemoteSpec[]; runId: string | null; step: number | null };
  scripts: ScriptSpec[];
  /** The agent's `runtime:` declaration — the driver builds the venv/npm
   *  prefix inside the container, where the network is. Without this,
   *  dependency-using scripts worked locally and failed only in production
   *  isolation, which is the worst place for a difference. */
  runtime: RuntimeSpec | null;
  /** Colleagues this agent may consult — persona + model, gathered from
   *  their agent.md files host-side. The driver rebuilds the consult tools
   *  in here; the callees run toolless, so nothing else need cross. */
  consults: ConsultSpec[];
  /** `subagents:` — built host-side (runner.ts), plain JSON. */
  subagents?: SubagentSpec[];
  /** `sandbox: own` sub-agents — offered as delegate_<name> tools; their
   *  jobs run on the worker in sandboxes of their own (delegate-tools.ts). */
  delegates?: DelegateSpec[];
  timeoutSec?: number;
  /** The step's spend ceiling and the model's per-token price — see
   *  step-exec.ts. Values, so the driver can enforce them in the pod. */
  budgetUsd?: number | null;
  budgetNote?: string;
  price?: TokenPrice | null;
  modelPrices?: Record<string, TokenPrice>;
  verify?: string;
  /** The model `verify: judge:` grades with (the workspace's `judge:`). */
  judgeModel?: string;
  judgeEffort?: string;
  /** `output: json` — checked inside, where the reply is. */
  output?: "json";
  /** `schema:` and `max_turns:`, resolved host-side — see ExecOptions. */
  schema?: Record<string, unknown> | boolean;
  maxTurns?: number;
  /** `capture:` resolved host-side (FOL-54 step 4) — see ExecOptions. */
  capture?: "metadata" | "full";
  /** `limits:` resolved host-side, and the SDK-name → foldrun-name map the
   *  count reads (limits.ts) — enforced in the pod by the same hook. */
  limits?: Record<string, number>;
  /** `hooks:` names, resolved inside the sandbox against its own roots. */
  hookNames?: string[];
  hookBase?: Record<string, unknown>;
  teamHookNames?: string[];
  toolOwners?: Record<string, string>;
  /** The declared `apis:` owners by wire name, for a call's display (set with or without limits). */
  apiOwners?: Record<string, string>;
  /** tools: [search] — the directories to search, as paths INSIDE the
   *  container (/workspace/…, /library/…). */
  search?: SearchRoot[];
  /** tools: [history] — the workspace's recent runs, gathered host-side. */
  history?: RunDigest[];
  /** tools: [desks] — the account's other workspaces' runs, gathered host-side. */
  desks?: RunDigest[];
  /** tools: [ask] — ask_person, and how long it may wait for an answer. */
  /** `waitLeftSec`: the step's paid waiting left for answers (FOL-654); a
   *  driver given none lets each question wait its own timeout. */
  ask?: { timeoutSec: number; waitLeftSec?: number };
  /** FOL-167: a tool.before hook granted `can: [ask]` is among the step's: how
   *  long one approval may wait, and the step's paid waiting left — one
   *  allowance with ask_person's (the same `waitLeftSec` when both are set). */
  hookAsk?: { timeoutSec: number; waitLeftSec?: number };
  /** FOL-794: asks of the step's agent.before hooks a person already approved (ExecOptions.startApprovals). */
  startApprovals?: StartApproval[];
  /** tools: [peers] — this step's agent and the other steps of its
   *  parallel group, gathered host-side at launch. The driver rebuilds the
   *  colleagues' tools in here over the lease's /peers door. */
  peers?: { self: string; siblings: PeerInfo[] };
  /** tools: [text] — extract_text, rebuilt in here over the lease's /text
   *  door to the extraction service (text-tool.ts). */
  generate?: boolean;
  text?: boolean;
  /** tools: [symbols] (FOL-297): definitions and references by a language server, run in this container. */
  symbols?: boolean;
  /** tools: [debate, review] (FOL-444): rebuilt in here over the lease's /second door (second-tool.ts). */
  second?: { tools: ("debate" | "review")[]; model: string };
  /** A Chat-Completions provider: the driver starts the runtime's translator
   *  on loopback and points the SDK at it. Null or absent: the env's
   *  ANTHROPIC_BASE_URL is spoken to directly. */
  translator?: TranslatorSpec | null;
  /** A granted tool acts outward (`outward: true`): an executor that could
   *  put a browsing step on the slim image keeps this one on the full image,
   *  where a browser in the step is always there (browser-pod.ts). */
  outward?: boolean;
  /** "full" — this attempt must have the full image: the re-run after the
   *  browser pod was lost. Absent lets the executor choose. */
  image?: "full";
}

/**
 * How long the sandbox actually existed, measured host-side — the driver
 * cannot time its own cold start, because it isn't running yet.
 *
 * The split is where the two executors differ, so read it per executor:
 * `sandboxMs` is scheduling and admission (docker `create` returns almost
 * at once; a gVisor pod's Ready is the real cold-start number), and
 * `firstOutputMs` is guest boot to the driver's first line (for docker
 * that's where the cold start actually lands, since `start` is when the
 * container boots). `totalMs` is what the platform rented either way, and
 * is the only one billing should ever use.
 */
export interface StepTiming {
  sandboxMs: number;
  firstOutputMs: number | null;
  totalMs: number;
  /** Where the start-up went, phase by phase — see STARTUP_PHASES. Absent
   *  from an executor that marks none, and from a resumed driver (the
   *  first driver's phases are on the record already). */
  phases?: StartupPhases;
  /** When the phases count from: the epoch ms the executor began the step
   *  (FOL-122) — what places them on the clock (StepRecord.startupAt). Set
   *  beside `phases` only. */
  origin?: number;
}

/** The start-up phases and what each marks — startup.ts, where every
 *  surface that shows them reads them from (FOL-74). */
export { STARTUP_PHASES, type StartupPhase, type StartupPhases };

/** A sandbox-side mark: which phase ended, and when (epoch ms, the
 *  sandbox's clock — the same machine's as the worker's on one node). */
export function parseDriverMark(line: string): { name: StartupPhase; at: number } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{"e":"mark"')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed.e !== "mark" || typeof parsed.at !== "number" || !Number.isFinite(parsed.at)) return null;
    return (STARTUP_PHASES as readonly string[]).includes(parsed.name) ? { name: parsed.name, at: parsed.at } : null;
  } catch {
    return null;
  }
}

export interface StepActuals {
  busyCpuSecs: number | null;
  peakMemBytes: number | null;
  /** Seconds the CPU cap held the sandbox back. Absent before 26 Oct 2026. */
  throttledSecs?: number | null;
  rxBytes: number | null;
  txBytes: number | null;
}

/** FOL-668: did a pinned step leave the workspace other than it was handed? Nothing of it is applied either way. */
export function pinnedTreeChanged(wsIn: string, wsOut: string): boolean {
  // Every entry, not only what copy-back would take: a link, a folder copy-back skips, a file's bytes (Codex r2).
  const all = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const abs = path.join(d, e.name);
        const rel = path.relative(dir, abs).replaceAll("\\", "/");
        if (e.isSymbolicLink()) out[rel] = "link:" + fs.readlinkSync(abs);
        else if (e.isDirectory()) walk(abs); // an empty folder the driver made is no change to the answer
        else if (e.isFile()) out[rel] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
        else out[rel] = "other";
      }
    };
    if (fs.existsSync(dir)) walk(dir);
    return out;
  };
  const a = all(wsIn);
  const b = all(wsOut);
  const ka = Object.keys(a);
  return ka.length !== Object.keys(b).length || ka.some((k) => a[k] !== b[k]);
}

export interface ContainerStepOutcome {
  /** Fixed reason observed by the host. Never accepted from the driver. */
  ours?: string;
  /** FOL-668: a pinned (reuse:) step changed its files, or its copy-out failed: its answer is not kept. */
  pinnedChanged?: boolean;
  status: "completed" | "failed";
  /** No room to start, and the step may wait in the queue rather than here
   *  (`room.mayDefer`): why. Nothing ran and nothing was rented — not a
   *  failure, not an attempt. `status` is not read when this is set. */
  deferred?: string;
  result: string | null;
  /** Why the sandbox ended when the step did not: what the cluster said
   *  (OOMKilled, Evicted, the pod gone). Absent when the driver finished
   *  and said so itself. A retry policy reads this. */
  reason?: string | null;
  /** The model's final text block — see StepRecord.conclusion. Crosses the
   *  boundary with the rest of the outcome; the driver spreads it. */
  conclusion?: string | null;
  /** The step's shell `verify:` said the whole run must end, and why
   *  (ExecOutcome.failRun, FOL-450). */
  failRun?: string;
  /** FOL-794: agent.before hooks asked a person, and nothing ran (ExecOutcome.startAsk). */
  startAsk?: StartAsk[];
  /** The parsed JSON of an `output: json` step, crossing back as a value. */
  data?: unknown;
  costUsd: number | null;
  usage?: ExecUsage | null;
  /** Model turns, and why the last one ended — see ExecOutcome. */
  turns?: number;
  stopReason?: string | null;
  /** Every turn priced at its own model, when sub-agents ran on others —
   *  see ExecOutcome.turnsCostUsd. */
  turnsCostUsd?: number;
  /** Every model call's tokens by model — see ExecOutcome.spend. */
  spend?: ModelSpend[];
  /** The second model's calls (tools: [debate, review]), apart from costUsd: see ExecOutcome.sideCostUsd. */
  sideCostUsd?: number;
  /** What the sandbox actually touched — see the driver's readActuals. */
  res?: StepActuals | null;
  /** Set by the isolated executors only — an in-process step rents no
   *  sandbox, so it has no compute seconds to bill. */
  timing?: StepTiming | null;
  /** Which runner image the sandbox ran, as the executor chose it: `pod`
   *  when a browsing step ran on slim and browsed through the account's
   *  browser pod. Absent from an executor with one image. */
  image?: { variant: "full" | "slim"; why?: string; pod?: boolean } | null;
  /** The pod's reconnects and, when it was lost, what the step had written —
   *  see ExecOutcome.browserPod. */
  browserPod?: BrowserPodOutcome;
  /** Workspace paths the step's changes were applied to on the host — what
   *  applyContainerChanges returned. An isolated sub-agent's reply names
   *  them to the step that delegated (delegate-tools.ts). */
  applied?: string[];
  /** What the step changed that was not taken back: configuration and code
   *  (copy-back.ts). On the step record and in the trail. */
  refused?: RefusedPath[];
  /** FOL-496: what of a snapshot step's outputs the run's store would not
   *  keep (too big, a bad name) — on the step, noted on the run at its end. */
  outputsRefused?: RefusedOutput[];
}

/**
 * The one place the timing line is worded, so the docker and k8s traces
 * read the same and a cold-start regression is greppable across both.
 */
export function timingLine(t: StepTiming): string {
  const s = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
  const first = t.firstOutputMs === null ? "no output" : `first output +${s(t.firstOutputMs)}`;
  const phases = t.phases
    ? STARTUP_PHASES.filter((p) => typeof t.phases![p] === "number").map((p) => `${p} ${s(t.phases![p]!)}`)
    : [];
  return `timing: sandbox ready in ${s(t.sandboxMs)}, ${first}, ${s(t.totalMs)} total` +
    (phases.length ? ` · start-up: ${phases.join(" → ")}` : "");
}

const cli = () => process.env.FOLDRUN_CONTAINER_CLI ?? "docker";

// Paths that must never come back from a container, whatever happened in
// there: everything platform-owned (store.ts#isPlatformPath — also never
// copied in), plus knowledge/, which goes in for reading and is dropped on
// the way out, and .git/.
// hooks/: a step must not rewrite the code that guards it — for this run (the
// code is read into memory before the model starts, hooks.ts) or the next.
const DENY_BACK = ["knowledge/", "hooks/", ".git/"];
// A .git ANYWHERE in the tree, not just at the root. A step that clones a
// repository into a shared area (files/site, say) was shipping the entire
// object store back to the workspace, where the harvest then filed thousands
// of git internals as "files the agents produced". Git metadata is never a
// reviewable artifact; the clone's content comes back, its plumbing does not.
const DENY_BACK_GIT_RE = /(^|\/)\.git(\/|$)/;
// Materialised @file secrets (SSH keys, certs) live under .secret-files/ in
// an agent's dir while a step runs; they are live credentials and must never
// come back to the host, whatever the step wrote there.
const DENY_BACK_SECRET_FILES = /(^|\/)\.secret-files\//;
// And per-agent knowledge, at any depth under agents/<name>/.
const DENY_BACK_RE = /^agents\/[^/]+\/knowledge\//;
// A run's caches are not workspace content either: HOME is the agent's own
// folder, so a tool that ignores XDG_CACHE_HOME (set by the driver) still
// writes ~/.cache or ~/.npm there. Never copied back.
const DENY_BACK_CACHE = /^agents\/[^/]+\/\.(?:cache|npm)(?:\/|$)/;
// A dependency tree is not workspace content. Nothing authored lives in
// node_modules, it is enormous, and a runtime linked into a tool's directory
// so ESM can resolve it would otherwise be copied back file by file.
const DENY_BACK_NODE_MODULES = /(^|\/)node_modules(\/|$)/;

/** Should this container-side path be applied back to the host workspace? */
export function allowedBack(rel: string): boolean {
  const norm = rel.replaceAll("\\", "/");
  // A `..` SEGMENT climbs; `a..b` is a name (an agent `_review..v2` lost every
  // output when any `..` was refused — FOL-552).
  if (norm.split("/").includes("..")) return false;
  if (isPlatformPath(norm)) return false;
  if (DENY_BACK.some((d) => norm === d.replace(/\/$/, "") || norm.startsWith(d))) return false;
  if (DENY_BACK_RE.test(norm)) return false;
  if (DENY_BACK_GIT_RE.test(norm)) return false;
  if (DENY_BACK_SECRET_FILES.test(norm)) return false;
  if (DENY_BACK_NODE_MODULES.test(norm)) return false;
  if (DENY_BACK_CACHE.test(norm)) return false;
  return true;
}

/**
 * Apply what the STEP changed onto the real workspace — additive and
 * overwriting, never deleting: an agent organising its own files gains
 * nothing from deleting on the host that it can't get by writing, and a bug
 * in a deletion sync destroys authored work.
 *
 * `baseline` is the copy that was handed to the container at the start of the
 * step. Without it this function compares the container against the HOST, and
 * that is a different question with a worse answer: a file the step never
 * touched, edited on the host while the step ran, differs — so it was written
 * back from the container's stale copy and the edit vanished. It happened on
 * 2026-09-03: a tool.md fixed mid-run was reverted eight minutes later by a
 * step that had never read it, and the repository kept the fix while the
 * workspace lost it.
 *
 * With the baseline the rule is simply: identical to what we handed in means
 * the step did not touch it, so it is not ours to write back. Concurrent
 * edits survive, and a step that genuinely changed a file still wins.
 */
/**
 * What a workspace copy looked like when it went in: the sha256 of every
 * file the step could hand back. Small enough to ride into the sandbox
 * beside the input, so a driver that inherits the step can tell what the
 * step changed without the staging copy the first driver held in /tmp.
 */
export function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (path.sep !== "\\" && entry.name.includes("\\")) continue;
      const abs = path.join(d, entry.name);
      const rel = path.relative(dir, abs).replaceAll("\\", "/");
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (allowedBack(rel + "/")) walk(abs);
        continue;
      }
      if (!allowedBack(rel)) continue;
      const { fd } = openPlain(abs, { root: dir });
      try {
        out[rel] = knownFdSha(fd) ?? hashFd(fd, chunk);
      } finally { fs.closeSync(fd); }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function hashFd(fd: number, chunk: Buffer, end = fs.fstatSync(fd).size): string {
  const hash = crypto.createHash("sha256");
  let pos = 0;
  while (pos < end) {
    const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos);
    if (!n) break;
    hash.update(chunk.subarray(0, n));
    pos += n;
  }
  return hash.digest("hex");
}

/**
 * Where the host keeps what a sandbox was handed (hashTree), for a driver
 * that inherits the step: under the run's own folder, which is platform-
 * owned — never staged into a sandbox, never copied back, erased with the
 * run (deleteRun). It used to ride into the pod beside the input and be
 * read back from there, where the step could rewrite it (FOL-96).
 */
export function handedInPath(workspaceRoot: string, runId: string, ref: string): string | null {
  const safe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
  if (!safe.test(runId) || !safe.test(ref)) return null;
  return path.join(workspaceRoot, "runs", runId, "sandbox", `${ref}.json`);
}

/** Note what a sandbox was handed, on the host. With `tenant`, where step
 *  state is kept in the database (step-state.ts), a row; otherwise the file. */
export async function writeHandedIn(workspaceRoot: string, runId: string, ref: string, hashes: Record<string, string>, tenant?: string): Promise<void> {
  if (await putStepState(tenant, path.basename(workspaceRoot), runId, "handed-in", ref, hashes)) return;
  const file = handedInPath(workspaceRoot, runId, ref);
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(hashes));
}

const isHashes = (m: unknown): m is Record<string, string> => !!m && typeof m === "object" && !Array.isArray(m);

/** What the host noted a sandbox was handed, or undefined. */
export async function readHandedIn(workspaceRoot: string, runId: string, ref: string, tenant?: string): Promise<Record<string, string> | undefined> {
  const row = await getStepState(tenant, path.basename(workspaceRoot), runId, "handed-in", ref);
  if (isHashes(row)) return row;
  const file = handedInPath(workspaceRoot, runId, ref);
  if (!file) return undefined;
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    return isHashes(m) ? m : undefined;
  } catch {
    return undefined;
  }
}

/** Forget it once the step's copy-out is done. */
export async function dropHandedIn(workspaceRoot: string, runId: string, ref: string, tenant?: string): Promise<void> {
  // Best effort: a row left behind goes with the run (deleteRun), and failing
  // the step it belongs to, after its copy-out succeeded, would be worse.
  for (const kind of ["handed-in", "base"] as const) await dropStepState(tenant, path.basename(workspaceRoot), runId, kind, ref).catch(() => {});
  const file = handedInPath(workspaceRoot, runId, ref);
  if (file) fs.rmSync(file, { force: true });
  const base = baseRevisionPath(workspaceRoot, runId, ref);
  if (base) fs.rmSync(base, { force: true });
}

/**
 * The revisions a step's stage-in started from (FOL-126 fixes), kept on the host
 * beside what it was handed, for the same reason: a driver that inherits the
 * step publishes its copy-back against the SAME base, not against whatever the
 * heads hold by then. Platform-owned, never staged, erased with the run.
 */
export function baseRevisionPath(workspaceRoot: string, runId: string, ref: string): string | null {
  const file = handedInPath(workspaceRoot, runId, ref);
  return file ? file.replace(/\.json$/, ".base.json") : null;
}
export async function writeBaseRevision(workspaceRoot: string, runId: string, ref: string, base: RunBase, tenant?: string): Promise<void> {
  if (await putStepState(tenant, path.basename(workspaceRoot), runId, "base", ref, base)) return;
  const file = baseRevisionPath(workspaceRoot, runId, ref);
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(base));
}
const asBase = (m: Partial<RunBase> | null | undefined): RunBase | undefined => {
  const ok = (v: unknown) => v === null || typeof v === "string";
  return m && typeof m === "object" && ok(m.workspace) && ok(m.state) ? { workspace: m.workspace ?? null, state: m.state ?? null } : undefined;
};
export async function readBaseRevision(workspaceRoot: string, runId: string, ref: string, tenant?: string): Promise<RunBase | undefined> {
  const row = asBase((await getStepState(tenant, path.basename(workspaceRoot), runId, "base", ref)) as Partial<RunBase> | undefined);
  if (row) return row;
  const file = baseRevisionPath(workspaceRoot, runId, ref);
  if (!file) return undefined;
  try {
    return asBase(JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RunBase>);
  } catch {
    return undefined;
  }
}

/**
 * Every file's mtime under `dir`, relative path to milliseconds — so a copy
 * that cannot carry times can have them put back. `kubectl cp` unpacks with
 * `tar -m`, which stamps every file with the moment it landed; on 2026-09-24
 * gbp-desk's reply-sheet check ("pending-replies.json written in the last
 * hour") passed on a file last written on 2026-09-13, and the poster sent
 * nothing. Every freshness check in every flow was answering "yes".
 */
export function mtimeManifest(dir: string): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(abs);
      else out[path.relative(dir, abs).replaceAll("\\", "/")] = fs.statSync(abs).mtimeMs;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

/** The in-pod half of mtimeManifest: a node one-liner, run as root before `go`. */
export const APPLY_MTIMES_JS =
  `const fs=require("fs"),p=require("path");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));` +
  `for(const [r,t] of Object.entries(m)){try{fs.utimesSync(p.join(process.argv[2],r),t/1000,t/1000)}catch{}}`;

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/**
 * Both sides changed a file the step was handed. When each is the handed-in
 * content with lines added on the end — a ledger, history.md, a .jsonl — the
 * answer is the base, then the host's additions, then the step's. Only the
 * base's hash may be known, so the base is found as the longest shared
 * leading run of whole lines whose hash matches. Anything else is null: a
 * real conflict, which the caller must not settle by dropping one side.
 */
export function mergeAppends(was: Buffer | string | null, host: Buffer, next: Buffer): Buffer | null {
  // Both sides created the same new file: no shared base to append to, and
  // joining two JSON documents is corruption, not a merge.
  if (was === null) return null;
  // Not text: read as text it would not come back the same bytes.
  if (host.includes(0) || next.includes(0) || !isUtf8(host) || !isUtf8(next)) return null;
  const h = host.toString("utf8");
  const n = next.toString("utf8");
  let common = 0;
  const max = Math.min(h.length, n.length);
  while (common < max && h.charCodeAt(common) === n.charCodeAt(common)) common++;
  // One pass over the shared prefix. Rebuilding and hashing the prefix at
  // every line boundary, from the longest down, was quadratic: on 6 Oct 2026
  // a conflicted file of a few MB held the worker's event loop for minutes,
  // the liveness probe killed it every 4.5 minutes, and every step on the box
  // lost its model connection.
  let end = -1;
  if (typeof was === "string") {
    const run = crypto.createHash("sha256");
    if (run.copy().digest("hex") === was) end = 0;
    let from = 0;
    for (let nl = h.indexOf("\n"); nl !== -1 && nl < common; nl = h.indexOf("\n", nl + 1)) {
      run.update(h.slice(from, nl + 1), "utf8");
      from = nl + 1;
      if (run.copy().digest("hex") === was) end = from;
    }
  } else {
    // The base's bytes are known, so it can only end at their length.
    const base = was.toString("utf8");
    if (
      base.length <= common &&
      (base.length === 0 || base.endsWith("\n")) &&
      h.startsWith(base) &&
      Buffer.from(base, "utf8").equals(was)
    )
      end = base.length;
  }
  if (end < 0) return null;
  const hostAdded = h.slice(end);
  const stepAdded = n.slice(end);
  const joined = hostAdded && !hostAdded.endsWith("\n") ? hostAdded + "\n" : hostAdded;
  return Buffer.from(h.slice(0, end) + joined + stepAdded, "utf8");
}

/** A changed file this big is compared by hash and copied a piece at a time,
 *  never held whole: three copies of one (the step's, what it was handed, the
 *  project's) came to more than a worker has (24 Dec 2026). */
const PIECEWISE_BYTES = 8 * 1024 * 1024;
/** Above this an append is not merged: both versions are kept instead. */
const MERGE_MAX_BYTES = 32 * 1024 * 1024;

/** The whole of an open file put at `to`, a piece at a time: written beside
 *  the project's files first and renamed, so a full disk midway leaves the
 *  file at `to` as it was. Its mode is kept. With `seen` (what was at `to` when
 *  it was decided; null: nothing) a file saved there since is left alone, and
 *  the answer is false. */
function copyFd(fd: number, hostWs: string, to: string, chunk: Buffer, seen?: fs.Stats | null): boolean {
  const write = (file: string) => {
    const out = fs.openSync(file, "w");
    try {
      for (let at = 0; ; ) {
        const n = fs.readSync(fd, chunk, 0, chunk.length, at);
        if (!n) break;
        for (let done = 0; done < n; ) done += fs.writeSync(out, chunk, done, n - done);
        at += n;
      }
    } finally {
      fs.closeSync(out);
    }
  };
  const tmp = copyTemp(hostWs);
  try {
    write(tmp);
    const there = fs.lstatSync(to, { throwIfNoEntry: false });
    const as = (st?: fs.Stats | null) => (st ? [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(" ") : "");
    if (seen !== undefined && as(there) !== as(seen)) return false;
    if (there) fs.chmodSync(tmp, there.mode & 0o7777);
    try {
      fs.renameSync(tmp, to);
    } catch (err) {
      // storage/ on a disk of its own: the file is whole, only not in place.
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
      fs.copyFileSync(tmp, to);
    }
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export interface ApplyOptions {
  /** Never take back what is under this workspace-relative folder (with its
   *  trailing `/`) — a step's staged inputs (FOL-163): whatever it does in
   *  there stays in the sandbox. Checked before anything is read. */
  drop?: string;
  /** Take back only what is under this workspace-relative folder (with its
   *  trailing `/`) — a snapshot run's outputs (Part B3): the folder it was
   *  given, and anything it copied anywhere else, never reach the workspace. */
  keepOnly?: string;
  /** What the host handed back into this sandbox mid-step — a `sandbox: own`
   *  job's files (delegate-tools.ts), path → sha256 — as the HOST recorded
   *  it (StepRecord.handedBack). The sandbox's own note of the same is only
   *  believed where it agrees with this: a step can write that note. */
  handedBack?: Record<string, string | string[]>;
  /** Told of every path the step changed that was not taken back because it
   *  is configuration or code (copy-back.ts). */
  onRefused?: (refused: RefusedPath) => void;
  /** A person approved the step before it ran: configuration and code it
   *  changed come back, each told to onKept instead of refused. */
  allowConfig?: boolean;
  onScratch?: (message: string) => void;
  onKept?: (kept: RefusedPath) => void;
  /** Where the writes are recorded as a revision (FOL-126 phase 4): the
   *  account and the run/step the copy-back belongs to. The workspace is the
   *  folder's name. Without it the folder is written and nothing is recorded
   *  (a laptop, a scratch dir). */
  revision?: { tenant: string; runId?: string; step?: string | number; base?: RunBase | null };
}

export function applyContainerChanges(
  hostWs: string,
  containerWs: string,
  baseline?: string | Record<string, string>,
  note?: (message: string) => void,
  divert?: WriteDivert,
  opts: ApplyOptions = {},
): string[] {
  const applied: string[] = [];
  let scratch = 0;
  const examples: string[] = [];
  const written: StepWrite[] = [];
  // Only the bytes the revision will carry are kept until the end; the rest are
  // on the folder and the reconcile reads them there. Keeping every file's took
  // the worker down on a step that wrote 1.2 GB, on each claim (24 Dec 2026).
  const keeps = stepBytesBudget();
  const wroteFile = (w: Omit<StepWrite, "after">, after: Buffer | null) => written.push({ ...w, after: after && keeps(w.path, after.length) ? after : null });
  // Files a sandbox: own job's reply copied into this sandbox mid-step
  // (delegate-tools.ts copyBackFiles), path → sha256 of what was written: for
  // those, that is what the step started from. The job's change is already on
  // the workspace; read against the older baseline it came back as the
  // step's own and was merged in a second time (Codex review, 23 Oct 2026).
  // The sandbox notes which it actually wrote (a conflict goes beside the
  // file instead), but the step can write that note too, so an entry counts
  // only where the host handed exactly those bytes back (FOL-96).
  const handedBack = opts.handedBack ?? {};
  const imported: Record<string, string> = Object.create(null);
  try {
    // Read here, on the host: a link the step planted is never followed,
    // the same rule as every file below.
    const dir = path.join(containerWs, ".foldrun");
    const file = path.join(dir, "copied-back.json");
    if (fs.lstatSync(dir).isDirectory()) {
      const m = JSON.parse(readPlainText(file, { root: containerWs, maxBytes: 16 * 1024 * 1024 }));
      if (m && typeof m === "object" && !Array.isArray(m)) {
        for (const [rel, h] of Object.entries(m as Record<string, unknown>)) {
          // Every version the host handed back for the path counts: two jobs
          // can return the same file, and the sandbox may hold the first
          // (the second went beside a parent edit as a conflict copy).
          const ok = handedBack[rel];
          if (typeof h === "string" && (Array.isArray(ok) ? ok.includes(h) : ok === h)) imported[rel] = h;
        }
      }
    }
  } catch {
    /* none copied back */
  }
  const hashChunk = Buffer.allocUnsafe(64 * 1024);
  let copyChunk: Buffer | undefined;
  // A large changed file, by hash and in pieces. The same decisions in the same
  // order as the walk below makes on bytes. False: small enough to be merged or
  // summed up after all, so the walk reads it.
  const applyLarge = (fd: number, st: fs.Stats, rel: string, posix: string, kind: string, existed: boolean, largest: number, tries = 0): boolean => {
    const shaOf = (f: number) => knownFdSha(f) ?? hashFd(f, hashChunk);
    const nextSha = shaOf(fd);
    let was: string | null | undefined;
    if (typeof baseline === "string") {
      if (!existed) was = null;
      else {
        const handedFd = fs.openSync(path.join(baseline, rel), "r");
        try { was = shaOf(handedFd); } finally { fs.closeSync(handedFd); }
      }
    } else if (baseline) was = existed ? baseline[posix] : null;
    if (typeof imported[posix] === "string") was = imported[posix];
    if (was === nextSha) return true;
    const target = path.join(hostWs, rel);
    let hostStat: fs.Stats | undefined;
    let hostSha: string | null = null;
    for (let attempt = 0; ; attempt++) {
      hostStat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!hostStat) break;
      if (!hostStat.isFile()) return true;
      try {
        const host = openPlain(target, { root: hostWs, dev: hostStat.dev, ino: hostStat.ino, noParentLinks: true });
        try { hostSha = shaOf(host.fd); } finally { fs.closeSync(host.fd); }
        break;
      } catch (err) {
        // Another process put a new file there since the look: look again.
        // Still not readable: the copy-back fails, and says so. It is the
        // project's file that is odd, never a reason to skip the step's.
        const gone = (err as NodeJS.ErrnoException).code === "ENOENT";
        if (attempt < 4 && (gone || err instanceof UnsafeFileError)) continue;
        throw err instanceof UnsafeFileError ? new Error(`the project's ${posix} could not be read: ${err.message}`, { cause: err }) : err;
      }
    }
    const wrote = () => {
      if (was !== undefined && posix.startsWith("storage/")) dropCopy(hostWs, posix.slice("storage/".length));
    };
    if (hostSha === nextSha) {
      if (!divert) wrote();
      return true;
    }
    const hostMoved = was !== undefined && hostSha !== null && hostSha !== was;
    const diverted = !!divert && isDivertedPath(rel);
    if ((hostMoved || diverted) && largest <= MERGE_MAX_BYTES) return false;
    const refused = kind === "data" ? null : (kind as RefusedPath["kind"]);
    const kept = () => { if (refused) opts.onKept?.({ path: posix, kind: refused }); };
    if (refused && !opts.allowConfig) {
      opts.onRefused?.({ path: posix, kind: refused });
      return true;
    }
    copyChunk ??= Buffer.allocUnsafe(1024 * 1024);
    const put = (to: string, seen?: fs.Stats | null) => {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      return copyFd(fd, hostWs, to, copyChunk!, seen);
    };
    // A test run's own, conflict or not: nothing of it reaches the project.
    if (diverted) {
      kept();
      put(path.join(divert!.to, rel));
      divert!.note(posix, `would have ${hostSha === null ? "created" : "written"} ${posix} (${st.size} bytes)`);
      return true;
    }
    if (hostMoved) {
      const ext = path.extname(rel);
      const conflictRel = `${rel.slice(0, rel.length - ext.length)}.conflict-${Date.now().toString(36)}${ext}`;
      kept();
      put(path.join(hostWs, conflictRel));
      applied.push(conflictRel);
      wroteFile({ path: conflictRel.replaceAll("\\", "/"), base: null }, null);
      note?.(
        `write-back conflict on ${posix}: it changed on the project while this agent ran — ` +
          `kept the project's version; this agent's version is ${conflictRel.replaceAll("\\", "/")}`,
      );
      return true;
    }
    if (!put(target, hostStat ?? null)) {
      // Saved by someone else while the copy was made: decided again.
      if (tries >= 4) throw new Error(`the project's ${posix} kept changing while this agent's version was put there`);
      const now = fs.lstatSync(target, { throwIfNoEntry: false })?.size ?? 0;
      return applyLarge(fd, st, rel, posix, kind, existed, Math.max(st.size, largest, now), tries + 1);
    }
    kept();
    wrote();
    applied.push(rel);
    wroteFile({ path: posix, base: hostSha, handed: was }, null);
    return true;
  };
  const walk = (dir: string, baselineDir?: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(containerWs, abs);
      // Never a symlink. docker cp preserves them, and a link the step
      // planted is resolved HERE, on the host, by the read below: `ln -s
      // /proc/self/environ leak.txt` in the sandbox came back as a regular
      // file holding the platform's environment — the install key included.
      // A link to a directory threw EISDIR and aborted the whole copy-out.
      // (kubectl cp already skips symlinks; this makes the two tiers agree.)
      if (entry.isSymbolicLink()) continue;
      if (path.sep !== "\\" && entry.name.includes("\\")) continue;
      const posix = rel.split(path.sep).join("/");
      if (entry.isDirectory()) {
        const d = posix + "/";
        if (opts.drop && d.startsWith(opts.drop)) continue;
        if (opts.keepOnly && !(d.startsWith(opts.keepOnly) || opts.keepOnly.startsWith(d))) continue;
        if (!allowedBack(rel + "/")) continue;
        const hostDir = fs.lstatSync(path.join(hostWs, rel), { throwIfNoEntry: false });
        if (hostDir && !hostDir.isDirectory()) continue;
        const originalDir = baselineDir && path.join(baselineDir, entry.name);
        walk(abs, originalDir && fs.lstatSync(originalDir, { throwIfNoEntry: false })?.isDirectory() ? originalDir : undefined);
        continue;
      }
      if (opts.drop && (posix.startsWith(opts.drop) || `${posix}/` === opts.drop)) continue;
      if (opts.keepOnly && !posix.startsWith(opts.keepOnly)) continue;
      if (!allowedBack(rel)) continue;
      const original = baselineDir && path.join(baselineDir, entry.name);
      const existed = original ? fs.lstatSync(original, { throwIfNoEntry: false })?.isFile() === true
        : typeof baseline === "object" && Object.hasOwn(baseline, posix);
      const kind = copyBackKind(posix, existed);
      if (kind === "scratch") {
        scratch++;
        if (examples.length < 4) examples.push(posix);
        continue;
      }
      // Read from a descriptor opened without following a link, inside the
      // sandbox's folder: the walk's readdir said "regular file" a moment ago,
      // and the step may have swapped it for a link to the host's
      // /proc/self/environ, or a FIFO that would block this read forever
      // (SYMRACE). Such a path is skipped and said, like any other refusal.
      let next: Buffer;
      try {
        const { fd, st } = openPlain(abs, { root: containerWs });
        try {
          if (typeof baseline === "object" && existed && st.size > hashChunk.length &&
              (knownFdSha(fd) ?? hashFd(fd, hashChunk)) === (imported[posix] ?? baseline[posix])) continue;
          // The same for a folder handed in: both hashed ahead (warmTree).
          if (typeof baseline === "string" && existed && st.size >= LARGE_FILE_BYTES) {
            const came = knownFdSha(fd);
            if (came && came === (imported[posix] ?? knownFileSha(path.join(baseline, rel)))) continue;
          }
          // By the largest of the three: a step that empties a 1 GB log would
          // otherwise have the old one read whole.
          const sizeAt = (f: string) => fs.lstatSync(f, { throwIfNoEntry: false })?.size ?? 0;
          const largest = Math.max(st.size, sizeAt(path.join(hostWs, rel)), typeof baseline === "string" && existed ? sizeAt(path.join(baseline, rel)) : 0);
          if (largest >= PIECEWISE_BYTES && applyLarge(fd, st, rel, posix, kind, existed, largest)) continue;
          next = fs.readFileSync(fd);
        } finally { fs.closeSync(fd); }
      } catch (err) {
        if (!(err instanceof UnsafeFileError)) throw err;
        note?.(`${posix} was not copied back: ${err.message}`);
        continue;
      }
      // What the step was handed: its bytes (a staging dir) or its hash.
      // null when the file did not exist then; undefined when no baseline.
      let was: Buffer | string | null | undefined;
      if (typeof baseline === "string") {
        const p = path.join(baseline, rel);
        was = existed ? fs.readFileSync(p) : null;
      } else if (baseline) {
        was = existed ? baseline[posix] : null;
      }
      const importedSha = imported[rel.replaceAll("\\", "/")];
      if (typeof importedSha === "string") was = importedSha;
      const same = (b: Buffer) =>
        was === null || was === undefined ? false : typeof was === "string" ? sha(b) === was : b.equals(was);
      // Untouched by this step: whatever the host says now is more current
      // than what we handed in, including a change made while it ran.
      if (same(next)) continue;
      const target = path.join(hostWs, rel);
      const hostStat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (hostStat && !hostStat.isFile()) continue;
      const hostNow = hostStat ? readPlain(target, { root: hostWs, dev: hostStat.dev, ino: hostStat.ino, noParentLinks: true }) : null;
      // The step wrote this storage/ file itself, so it is work to save even
      // when the bytes are those of a copy here (storage-copies.ts).
      const wrote = () => {
        if (was !== undefined && posix.startsWith("storage/")) dropCopy(hostWs, posix.slice("storage/".length));
      };
      if (hostNow && hostNow.equals(next)) {
        if (!divert) wrote();
        continue;
      }
      // Configuration and code are a person's (copy-back.ts): refused here,
      // after "did the step change it" and before any merge, conflict copy
      // or test divert — so none of those can carry it to the workspace,
      // and the next step is staged from the workspace's own copy.
      const refused = kind === "data" ? null : kind;
      if (refused && opts.allowConfig) {
        opts.onKept?.({ path: rel.replaceAll("\\", "/"), kind: refused });
      } else if (refused) {
        opts.onRefused?.({ path: rel.replaceAll("\\", "/"), kind: refused });
        continue;
      }
      // The host moved too since the step was handed its copy — another run
      // or a person wrote it. Writing the step's copy over it erased the
      // other run's ledger rows on 2026-09-14. Merge appends; keep both
      // sides of anything else.
      const hostMoved = was !== undefined && hostNow !== null && !same(hostNow);
      // What the step was handed, as a sha (null: no such file; undefined: not
      // known). It is the base the head is held to — unless the folder was
      // merged, which already folded the other writer's change in.
      const handed: string | null | undefined = was === undefined ? undefined : was === null ? null : typeof was === "string" ? was : sha(was);
      let foldedIn = false;
      if (hostMoved) {
        const merged = mergeAppends(was ?? null, hostNow, next);
        if (merged) {
          next = merged;
          foldedIn = true;
        } else if (!(divert && isDivertedPath(rel))) {
          const ext = path.extname(rel);
          const stem = rel.slice(0, rel.length - ext.length);
          const conflictRel = `${stem}.conflict-${Date.now().toString(36)}${ext}`;
          const conflictAbs = path.join(hostWs, conflictRel);
          fs.mkdirSync(path.dirname(conflictAbs), { recursive: true });
          fs.writeFileSync(conflictAbs, next);
          applied.push(conflictRel);
          wroteFile({ path: conflictRel.replaceAll("\\", "/"), base: null }, next);
          note?.(
            `write-back conflict on ${rel.replaceAll("\\", "/")}: it changed on the project while this agent ran, ` +
              `and not only by appending — kept the project's version; this agent's version is ${conflictRel.replaceAll("\\", "/")}`,
          );
          continue;
        }
      }
      // A test run's state/ and storage/ writes land under the run, not on
      // the workspace: the step ran against the real files and its output
      // is kept where a person can read it, but the next real run starts
      // from state a test never touched. Decided after the merge so the
      // diverted copy is what WOULD have been written, conflicts included.
      if (divert && isDivertedPath(rel)) {
        const aside = path.join(divert.to, rel);
        fs.mkdirSync(path.dirname(aside), { recursive: true });
        fs.writeFileSync(aside, next);
        divert.note(rel.replaceAll("\\", "/"), divertedSummary(rel.replaceAll("\\", "/"), hostNow, next));
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, next);
      wrote();
      applied.push(rel);
      // The pinned base is what the folder held before this write (null: a new
      // file) — for an untouched path that is what the step was handed.
      wroteFile({ path: rel.replaceAll("\\", "/"), base: hostNow ? sha(hostNow) : null, handed: foldedIn ? undefined : handed }, next);
    }
  };
  const record = (written: StepWrite[]) => {
    // The step's outputs as one revision (all its paths, or none). Never allowed
    // to fail the copy-back: the folder is written already.
    if (opts.revision && written.length) {
      try {
        recordStepOutputs(opts.revision.tenant, path.basename(hostWs), written, { runId: opts.revision.runId, step: opts.revision.step, base: opts.revision.base });
      } catch (err) {
        note?.(`the agent's files were written to the project but not recorded as a revision yet: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  try {
    walk(containerWs, typeof baseline === "string" ? baseline : undefined);
  } catch (err) {
    // What was written before the failure is on the folder, and the next try
    // finds it in place and records only the rest: the reconcile takes these.
    record(written.map((w) => ({ ...w, after: null })));
    throw err;
  }
  record(written);
  if (scratch) opts.onScratch?.(`files: ${scratch} scratch file${scratch === 1 ? " was" : "s were"} left behind and not kept (${examples.join(", ")}) — put what the next run needs in project/state/`);
  return applied;
}

// ---------- the dependency cache ----------

/**
 * Where the driver builds venvs and npm prefixes, as an absolute path *inside*
 * the runner. Fixed, and it has to be: a venv bakes its own absolute path into
 * every shebang and into pyvenv.cfg, so a cache reused across containers is
 * only valid if it is mounted at the identical path every time. It is the same
 * path prepareRuntime picks on its own — FOLDRUN_DATA is /home/agent/.foldrun
 * in the driver, and the in-container tenant is "runner" — so mounting here
 * turns the existing cache into a persistent one with no change to the code
 * that fills it.
 */
export const RUNTIME_CACHE = "/home/agent/.foldrun/runner/.runtimes";

/** Starts the install helper as root, in the background, before the drop to
 *  the agent user: the root half of the `install` tool (install-helper.ts).
 *  The agent reaches it only through the socket; it installs only validated
 *  Debian package names, and dies with the container.
 *  @deprecated the start-ups use rootStartSh, which starts the helper in a
 *  clean environment with the snapshot key's path (FOL-129). */
export const INSTALL_HELPER_SH = `FOLDRUN_INSTALL_SOCKET=${INSTALL_SOCKET}; export FOLDRUN_INSTALL_SOCKET
node /opt/runner/node_modules/@foldrun/core/dist/src/install-helper.js "$FOLDRUN_INSTALL_SOCKET" ${RUNTIME_CACHE} >/dev/null 2>&1 &`;

/**
 * The account's key for sealing its `runtime: system:` snapshots (FOL-129):
 * derived from the install key, so it needs no store and no rotation of its
 * own, and per account, so one account's key seals nothing for another. The
 * worker stages it as the step's SNAPSHOT_KEY_FILE; null (no tenant, or a
 * process without the install key) means the step gets no snapshots.
 */
export function aptSnapshotKey(tenant: string | undefined | null): string | null {
  if (!tenant) return null;
  try {
    return crypto.createHmac("sha256", installKeyMaterial()).update(`foldrun apt snapshot v1\0${tenant}`).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Root's part of a run container's start-up, before the chown and the drop
 * to the agent user (k8s SHIM, docker ENTRY): the snapshot key moved where
 * only root can read it, then — in a subshell whose environment is the root
 * shell's own plus the proxy's variables (ROOT_ENV_FILE), reset to those
 * alone (ROOT_ENV_RESET_SH) — the declared system packages and the install
 * helper. The key never enters an environment: root's commands and the
 * helper get only its path, and the copy in the job folder (which is chowned
 * to the agent next) is gone before the subshell ends, or the start-up stops.
 *
 * The step's own environment (STEP_ENV_FILE) is never read here (FOL-130):
 * its names are the account's to choose, and an LD_PRELOAD or PATH there
 * pointing into the agent-writable cache would run the agent's code as root.
 * ROOT_ENV_FILE is the worker's cut of it to ROOT_ENV_NAMES, sourced before
 * the reset so even a name that should not be there is unset again; the
 * socket and the locale are set after it, so nothing read can move them.
 */
export function rootStartSh(cacheDir: string = RUNTIME_CACHE): string {
  return `FOLDRUN_INSTALL_SOCKET=${INSTALL_SOCKET}; export FOLDRUN_INSTALL_SOCKET
(
if [ -f ${ROOT_ENV_FILE} ] && [ ! -L ${ROOT_ENV_FILE} ]; then . ${ROOT_ENV_FILE}; fi
${ROOT_ENV_RESET_SH}
FOLDRUN_INSTALL_SOCKET=${INSTALL_SOCKET} LANG=C.UTF-8 LC_ALL=C.UTF-8; export FOLDRUN_INSTALL_SOCKET LANG LC_ALL
unset FOLDRUN_SNAP_KEY_FILE; FOLDRUN_SNAP_KEY_FILE=""
if [ -e ${SNAPSHOT_KEY_FILE} ] || [ -L ${SNAPSHOT_KEY_FILE} ]; then
  _fk=$(mktemp -d /tmp/.foldrun-key.XXXXXX 2>/dev/null) && [ ! -L ${SNAPSHOT_KEY_FILE} ] && cat ${SNAPSHOT_KEY_FILE} > "$_fk/key" 2>/dev/null && FOLDRUN_SNAP_KEY_FILE=$_fk/key
  rm -f ${SNAPSHOT_KEY_FILE}
fi
${SYSTEM_FROM_INPUT_SH}
${systemInstallSh(cacheDir)}
FOLDRUN_SNAP_KEY_FILE="$FOLDRUN_SNAP_KEY_FILE" node /opt/runner/node_modules/@foldrun/core/dist/src/install-helper.js "$FOLDRUN_INSTALL_SOCKET" ${cacheDir} >/dev/null 2>&1 &
)
if [ -e ${SNAPSHOT_KEY_FILE} ] || [ -L ${SNAPSHOT_KEY_FILE} ]; then echo "the snapshot key could not be removed from the job folder — not starting the agent" >&2; exit 1; fi`;
}

/**
 * The drop to the agent user, and the only place the step's environment is
 * read (FOL-130): runuser starts with the root shell's own environment — the
 * image's and the pod spec's, which ROOT_SHELL_GUARD_SH has already cleaned —
 * and the agent's shell then sources STEP_ENV_FILE, sets up the egress
 * proxy's CA (which root never needs: apt goes through the proxy unopened),
 * and execs `command`, so its exit status is the step's.
 *
 * What the agent ends with is what it had when root sourced the file before
 * the drop: the step's names over the root shell's, the CA's variables over
 * those, runuser's HOME/USER/LOGNAME over all (kept in positional
 * parameters, which no sourced name can reach), and the install socket at
 * its fixed path. No `set -e`: an egress CA that cannot be written leaves
 * the step without it, as before, rather than stopping it.
 */
export function agentStartSh(command = "node /opt/runner/driver.mjs"): string {
  const inner = `set -- "$HOME" "$USER" "$LOGNAME"
set -a; if [ -f ${STEP_ENV_FILE} ]; then . ${STEP_ENV_FILE}; fi; set +a
HOME=$1 USER=$2 LOGNAME=$3; export HOME USER LOGNAME; shift 3
FOLDRUN_INSTALL_SOCKET=${INSTALL_SOCKET}; export FOLDRUN_INSTALL_SOCKET
${egressCaSh("/opt/runner/job")}
exec ${command}`;
  return `runuser -u agent -- /bin/sh -c '${inner.replaceAll("'", `'\\''`)}'`;
}

/**
 * Where the platform's shared runtime layer is mounted, read-only, in a run
 * pod — and read-write, one entry at a time, in the pod that builds an entry
 * for it (foldrun-platform runtime-warm.ts). A fixed path for the same reason
 * as RUNTIME_CACHE: a venv hard-codes its own location. Laid out as
 * <FOLDRUN_DATA>/shared/.runtimes so the builder's prepareRuntime("shared", …)
 * lands exactly here with FOLDRUN_DATA=/opt/foldrun-runtimes.
 */
export const SHARED_RUNTIMES = "/opt/foldrun-runtimes/shared/.runtimes";

/** Docker's own volume-name charset: a leading alphanumeric, then
 *  alphanumerics plus `_ . -`. The mount source is handed straight to the
 *  daemon, so it is validated against this rather than assumed. */
const DOCKER_VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/**
 * The per-tenant runtime cache mount — a Docker NAMED volume and the fixed
 * path it mounts at — or null when there is none.
 *
 * A named volume, not a host path. The run's `docker create` is issued to the
 * host daemon over the mounted socket, and that daemon cannot resolve a path
 * under the platform's own FOLDRUN_DATA — which under compose is itself a named
 * volume, or a directory Docker Desktop has not shared — so `-v <hostpath>:…`
 * failed with "mounts denied". A named volume is resolved by the daemon, needs
 * no host sharing, and on first use is seeded from the image's mount point,
 * which the runner image creates owned by the agent user (the DOCKERFILE below,
 * `${RUNTIME_CACHE}`) — so the fresh cache is writable without a host-side chown.
 *
 * Per-tenant, not shared. A shared cache would store one copy of pandas instead
 * of one per account, but it would also be mutable state that one tenant's step
 * writes and another tenant's step then *executes* — a poisoned venv arriving
 * as a trusted local file, which is precisely the path gVisor, the capability
 * drop and the egress policy all exist to close. Disk is the cheaper thing to
 * spend. One volume per tenant keeps that boundary; each carries a
 * `foldrun.io/tenant` label so it can be found and pruned.
 *
 * The venvs inside carry the runner's own absolute paths, distinct from the
 * host's `<tenant>/.runtimes` cache — two roots, so a hit is always a real hit.
 */
export function runtimeCacheMount(
  tenant: string | undefined,
): { source: string; target: string } | null {
  if (process.env.FOLDRUN_RUNTIME_CACHE === "off") return null;
  const safe = tenant ? safeTenantSegment(tenant) : null;
  if (!safe) return null;
  const source = `foldrun-rt-${safe}`;
  // safeTenantSegment already yields Docker's charset and `foldrun-rt-` is a
  // safe leading token — but the source is what the daemon binds, so prove it.
  if (!DOCKER_VOLUME_NAME.test(source)) return null;
  return { source, target: RUNTIME_CACHE };
}

// ---------- the runner image ----------

/** The runner container's entrypoint, as JS text: written into the image as driver.mjs, so it must be plain JS — a TypeScript cast here broke every step on v2026.10.21.5 (tests/run-container.test.ts checks it). */
export const DRIVER = `// The runner container's entrypoint. Reads one step, executes it with the
// same core the server uses, speaks JSONL on stdout, exits.
import fs from "node:fs";
const input = JSON.parse(fs.readFileSync("/opt/runner/job/input.json", "utf8"));
// Start-up marks (run-container.ts#STARTUP_PHASES): which phase just ended,
// on the sandbox's clock. A worker that does not know a mark skips the line.
const mark = (name) => process.stdout.write(JSON.stringify({ e: "mark", name, at: Date.now() }) + "\\n");
mark("driver");
// The step's outcome, said twice: kept in the job folder first (written
// whole, then renamed into place), then as the log's last line — and the
// process ends only once that line has been handed on. Ending at once after
// the write cut a long done line on 26 Nov 2026 (FOL-374): a finished job
// was marked failed. The platform reads the file when the line is cut.
const DONE_FILE = "/opt/runner/job/done.json";
// Every event and the done line carry n, 1, 2, 3… in the order written (marks do not): the platform applies each
// once by it, so a log the cluster rotated (a new file starting at line 1) cannot make it skip or repeat one (FOL-717).
let seq = 0;
const finishWith = (outcome) => {
  // e stays first: a cut done line is known by its {"e":"done" start.
  const line = JSON.stringify({ ...outcome, n: ++seq });
  // A stdout that never drains must not hold the step forever.
  const stuck = setTimeout(() => process.exit(0), 30000);
  // A fresh name, made exclusively: the step's own commands can write this
  // folder, and a link or a FIFO left at a fixed name would redirect the
  // write or block it (Codex). Made or not, the log line still goes out.
  const tmp = DONE_FILE + "." + process.pid + "." + Date.now() + ".tmp";
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeFileSync(fd, line); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, DONE_FILE);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never made */ }
  }
  process.stdout.write(line + "\\n", () => { clearTimeout(stuck); process.exit(0); });
};
let modelSpoke = false;
const emit = (type, text, extra) => {
  // The model's first text or tool call is where start-up ends and the
  // step's own work begins — runtime and tool lines before it are set-up.
  if (!modelSpoke && (type === "text" || type === "tool")) { modelSpoke = true; mark("model"); }
  process.stdout.write(JSON.stringify({ e: "event", type, text, ...extra, n: ++seq }) + "\\n");
};
// What this sandbox actually touched, read at the last moment from the
// kernel's own books: cgroup v2 for CPU busy-time and peak memory,
// /proc/net/dev for bytes on the wire. Every read is best-effort — gVisor
// exposes some of these files and not others depending on version, and a
// metric we cannot read is null, never guessed. Reservation is what is
// billed; these exist so the reservation can be right-sized.
// gVisor keeps no high-water mark of memory (its cgroup has the usage now and
// no more), so read at the end it was what the finished step still held: a
// video render on 8 cores showed 0.23 GiB (2 Jan 2027). Sampled while the
// step runs instead, and the largest kept.
let sampledPeak = 0;
const sampleMemory = () => {
  try { sampledPeak = Math.max(sampledPeak, Number(fs.readFileSync("/sys/fs/cgroup/memory/memory.usage_in_bytes", "utf8").trim()) || 0); } catch { /* cgroup v2: memory.peak says it */ }
};
sampleMemory();
setInterval(sampleMemory, 1000).unref();
function readActuals() {
  // fs from the module's own import — the driver is ESM, and a require()
  // here threw on every call, silently nulling every metric it guarded.
  const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
  // Two cgroup dialects: v2 (cpu.stat, microseconds; memory.peak) on a
  // plain runtime, v1-style controllers under gVisor (cpuacct.usage,
  // NANOseconds; memory.usage_in_bytes, sampled above) — probed on the
  // real cluster, not assumed. Whichever answers wins; both silent means null.
  const cpuStat = read("/sys/fs/cgroup/cpu.stat");
  const usage = cpuStat?.match(/^usage_usec (\\d+)/m);
  const cpuacctNs = usage ? NaN : Number(read("/sys/fs/cgroup/cpuacct/cpuacct.usage")?.trim());
  // Time the CPU cap held the sandbox back: v2's throttled_usec in the same
  // cpu.stat, v1's throttled_time (nanoseconds) under gVisor. Large against
  // busy time means the step wanted more cores than its class gives.
  const throttledUs = cpuStat?.match(/^throttled_usec (\\d+)/m);
  const throttledNs = throttledUs ? null : read("/sys/fs/cgroup/cpu/cpu.stat")?.match(/^throttled_time (\\d+)/m);
  sampleMemory();
  const peak =
    read("/sys/fs/cgroup/memory.peak") ??
    read("/sys/fs/cgroup/memory/memory.max_usage_in_bytes");
  let rx = 0, tx = 0, sawNet = false;
  const net = read("/proc/net/dev");
  if (net) {
    for (const line of net.split("\\n").slice(2)) {
      const m = line.trim().match(/^(\\S+):\\s+(\\d+)(?:\\s+\\d+){7}\\s+(\\d+)/);
      if (m && m[1] !== "lo") { rx += Number(m[2]); tx += Number(m[3]); sawNet = true; }
    }
  }
  return {
    busyCpuSecs: usage
      ? Number(usage[1]) / 1e6
      : Number.isFinite(cpuacctNs) && cpuacctNs > 0
        ? cpuacctNs / 1e9
        : null,
    peakMemBytes: (peak ? Number(peak.trim()) : sampledPeak) || null,
    throttledSecs: throttledUs ? Number(throttledUs[1]) / 1e6 : throttledNs ? Number(throttledNs[1]) / 1e9 : null,
    rxBytes: sawNet ? rx : null,
    txBytes: sawNet ? tx : null,
  };
}

// Paid tool spend, kept outside the try: a failed step reports it too.
const sideSpend = { usd: 0 };
try {
  // Runtime state (venvs, npm prefixes) lands in the agent user's real home
  // — writable, inside the container, gone with it.
  process.env.FOLDRUN_DATA = "/home/agent/.foldrun";
  const controlFile = "/opt/runner/job/live-control.json";
  const control = fs.existsSync(controlFile) ? JSON.parse(fs.readFileSync(controlFile, "utf8")) : null;
  if (control) fs.unlinkSync(controlFile);
  const { executeStep } = await import("@foldrun/core/step-exec");
  const { buildApiTools } = await import("@foldrun/core/api-tools");
  const { buildA2ATools } = await import("@foldrun/core/a2a-tools");
  const { buildScriptTools, liveControlToken, paidBrowserGate, serveBrowserGate } = await import("@foldrun/core/script-tools");
  const { buildConsultTools } = await import("@foldrun/core/agent-tools");
  const { buildSearchTools, buildHistoryTools, buildDeskTools } = await import("@foldrun/core/context-tools");
  const { httpChannel, buildAskTool, buildPeerTools, inboxReader, PersonWaits, sharedPaidWait } = await import("@foldrun/core/operator");
  const { buildApprover } = await import("@foldrun/core/hook-ask");
  const { buildDelegateTools } = await import("@foldrun/core/delegate-tools");
  const { buildGenerateTools } = await import("@foldrun/core/generate-tool");
  const { buildTextTools } = await import("@foldrun/core/text-tool");
  const { buildSecondTools, SECOND_SERVER } = await import("@foldrun/core/second-tool");
  const { buildSymbolsTools } = await import("@foldrun/core/symbols-tool");
  const { startTranslator } = await import("@foldrun/core/translator");
  const { prepareRuntime } = await import("@foldrun/core/runtime");
  const { materializeFileSecrets } = await import("@foldrun/core/secret-files");
  const { paidWebActions } = await import("@foldrun/core/browser-pod");
  mark("imports");

  const agentDir = "/workspace/" + input.agentRel;
  const temp = fs.mkdtempSync("/tmp/foldrun-step-");
  const env = materializeFileSecrets(agentDir, { ...process.env, HOME: "/home/agent", TMPDIR: temp }).env;
  env.CLAUDE_CONFIG_DIR = "/home/agent/.claude";
  env.XDG_CACHE_HOME = "/home/agent/.cache";

  // The declared runtime, built in here — pip and npm have the network, which
  // the host side may not. It lands in .foldrun/runner/.runtimes, which the
  // executors mount from a per-tenant directory (run-container.ts#RUNTIME_CACHE):
  // the first step for a given fingerprint installs, every later one finds
  // .ready and skips. With no mount it still works, just fresh every time —
  // which is what this used to be unconditionally. The log says which happened.
  const runtime = input.runtime
    ? prepareRuntime("runner", input.runtime)
    : { interpreters: {}, env: {}, log: [], error: null };
  for (const line of runtime.log) emit("info", "runtime: " + line);
  if (runtime.error) emit("error", "runtime: " + runtime.error);
  // The step's own environment gets it too, not only the script tools: an
  // agent that runs "python3 x.py" or a shebang script through Bash should
  // meet the packages its runtime declared, not the image's bare python.
  Object.assign(env, runtime.env);

  // install: what the agent finds it needs mid-step. apt goes through the
  // root start-up's helper (install-helper.ts); pip and npm land in a
  // directory of this container's own, on the paths from the first turn.
  const { buildInstallTool, INSTALL_TOOL } = await import("@foldrun/core/install-tool");
  const { stepInstallEnv, INSTALL_SOCKET } = await import("@foldrun/core/runtime");
  const installDir = "/home/agent/.foldrun/step";
  const installing = (input.allowed ?? []).includes(INSTALL_TOOL);
  if (installing) Object.assign(env, stepInstallEnv(installDir, env));
  const install = installing
    ? buildInstallTool({
        dir: installDir,
        socket: env.FOLDRUN_INSTALL_SOCKET || INSTALL_SOCKET,
        cacheRoot: "${RUNTIME_CACHE}",
        python: env.VIRTUAL_ENV ? env.VIRTUAL_ENV + "/bin/python" : "python3",
        env,
        emit,
      })
    : { server: null };

  // API and script tools, rebuilt in here from their specs. Secrets were
  // substituted into API headers before the input crossed the boundary, so
  // buildApiTools gets an already-resolved environment. verify: gets the
  // container's own environment, whole: it is the boundary, assembled on
  // the host from an allowlist, and the declared secrets are in it.
  // A long result is kept in a file only when the agent can read it back.
  // (tool-output.ts canReadBack, inlined: the driver imports core by subpath.)
  const keepIn = { dir: agentDir, readable: () => (input.allowed ?? []).some((t) => t === "Read" || t === "Grep") };
  // A declared secret named like a model variable crosses as
  // FOLDRUN_DECLARED_<NAME> (runner.ts, FOL-19): the model keeps its own
  // settings, and the agent's API and script tools and verify: get the value
  // back under the name it declared. Built here, after the runtime and any
  // mid-step install have added their paths to env.
  // Never over what the runner stamps on the step (its run, its attempt,
  // FOL-449): a check compares evidence with those, so they are the
  // platform's alone.
  const toolEnv = { ...env };
  for (const [k, v] of Object.entries(env)) if (k.startsWith("FOLDRUN_DECLARED_") && !/^FOLDRUN_DECLARED_FOLDRUN_(RUN|STEP)_/.test(k)) toolEnv[k.slice("FOLDRUN_DECLARED_".length)] = v;
  const api = buildApiTools("", input.apis, undefined, { env: toolEnv, missing: [] }, keepIn);
  // remotes: — the four a2a tools, rebuilt from values. Each token crossed in
  // its spec (a placeholder the proxy fills for the card's origin alone), so
  // nothing here asks a vault; handles go under the project's state/.
  const a2a = input.a2a && Array.isArray(input.a2a.remotes) && input.a2a.remotes.length
    ? buildA2ATools("", input.a2a.remotes, undefined, { env: {}, missing: [] }, {
        stateDir: "/workspace/state/a2a/" + input.agentRel.split("/").pop(),
        runId: input.a2a.runId,
        step: input.a2a.step,
        egress: env.FOLDRUN_EGRESS || null,
        test: env.FOLDRUN_TEST_MODE === "1",
        keepIn,
        emit,
      })
    : { server: null, drainLog: () => [] };
  const personWaits = new PersonWaits();
  const allowance = sharedPaidWait(input);
  const browserWaitSec = Math.min(control?.waitSec ?? 0, input.browserWaitSec ?? 0);
  const gate = control && paidBrowserGate(personWaits, allowance, browserWaitSec, held => {
    emit("info", held ? "A person is driving" : "Browser control ended", { operator: { kind: "browser_wait", held } });
  });
  // Only the live owner connects. No bootstrap or token in the tool environment or arguments.
  const liveToken = gate ? liveControlToken() : undefined;
  const bridge = gate && await serveBrowserGate(gate, control, undefined, liveToken).catch(() => null);
  const script = buildScriptTools(
    agentDir,
    input.scripts,
    toolEnv,
    "/library/tools",
    runtime.interpreters,
    null,
    keepIn.readable,
    (browser) => emit(browser.kind === "browser.crash" || browser.kind === "browse.timeout" ? "error" : "info",
      browser.kind === "browser.launch" ? "browser.launch " + browser.engine + " " + browser.version + (browser.fallbackReason ? " (fallback: " + browser.fallbackReason + ")" : "") :
      browser.kind === "browser.memory" ? "browser.memory " + browser.percent + "%" :
      browser.kind + " " + browser.phase + (browser.edge ? " " + browser.edge : "") + " " + browser.ms + "ms", { browser }),
    gate,
    bridge ? liveToken : undefined,
  );
  // The translator, when the provider speaks Chat Completions: a loopback
  // server for the length of this step. Its env replaces the endpoint the
  // host assembled; the provider's real URL and key stay inside it.
  const translator = input.translator ? await startTranslator(input.translator) : null;
  if (translator) {
    Object.assign(env, translator.env);
    emit("info", "translator: listening on " + translator.baseUrl + " for " + (input.translator.label ?? input.translator.upstreamBase));
  }
  const consult = buildConsultTools(input.consults ?? [], env, emit);
  // The platform's own two groups, rebuilt from values like everything else.
  const search = buildSearchTools(input.search ?? []);
  const history = input.history?.length ? buildHistoryTools(input.history) : { server: null };
  const desks = input.desks?.length ? buildDeskTools(input.desks) : { server: null };
  // A person in the loop, over the proxy this step's lease already names:
  // ask_person when tools: [ask], and the run's inbox after every tool call.
  const channel = httpChannel(env.FOLDRUN_EGRESS);
  const ask = input.ask ? buildAskTool({ channel, browserWaitSec: bridge ? browserWaitSec : undefined, timeoutSec: input.ask.timeoutSec, emit, waits: personWaits, allowance }) : { server: null };
  const approve = input.hookAsk ? buildApprover({ channel, timeoutSec: input.hookAsk.timeoutSec, allowance, emit, waits: personWaits }) : undefined;
  const peers = input.peers ? buildPeerTools({ channel, self: input.peers.self, siblings: input.peers.siblings, emit }) : { server: null };
  const inbox = channel ? inboxReader(channel, emit) : undefined;
  // tools: [text] — a file as text, through the extraction service behind
  // the same proxy; the lease was granted the door only for this tool.
  const generateTool = input.generate ? buildGenerateTools(env.FOLDRUN_EGRESS, "/workspace", fetch, sideSpend) : null;
  const textTool = input.text ? buildTextTools({ egress: env.FOLDRUN_EGRESS || null, agentDir, workspaceRoot: "/workspace", libraryRoot: "/library", emit }) : { server: null };
  // tools: [symbols] — the container is the boundary its language servers run in; they end with it.
  // tools: [debate, review] — a second opinion through the same proxy; the lease was granted the door for these alone.
  const second = input.second?.tools?.length
    ? buildSecondTools({ egress: env.FOLDRUN_EGRESS || null, tools: input.second.tools, model: input.second.model, agentDir, workspaceRoot: "/workspace", libraryRoot: "/library", spend: sideSpend, emit })
    : { server: null };
  const symbolsTool = input.symbols ? buildSymbolsTools({ agentDir, workspaceRoot: "/workspace", libraryRoot: "/library", env, emit }) : { server: null };
  // sandbox: own sub-agents: a tool each, whose job runs in its own sandbox
  // on the worker, reached over the same proxy door.
  const delegate = input.delegates?.length ? buildDelegateTools({ specs: input.delegates, channel, emit, timeoutSec: input.timeoutSec, workspaceRoot: "/workspace" }) : { server: null };

  // Keyless cloud identities (FOLDRUN_IDENTITIES): each token file kept
  // fresh through the proxy's /identity door, which mints only what this
  // step's lease was granted. Fetched before the step starts, renewed five
  // minutes before it expires (with jitter); a failure is said and retried.
  // Plain JS: this text is the driver, not TypeScript.
  const identityNames = (env.FOLDRUN_IDENTITIES || "").split(",").filter(Boolean);
  if (identityNames.length) {
    // No backslashes: this sits inside a template literal, which eats them.
    const ep = new RegExp("^(https?://[^/]+)/e/([A-Za-z0-9_-]{16,})/?$").exec(env.FOLDRUN_EGRESS || "");
    const dir = env.FOLDRUN_IDENTITY_DIR || "/tmp/foldrun-identity";
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keepFresh = async (name) => {
      let wait = 30000;
      try {
        if (!ep) throw new Error("no egress proxy to ask");
        const res = await fetch(ep[1] + "/identity/" + ep[2] + "/" + name, { signal: AbortSignal.timeout(15000) });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.token) throw new Error((body.error && body.error.message) || ("proxy answered " + res.status));
        const file = dir + "/" + name.toLowerCase() + ".jwt";
        fs.writeFileSync(file + ".tmp", body.token, { mode: 0o600 });
        fs.renameSync(file + ".tmp", file);
        wait = Math.max(30000, body.expiresAt - Date.now() - 300000 + Math.floor(Math.random() * 60000) - 30000);
      } catch (err) {
        emit("error", "identity " + name + ": " + (err && err.message ? err.message : String(err)) + " — trying again in 30s");
      }
      setTimeout(() => { void keepFresh(name); }, wait).unref();
    };
    await Promise.all(identityNames.map(keepFresh));
  }

  mark("tools");
  const outcome = await executeStep({
    agentDir,
    // This driver runs inside the step's sandbox: the one place a command may run (commandInSandbox).
    ...(typeof input.command === "string" ? { command: input.command, commandStdin: input.commandStdin, commandFiles: input.commandFiles, commandInSandbox: true, commandSecretNames: input.commandSecretNames } : {}),
    workspaceRoot: "/workspace",
    libraryRoot: "/library",
    configWrites: input.configWrites === true,
    prompt: input.prompt,
    model: input.model,
    effort: input.effort ?? null,
    systemPrompt: input.systemPrompt,
    allowed: input.allowed,
    disallowedTools: input.disallowedTools,
    toolSearch: input.toolSearch,
    sdkToolReferences: input.sdkToolReferences,
    mcpNames: input.mcpNames,
    mcpServers: {
      ...(api.serverForStep ? { foldrun_apis: api.serverForStep } : {}),
      ...(a2a.server ? { foldrun_a2a: a2a.server } : {}),
      ...(script.server ? { foldrun_scripts: script.server } : {}),
      ...(consult.server ? { foldrun_agents: consult.server } : {}),
      ...(search.server ? { foldrun_search: search.server } : {}),
      ...(history.server ? { foldrun_history: history.server } : {}),
      ...(desks.server ? { foldrun_desks: desks.server } : {}),
      ...(ask.server ? { foldrun_ask: ask.server } : {}),
      ...(peers.server ? { foldrun_peers: peers.server } : {}),
      ...(generateTool ? { foldrun_generate: generateTool.server } : {}),
      ...(textTool.server ? { foldrun_text: textTool.server } : {}),
      ...(symbolsTool.server ? { foldrun_symbols: symbolsTool.server } : {}),
      ...(delegate.server ? { foldrun_delegate: delegate.server } : {}),
      ...(install.server ? { foldrun_install: install.server } : {}),
      ...input.mcpServers,
      // After the author's: the built-in is never replaced by a server of its name (Codex).
      ...(second.server ? { [SECOND_SERVER]: second.server } : {}),
    },
    ...(inbox ? { inbox } : {}),
    ...(input.subagents?.length ? { subagents: input.subagents } : {}),
    env,
    timeoutSec: input.timeoutSec,
    setStepClock: script.setStepClock,
    browseSlots: script.browseSlots,
    personWaits,
    ...(approve && input.hookAsk ? { approve, approvalWaitSec: input.hookAsk.timeoutSec } : {}),
    budgetUsd: input.budgetUsd,
    budgetNote: input.budgetNote,
    ...(second.server || generateTool ? { sideSpend } : {}),
    price: input.price,
    ...(input.modelPrices ? { modelPrices: input.modelPrices } : {}),
    verify: input.verify,
    verifyEnv: toolEnv,
    ...(typeof input.judgeModel === "string" ? { judgeModel: input.judgeModel } : {}),
    ...(typeof input.judgeEffort === "string" ? { judgeEffort: input.judgeEffort } : {}),
    output: input.output,
    schema: input.schema,
    maxTurns: input.maxTurns,
    ...(input.capture === "metadata" || input.capture === "full" ? { capture: input.capture } : {}),
    ...(input.limits && Object.keys(input.limits).length ? { limits: input.limits, toolOwners: input.toolOwners ?? {} } : {}),
    ...(input.apiOwners && typeof input.apiOwners === "object" ? { apiOwners: input.apiOwners } : {}),
    ...(input.a2a && Array.isArray(input.a2a.remotes) ? { remoteNames: input.a2a.remotes.map((r) => r.name).filter((n) => typeof n === "string") } : {}),
    consultNames: (input.consults ?? []).map((c) => c.name),
    delegateNames: (input.delegates ?? []).map((d) => d.name),
    ...(input.hookNames?.length ? { hookNames: input.hookNames, hookBase: input.hookBase ?? {}, ...(input.teamHookNames?.length ? { teamHookNames: input.teamHookNames } : {}) } : {}),
    ...(input.startApprovals?.length ? { startApprovals: input.startApprovals } : {}),
    // Slim browsing: the platform put this step on the slim image to browse
    // through the organization's pod, and named the file the web tool logs its
    // reconnects to. A lost pod stops the step; what it wrote decides what
    // the runner does next (browser-pod.ts).
    ...(env.FOLDRUN_BROWSER_POD_EVENTS ? { browserPod: { events: env.FOLDRUN_BROWSER_POD_EVENTS, methods: api.methods ?? {}, paidWeb: paidWebActions(env), ...(env.FOLDRUN_BROWSER_INIT ? { browseInit: env.FOLDRUN_BROWSER_INIT } : {}) } } : {}),
    // The container is the boundary; the SDK's own bash sandbox here would
    // only block declared network use (SSH, curl) for no added safety.
    sandboxBash: false,
    // Its own PID namespace and memory limit: the step may stop its largest command before the sandbox fills
    // (step-watchdog.ts). Said here, by the container's entrypoint, never inferred from another option (Codex).
    memoryWatchdog: true,
    emit,
  });
  if (gate) await gate.finish();
  bridge?.close();
  for (const line of api.drainLog()) emit("info", "api: " + line);
  for (const line of a2a.drainLog()) emit("info", "a2a: " + line);
  for (const line of script.drainLog()) emit("info", "script: " + line);
  if (translator) {
    for (const line of translator.drainLog()) emit("info", line.startsWith("translator") ? line : "translator: " + line);
    await translator.close();
  }
  // A consult's spend belongs to the step that asked.
  const consultCost = consult.drainCost();
  if (consultCost > 0) outcome.costUsd = (outcome.costUsd ?? 0) + consultCost;
  if (consultCost > 0 && typeof outcome.turnsCostUsd === "number") outcome.turnsCostUsd += consultCost;
  const consultSpend = consult.drainSpend();
  if (consultSpend.length) outcome.spend = [...(outcome.spend ?? []), ...consultSpend];
  finishWith({ e: "done", ...outcome, res: readActuals() });
} catch (err) {
  emit("error", err instanceof Error ? err.message : String(err));
  // The failure path reports actuals too — a step that died eleven minutes
  // in still held its slice for eleven minutes, and the failed runs are
  // exactly the ones whose resource story gets read.
  let res = null;
  try { res = readActuals(); } catch { /* the reading must never mask the error */ }
  finishWith({ e: "done", status: "failed", result: null, costUsd: null, ...(sideSpend.usd > 0 ? { sideCostUsd: sideSpend.usd } : {}), res });
}
`;

// Core itself is installed in a stage of its own (CORE_STAGE) and only the
// result is copied in: the tarball and the package README — which explains
// foldrun to a person reading the repo, and which no step reads — stay in
// that stage and never become a layer of the image. Owner rule, 2026-10-02:
// foldrun's own docs live in git, not in containers.
//
// Core's dependencies are resolved here, with no lockfile, and the image is
// cached by a tag that hashes this text (runnerImageTag): a dependency that
// gains a security fix never gets in until core's code changes. A floor for
// one goes in RUNNER_OVERRIDES — npm honours `overrides` in this root
// package.json, and the changed text rebuilds the image once (FOL-670:
// cross-spawn 7.0.6, CVE-2026-137199, sat in the cached runner for days).
const RUNNER_OVERRIDES: Record<string, string> = {
  "cross-spawn": "^7.1.0",
};
const CORE_STAGE = `FROM base AS core
WORKDIR /opt/runner
COPY foldrun-core.tgz ./
RUN npm init -y >/dev/null && npm pkg set --json 'overrides=${JSON.stringify(RUNNER_OVERRIDES)}' \\
 && npm install ./foldrun-core.tgz --omit=dev \\
 && npm cache clean --force >/dev/null 2>&1 \\
 && rm -f foldrun-core.tgz node_modules/@foldrun/core/README.md
`;

// docker cp writes root-owned files, so the entrypoint starts as root for
// exactly two commands — chown the copied-in trees, drop to the agent user —
// and the run flags grant only the three capabilities those two commands
// need. By the time any model-directed code executes, the process is uid
// 10001 with no capabilities at all.
const CORE_INSTALL = `WORKDIR /opt/runner
COPY --from=core --chown=agent:agent /opt/runner/ ./
COPY --chown=agent:agent driver.mjs entry.sh ./
RUN mkdir -p /workspace /library /opt/runner/job ${RUNTIME_CACHE} ${SHARED_RUNTIMES} \\
 && chown agent:agent /opt/runner \\
 && chown -R agent:agent /workspace /library /opt/runner/job /home/agent/.foldrun /opt/foldrun-runtimes \\
 && chmod +x /opt/runner/entry.sh
ENTRYPOINT ["/opt/runner/entry.sh"]
`;

/** The uv release copied into the image. Pinned: a floating uv is a floating
 *  resolver, and the runtime cache is keyed on the declaration, not on it. */
export const UV_VERSION = "0.11.25";

/** How many times a best-effort engine download is tried before the build
 *  gives up on it, and the wait before the second and third (15s, then 30s).
 *  A GitHub release or Google's apt mirror that blinks for a minute used to
 *  cost the engine outright; on x86_64 that now fails the build, so a
 *  transient blip would fail a deploy. */
export const ENGINE_DOWNLOAD_ATTEMPTS = 3;

/** `retry <engine> <command…>`: one shell function, defined at the top of each
 *  RUN that downloads an engine (a RUN is its own shell). Its lines start
 *  "runner image:" like every engine line, and go to stderr so a quiet
 *  install (>/dev/null) still shows them — the deploy greps them into the
 *  step summary (buildFailureSummary). */
export const RETRY_SH = `retry() { what=$1; shift; n=1; until "$@"; do if [ "$n" -ge ${ENGINE_DOWNLOAD_ATTEMPTS} ]; then echo "runner image: $what - download failed $n times, giving up" >&2; return 1; fi; echo "runner image: $what - download failed (attempt $n of ${ENGINE_DOWNLOAD_ATTEMPTS}), retrying in $((n * 15))s" >&2; sleep $((n * 15)); n=$((n + 1)); done; }`;

/** The end of each per-engine RUN in the browsers stage: the directories the
 *  install just added under /opt/browser world-readable (only those: a
 *  recursive chmod over the folder would copy the earlier engines' files into
 *  this layer a second time), apt's lists dropped, the stamp removed. */
export const ENGINE_FINISH_SH = `find /opt/browser -mindepth 1 -maxdepth 1 -newer /tmp/.engine-stamp -exec chmod -R a+rX {} + \\
 && rm -rf /var/lib/apt/lists/* /tmp/.engine-stamp`;

/** The base both targets start from, pinned by digest. The tag alone floats:
 *  `node:26-slim` is re-pushed for every Node patch and Debian point release,
 *  and will change Debian release when the Node image decides to, so the
 *  same runner tag — a hash of this text — could hold different bytes on two
 *  rebuilds. With the digest in the text, new base bytes mean a new tag.
 *
 *  Debian 13 (trixie), never 12: its glibc
 *  (2.41) runs Lightpanda past 0.3.6, which wants 2.38; Debian 12 has 2.36.
 *  Python is 3.13 here (3.11 on 12): runtime.ts checkEntry rebuilds a cached
 *  venv whose interpreter moved, once per declaration.
 *
 *  Raise it on purpose (foldrun-infra/README.md, "Runner images"): read the
 *  current digest of the tag, put it here, build both targets on both arches
 *  and make one browse call per engine on the full image:
 *    docker buildx imagetools inspect node:26-trixie-slim --format '{{json .Manifest}}' | jq -r .digest
 *  The digest names the multi-arch index, so the one pin serves amd64 and
 *  arm64 alike.
 *
 *  31 Dec 2026: Node 26.15.1 (owner: "update to node 26 every where"), the
 *  same release the platform's own images run; it was 22.23.4. */
export const NODE_BASE = "node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e";

/** The npm in the runner image (1 Dec 2026). Node 22's own npm 10.9.9 bundled
 *  cross-spawn 7.0.6 (CVE-2026-137199, CRITICAL, fixed 7.1.0), which stopped
 *  the hosted deploy's image scan; npm 11 no longer bundles cross-spawn at all.
 *  The same pin as foldrun-infra's Dockerfile NPM_VERSION (brace-expansion,
 *  FOL-188). Raise it on purpose, with that one. */
export const RUNNER_NPM = "11.21.2";

// Two images from one file, as build targets, in two parts.
//
//   full  (the default, the last stage) — everything, browsers included. The
//         per-account browser pod runs it, and so does any step that may
//         browse, because the tool falls back to in-pod Chromium whenever
//         the pod is unavailable or the run is a test.
//   slim  — the same base, core and Playwright *client*, no browsers. About
//         a quarter of the size: the browsers were 1.4 GB of a 3.1 GB image
//         that every step pulled and every step started, whether or not it
//         ever opened a page. A step that grants no browsing runs this
//         (run-k8s.ts picks), and its declared packages arrive at run time
//         through the runtime cache — uv is in the base for exactly that.
//
// The parts (FOL-50, 5 Nov 2026):
//
//   the OS   RUNNER_OS_DOCKERFILE: Debian, every apt package, uv, the
//            Playwright client and, for full, the browsers (Google's Chrome
//            included). Targets `slim-os` and `browsers`. Everything that
//            writes /var/lib/dpkg/status is here and nowhere else.
//   the app  core and the driver on top (CORE_STAGE, CORE_INSTALL): files
//            only, no apt.
//
// Built together (runnerDockerfile() — a laptop, a self-hoster, images.yml)
// it is one image as before. The hosted platform builds the OS part on its
// own as the runner BASE image, pins it by digest (foldrun-infra
// images/runner-base.env, refreshed weekly and at once for a fixable critical
// vulnerability) and builds the app part FROM it (FOLDRUN_RUNNER_BASE_SLIM /
// _FULL). A release that changes only foldrun's code then keeps the base's
// bytes, so the dpkg status a `runtime: system:` snapshot was built on is
// still there after the deploy (runtime.ts systemInstallSh) — rebuilding the
// OS on every core change moved Chrome, the apt index and every package's
// status line, and each release cost each package set a full apt install.
//
// The browsers sit BELOW the core install in `full`, as they always have,
// so a core change rebuilds one thin layer and not 1.4 GB of Chromium.

/** Stands for the OS definition's id inside its own text: the id is the
 *  sha256 of the text with this in place, then substituted in. */
const OS_ID_SLOT = "@@FOLDRUN_RUNNER_OS@@";
/** The end of each OS target: which definition built it, as a label and as
 *  a file the app part checks (OS_GUARD). Not under /var/lib/dpkg. */
const OS_MARK = `LABEL io.foldrun.runner-os=${OS_ID_SLOT}
RUN echo ${OS_ID_SLOT} > /etc/foldrun-runner-os`;

const OS_TEMPLATE = `FROM ${NODE_BASE} AS base
# upgrade: node's image lags Debian security (the platform images learnt it
# on 6 Oct 2026, perl-base), and the hosted runner's base is rebuilt weekly
# precisely so those fixes arrive; without it a refresh changed nothing the
# node image already carried.
RUN apt-get update \\
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \\
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates bash util-linux tar openssh-client sshpass git curl jq \\
 && rm -rf /var/lib/apt/lists/* \\
 && useradd -m -u 10001 agent
# npm 11 over the node image's npm 10 (see RUNNER_NPM): the scan reads npm's own bundled packages.
RUN npm install -g "npm@${RUNNER_NPM}" --no-fund --no-audit --no-update-notifier \\
 && npm cache clean --force >/dev/null 2>&1
# uv builds the declared python environments (runtime.ts): a fraction of
# pip's time, and it can fetch a pinned python the image does not carry.
COPY --from=ghcr.io/astral-sh/uv:${UV_VERSION} /uv /uvx /usr/local/bin/
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browser NODE_PATH=/usr/local/lib/node_modules

FROM base AS slim-os
# Fonts, because a step that draws text without a browser still needs them:
# the full image gets 51 from Playwright's --with-deps, slim had none, so from
# 2026-09-29 (when non-browsing steps moved to slim) every resvg/sharp diagram
# rendered its labels as empty boxes — expert-witness-desk's validator failed
# four passes on a post image that was "three empty boxes". DejaVu covers
# Latin, Greek and Cyrillic in a few MB; fontconfig is how renderers find it.
# DejaVu alone still drew emoji, Chinese, Japanese, Korean, Devanagari and
# Thai as empty boxes (reproduced 2026-10-01 with resvg-js 2.6 and sharp
# 0.34), so four more, the smallest set that drew all of them — 8 MB:
#   Symbola     emoji and symbols, as outlines. NOT Noto Color Emoji (10 MB):
#               resvg draws nothing from its bitmap glyphs, so a resvg
#               diagram kept its empty boxes.
#   WenQuanYi Micro Hei   Chinese, Japanese kana and Korean Hangul, one file.
#   Lohit Devanagari, Loma   Hindi and Thai.
# Here, not in base, so the full image's browser layers stay cached.
RUN apt-get update \\
 && apt-get install -y --no-install-recommends fonts-dejavu-core fontconfig fonts-symbola fonts-wqy-microhei fonts-lohit-deva fonts-tlwg-loma-otf \\
 && rm -rf /var/lib/apt/lists/* \\
 && fc-cache -f >/dev/null
# The Playwright client only, the same pinned version as the browser pod's
# server (the wire protocol is version-locked), so a tool that imports it
# still loads; there is nothing here for it to launch.
# npm's download cache is dropped in the same layer: it was 190 MB of every
# image, read by nothing after the build.
RUN npm install -g playwright@1.63.0 axe-core@4.13.0 >/dev/null && npm cache clean --force >/dev/null 2>&1
${OS_MARK}

FROM base AS browsers
# Real browsers, because directories and portals increasingly render with
# JavaScript and a plain fetch sees only the empty shell. Chromium is the one the
# browser tool drives by default; Firefox and WebKit (Safari's engine) are
# there for an agent asked to see a page the way those render it. Installed
# to a fixed path the agent user can read (the default cache would be
# root's HOME). The browsers' own sandboxes are disabled at launch time — in
# this platform the container/gVisor IS the sandbox, and the two fight.
# Pinned exactly, not @1: web browse's numbered elements use ariaSnapshot's
# "ai" mode (1.59+), and the per-organization browser pod runs this same image, so
# a floating version would move both under a working tool on any rebuild.
# Raise it on purpose, with the gallery tests and one real call.
# axe-core beside it is web browse's mode=a11y: one file the tool injects
# into the page; without it the mode falls back to its own shorter checks.
# Xvfb by name: the browser pod starts it at boot and web browse starts one
# per call for headless: false. It used to arrive only as one of Playwright's
# --with-deps packages, so a Playwright bump that dropped it would have
# broken every windowed browser without a word. No xauth: nothing here runs
# xvfb-run, and Xvfb started without -auth takes the local client as it is.
# libnss3-tools for certutil: Firefox trusts a CA only from its own
# profile's NSS database (not the system store, SSL_CERT_FILE, enterprise
# roots or a distribution policy — each tried in this image, 8 Nov 2026), so
# web browse puts the egress CA there for a step held to its network: list
# (FOL-128). ~1 MB.
# Fonts pages ask for by name and a Linux machine lacks: Liberation (the
# widths of Arial, Times New Roman and Courier New), Carlito and Caladea
# (Calibri and Cambria), and Vazirmatn for Persian. 8 MB installed, 3 MB to
# download; a customer's own come with web.browse fonts:.
RUN apt-get update \\
 && apt-get install -y --no-install-recommends xvfb libnss3-tools fonts-liberation fonts-crosextra-carlito fonts-crosextra-caladea fonts-vazirmatn-variable \\
 && rm -rf /var/lib/apt/lists/*
# Google Chrome and Chrome beta come from Google's apt repository, which
# Playwright adds; each is tried ENGINE_DOWNLOAD_ATTEMPTS times. Only on
# x86_64: Google ships no Linux Chrome for arm64, so there it is not tried.
RUN npm install -g playwright@1.63.0 axe-core@4.13.0 >/dev/null && npm cache clean --force >/dev/null 2>&1
# One layer per engine (FOL-405 follow-up, 1 Dec 2026). They were one RUN: a
# single 1.2 GB layer, which is one download stream and one unpack on a cold
# node (the browser pod's 45 s pull). The container runtime pulls the layers
# of an image in parallel, so five layers pull faster than one of the same
# bytes. Nothing is removed. Each RUN stamps the time, installs one engine
# with its own apt dependencies, makes only the directories it just added
# readable (a recursive chmod over all of /opt/browser would copy every earlier
# engine into this layer again) and drops apt's lists, which every
# --with-deps rewrites. Shared files (ffmpeg, the dependency packages)
# land in the first layer that needs them.
RUN touch /tmp/.engine-stamp \\
 && playwright install --with-deps chromium >/dev/null \\
 && ${ENGINE_FINISH_SH}
RUN touch /tmp/.engine-stamp \\
 && playwright install --with-deps firefox >/dev/null \\
 && ${ENGINE_FINISH_SH}
RUN touch /tmp/.engine-stamp \\
 && playwright install --with-deps webkit >/dev/null \\
 && ${ENGINE_FINISH_SH}
RUN touch /tmp/.engine-stamp \\
 && ${RETRY_SH} \\
 && if [ "$(uname -m)" = x86_64 ]; then \\
      retry chrome playwright install --with-deps chrome >/dev/null || echo "runner image: chrome not installed - engine: chrome would fall back to chromium" >&2; \\
    else echo "runner image: no Google Chrome for $(uname -m) - engine: chrome falls back to chromium"; fi \\
 && ${ENGINE_FINISH_SH}
RUN touch /tmp/.engine-stamp \\
 && ${RETRY_SH} \\
 && if [ "$(uname -m)" = x86_64 ]; then \\
      retry chrome-beta playwright install --with-deps chrome-beta >/dev/null || echo "runner image: chrome-beta not installed" >&2; \\
    fi \\
 && ${ENGINE_FINISH_SH}
# Lightpanda (engine: lightpanda): a browser that runs the JavaScript and
# never draws — a fraction of Chromium's memory for reading and filling
# pages. Its own program, which web browse starts beside a call and drives
# over the DevTools protocol; shipped unmodified (AGPL-3.0). Pinned by
# checksum (GitHub's own asset digests, checked again here). 0.4.1 since the
# move to Debian 13: 0.3.7 on wants glibc 2.38, and Debian 12's 2.36 held it
# at 0.3.6. An arch without a build leaves the engine out, and the tool says
# so when asked for it. Each download (with its checksum) is tried
# ENGINE_DOWNLOAD_ATTEMPTS times before the engine is left out.
# Raise it on purpose: the new release's two sha256s, then one
# engine=lightpanda call on each arch.
RUN arch=$(uname -m) \\
 && case "$arch" in \\
      x86_64) sum=1d40801e72c0bc61b2cbd3f3562bcfc46de7b79e0568f33f686b64f2e587610a ;; \\
      aarch64) sum=664775c7f5ab69cc3189954c7f9345e25c167cb4dace016173e629f9a5e82c42 ;; \\
      *) sum= ;; \\
    esac \\
 && mkdir -p /opt/browser/lightpanda \\
 && ${RETRY_SH} \\
 && fetch() { curl -fsSL -o /opt/browser/lightpanda/lightpanda "https://github.com/lightpanda-io/browser/releases/download/0.4.1/lightpanda-$arch-linux" \\
      && echo "$sum  /opt/browser/lightpanda/lightpanda" | sha256sum -c - >/dev/null; } \\
 && if [ -n "$sum" ] && retry lightpanda fetch; then \\
      chmod a+rx /opt/browser/lightpanda/lightpanda && /opt/browser/lightpanda/lightpanda version; \\
    else rm -f /opt/browser/lightpanda/lightpanda; echo "runner image: lightpanda not installed for $arch - engine: lightpanda says so when asked" >&2; fi
# Obscura (engine: obscura): a headless browser in Rust around V8 that does
# draw — screenshots, a raster PDF, a screencast — light like Lightpanda.
# Apache-2.0. The plain build, not -stealth: this platform does not help a
# page not see automation. Two binaries, obscura and obscura-worker, which
# must sit side by side. Pinned by checksum; glibc 2.35 is its floor, so
# Debian 13 (2.41) runs it. As above, a download is tried
# ENGINE_DOWNLOAD_ATTEMPTS times, then a failed one leaves the engine out.
RUN arch=$(uname -m) \\
 && case "$arch" in \\
      x86_64) sum=1534d1e6ddaf3d080ec4091eb41d0a4d8cc042a48b607d3c410fc13b482a9eec ;; \\
      aarch64) sum=5ecf980bca3060236a7a86ec7ed83d943e6598ee87caa46d20325d90bc75f979 ;; \\
      *) sum= ;; \\
    esac \\
 && mkdir -p /opt/browser/obscura \\
 && ${RETRY_SH} \\
 && fetch() { curl -fsSL -o /tmp/obscura.tgz "https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.3/obscura-$arch-linux.tar.gz" \\
      && echo "$sum  /tmp/obscura.tgz" | sha256sum -c - >/dev/null; } \\
 && if [ -n "$sum" ] && retry obscura fetch \\
      && tar -xzf /tmp/obscura.tgz -C /opt/browser/obscura obscura obscura-worker; then \\
      chmod a+rx /opt/browser/obscura/obscura /opt/browser/obscura/obscura-worker && /opt/browser/obscura/obscura --version; \\
    else rm -rf /opt/browser/obscura/*; echo "runner image: obscura not installed for $arch - engine: obscura says so when asked" >&2; fi \\
 && rm -f /tmp/obscura.tgz
# What this image actually has, written down: /opt/browser/engines.json, one
# entry per engine (its path and version, or null when the install above
# left it out) plus Xvfb. Chromium's version is its own --version (dotted,
# so FOLDRUN_RUNNER_ENGINES carries it: a pinned user_agent on engine
# chromium is compared with it, not with Google Chrome's) then the build.
# web browse reads it for its "built without" answer, and the deploy reads
# it to report the engines beside the version.
# On x86_64 a missing engine FAILS the build: every engine ships for that
# arch, so a gap there is a failed download, and an image that quietly lacks
# the Chrome or Lightpanda a desk names would fail those runs instead. A
# failed build leaves the previous image running and says why. Elsewhere
# (arm64 has no Google Chrome) the gap is recorded and the image ships.
RUN node -e ' \\
  const fs = require("fs"), cp = require("child_process"), pw = require("playwright"); \\
  const at = (p) => (p && fs.existsSync(p) ? p : null); \\
  const ver = (bin, args) => { try { return cp.execFileSync(bin, args, { timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim().split("\\n")[0] || null; } catch { return null; } }; \\
  const one = (p, v) => (p ? { path: p, version: v } : null); \\
  const pwBuild = (p) => (p ? (p.match(/(chromium|firefox|webkit)-(\\d+)/) || [])[0] || null : null); \\
  const lp = at("/opt/browser/lightpanda/lightpanda"); \\
  const cr = at(pw.chromium.executablePath()); \\
  const ob = at("/opt/browser/obscura/obscura-worker") && at("/opt/browser/obscura/obscura"); \\
  const engines = { \\
    chromium: one(cr, cr && [ver(cr, ["--version"]), pwBuild(cr)].filter(Boolean).join(" ")), \\
    chrome: one(at("/opt/google/chrome/chrome"), ver("/opt/google/chrome/chrome", ["--version"])), \\
    "chrome-beta": one(at("/opt/google/chrome-beta/chrome"), ver("/opt/google/chrome-beta/chrome", ["--version"])), \\
    firefox: one(at(pw.firefox.executablePath()), pwBuild(pw.firefox.executablePath())), \\
    webkit: one(at(pw.webkit.executablePath()), pwBuild(pw.webkit.executablePath())), \\
    lightpanda: one(lp, lp && ver(lp, ["version"])), \\
    obscura: one(ob, ob && ver(ob, ["--version"])), \\
  }; \\
  const xvfb = ver("sh", ["-c", "command -v Xvfb"]); \\
  const arch = cp.execFileSync("uname", ["-m"]).toString().trim(); \\
  const manifest = { arch, playwright: require("playwright/package.json").version, engines, xvfb }; \\
  fs.writeFileSync("/opt/browser/engines.json", JSON.stringify(manifest, null, 2) + "\\n"); \\
  console.log(JSON.stringify(manifest)); \\
  const missing = ["chromium", "chrome", "firefox", "webkit", "lightpanda", "obscura"].filter((e) => !engines[e]).concat(xvfb ? [] : ["Xvfb"]); \\
  if (missing.length && arch === "x86_64") { \\
    console.error("runner image: MISSING ENGINES on x86_64: " + missing.join(", ")); \\
    console.error("runner image: every engine ships for x86_64, so a missing one is a failed download (the retry lines above say which) - failing the build"); \\
    process.exit(1); \\
  } \\
  if (missing.length) console.error("runner image: built without " + missing.join(", ") + " on " + arch); \\
 ' \\
 && chmod a+r /opt/browser/engines.json
${OS_MARK}
`;

/** Which definition of the OS part this core holds: 16 hex of the sha256 of
 *  its text. A base image carries it (label io.foldrun.runner-os and
 *  /etc/foldrun-runner-os); a base from another definition is refused. */
export const RUNNER_OS_ID = crypto.createHash("sha256").update(OS_TEMPLATE).digest("hex").slice(0, 16);

/** The runner's OS part on its own — what the base image is built from
 *  (targets RUNNER_OS_TARGETS). No build context: it copies nothing local. */
export const RUNNER_OS_DOCKERFILE = OS_TEMPLATE.split(OS_ID_SLOT).join(RUNNER_OS_ID);

/** The OS part's build target for each runner variant. */
export const RUNNER_OS_TARGETS = { slim: "slim-os", full: "browsers" } as const;

/** The app part's first word in both variants: the OS under it is the one
 *  this core's text describes. A base built from an older definition (a
 *  Playwright bump, a new apt package) would otherwise ship a runner whose
 *  browsers or packages are not the ones its core expects. */
const OS_GUARD = `RUN test "$(cat /etc/foldrun-runner-os 2>/dev/null)" = "${RUNNER_OS_ID}" \\
 || { echo "runner image: its base was built from another definition (wants ${RUNNER_OS_ID}, has $(cat /etc/foldrun-runner-os 2>/dev/null || echo none)) - build the base again: bash foldrun-infra/dev/ci/runner-base.sh refresh" >&2; exit 1; }`;

/** The base images a runner is built FROM, by digest, one per variant. */
export type RunnerBase = { slim: string; full: string };

const BASE_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;

/**
 * The runner base from FOLDRUN_RUNNER_BASE_SLIM and FOLDRUN_RUNNER_BASE_FULL:
 * both or neither (empty counts as unset, as FOLDRUN_RUNNER_IMAGE does), each
 * an image by digest — a tag would let the same runner tag hold another
 * base's bytes. Anything else throws: a half-set base is a broken deploy,
 * not a reason to quietly build the OS again.
 */
export function runnerBase(env: NodeJS.ProcessEnv = process.env): RunnerBase | null {
  const slim = env.FOLDRUN_RUNNER_BASE_SLIM ?? "";
  const full = env.FOLDRUN_RUNNER_BASE_FULL ?? "";
  if (!slim && !full) return null;
  if (!slim || !full) {
    throw new Error("FOLDRUN_RUNNER_BASE_SLIM and FOLDRUN_RUNNER_BASE_FULL go together: set both (the base's two images, by digest) or neither");
  }
  for (const [k, v] of [["FOLDRUN_RUNNER_BASE_SLIM", slim], ["FOLDRUN_RUNNER_BASE_FULL", full]] as const) {
    if (!BASE_REF.test(v)) throw new Error(`${k} must name an image by digest (name@sha256:<64 hex>), not ${JSON.stringify(v.slice(0, 120))}`);
  }
  return { slim, full };
}

/**
 * The runner's Dockerfile: with no base, the OS part and the app part in one
 * file (a self-contained build); with one, the app part FROM the base's two
 * images. The app part's text is the same either way.
 */
export function runnerDockerfile(base: RunnerBase | null = null): string {
  const os = base
    ? `FROM ${base.slim} AS slim-os\nFROM ${base.full} AS browsers\nFROM slim-os AS base\n`
    : RUNNER_OS_DOCKERFILE;
  return `${os}
${CORE_STAGE}
FROM slim-os AS slim
${OS_GUARD}
${CORE_INSTALL}
FROM browsers AS full
${OS_GUARD}
${CORE_INSTALL}`;
}

/** The self-contained runner Dockerfile (no base): runnerDockerfile(). */
export const DOCKERFILE = runnerDockerfile();

// runtime: system: — apt as root, before the drop (runtime.ts systemInstallSh).
// set -e is off around it: a failed install is reported by the driver, which
// reads the status file and fails the step with apt's own words.
/** The docker run container's entrypoint (entry.sh), exported for its tests. */
export const ENTRY = `#!/bin/sh
set +e
${ROOT_SHELL_GUARD_SH}
# docker cp keeps the host's owner: from a non-root host (a laptop) the job
# files arrive as uid 501, and root without CAP_DAC_OVERRIDE cannot read its
# own 0600 root-env.sh. Root's first, before any of them is read; the agent
# gets the folder below as before.
chown -R 0:0 /opt/runner/job 2>/dev/null || true
# The runtime cache, when one is mounted. NOT recursive: a warm cache is tens
# of thousands of files and its contents are already agent-owned from the step
# that built them — only the mount point itself arrives owned by root. Before
# the system install: root works in the cache as the agent user (FOL-129).
chown agent:agent ${RUNTIME_CACHE} 2>/dev/null || true
${rootStartSh(RUNTIME_CACHE)}
set -e
chown -R agent:agent /workspace /library /opt/runner/job
exec ${agentStartSh()}
`;

function corePackageDir(): string {
  // This file *is* part of @foldrun/core, so its own package.json is a walk
  // up — from src/ in the repo, from dist/src/ once built. require.resolve
  // can't do it: the exports map rewrites "./package.json" like any subpath.
  let dir = path.dirname(new URL(import.meta.url).pathname);
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        if (JSON.parse(fs.readFileSync(candidate, "utf8")).name === "@foldrun/core") return dir;
      } catch {
        // keep walking
      }
    }
    dir = path.dirname(dir);
  }
  throw new Error("could not locate @foldrun/core's package root");
}

/** Which build target of the runner image (see DOCKERFILE). */
export type RunnerVariant = "full" | "slim";

export function runnerImageTag(variant: RunnerVariant = "full"): string {
  // The fingerprint hashes the *built code*, not the version — a version
  // string that nobody bumped would pin every future run to the runner
  // image of whatever core happened to build first.
  // The Dockerfile as it will be built — with the base's digests in it when
  // one is set, so a new base is a new tag.
  const hash = crypto.createHash("sha256").update(DRIVER + "\n" + runnerDockerfile(runnerBase()) + "\n" + ENTRY);
  // What the pack takes besides dist/ (package.json `files`, packInstalledCore): a change there,
  // such as LICENSE joining the list, is a new image too.
  try {
    const files = (JSON.parse(fs.readFileSync(path.join(corePackageDir(), "package.json"), "utf8")) as { files?: unknown }).files;
    hash.update("\nfiles " + JSON.stringify(files ?? null));
  } catch { /* no readable manifest: the dist hash alone, as before */ }
  const dist = path.join(corePackageDir(), "dist");
  if (fs.existsSync(dist)) {
    for (const entry of fs.readdirSync(dist, { recursive: true }).sort()) {
      const abs = path.join(dist, String(entry));
      if (fs.statSync(abs).isFile()) hash.update(String(entry)).update(fs.readFileSync(abs));
    }
  }
  return `foldrun-runner:${hash.digest("hex").slice(0, 12)}${variant === "slim" ? "-slim" : ""}`;
}

/**
 * Pack an installed, already built core into `dest` (a .tgz with a `package/`
 * root, what `npm pack` makes), running none of its scripts. Its `prepare`
 * (npm run build: clear dist/, then tsc) used to run on every `npm pack`, and
 * in an install with no TypeScript — every CLI from npm — it failed half way:
 * each container step failed with "npm pack failed", and the first one deleted
 * the install's own dist/.
 *
 * The OS `tar`, not npm (FOL-762): the platform images carry no npm, whose
 * bundled tar was twenty HIGH findings. The package.json `files` list says
 * what goes in, as npm reads it; node_modules never does.
 */
export function packInstalledCore(pkgDir: string, dest: string): void {
  const out = path.dirname(dest);
  const stage = fs.mkdtempSync(path.join(out, ".core-pack-"));
  try {
    const root = path.join(stage, "package");
    fs.mkdirSync(root);
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
    const files = Array.isArray(pkg.files) ? (pkg.files as string[]) : null;
    delete pkg.scripts;
    const keep = (src: string) => path.basename(src) !== "node_modules";
    if (files) {
      for (const entry of files) {
        if (/[*?[\]{}!]/.test(entry)) throw new Error(`pack: "files" entry ${entry} is a pattern, which this packer does not read`);
        const from = path.resolve(pkgDir, entry);
        if (from !== pkgDir && !from.startsWith(pkgDir + path.sep)) throw new Error(`pack: "files" entry ${entry} leaves the package`);
        if (!fs.existsSync(from)) continue;
        fs.mkdirSync(path.dirname(path.join(root, entry)), { recursive: true });
        fs.cpSync(from, path.join(root, entry), { recursive: true, filter: keep });
      }
    } else {
      fs.cpSync(pkgDir, root, { recursive: true, filter: keep });
    }
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    const tmp = `${dest}.part`;
    const pack = spawnSync("tar", ["-czf", tmp, "-C", stage, "package"], { encoding: "utf8" });
    if (pack.status !== 0) throw new Error(`tar failed:\n${pack.stderr}`);
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Build the runner image if this exact (core version, driver, dockerfile)
 * has not been built before. A pack of the installed core, so the image
 * runs the same bytes the server does.
 */
/**
 * `platform`: build for another architecture — "linux/arm64" on the amd64
 * box, through QEMU — and name the result with the arch appended so it never
 * shadows the native image in the daemon. Only the publisher asks for this;
 * a step always runs the native image. Needs binfmt registered on the host
 * (tonistiigi/binfmt); the publisher does that itself, every time, because
 * the registration does not survive a reboot.
 */
/**
 * Which image a step runs in: an explicit FOLDRUN_RUNNER_IMAGE when one is
 * set, otherwise the content-hash tag core builds itself. `explicit` is what
 * ensureRunnerImage checks to skip the build — an empty string is *not* an
 * image name (it is `docker build -t ""` → "repository name must have at
 * least one component"), so it falls through to the content-hash tag exactly
 * as an unset value does. Pure, so the resolution is testable without docker.
 */
export function runnerImageRef(
  opts: { platform?: string; variant?: RunnerVariant } = {},
): { tag: string; explicit: boolean } {
  // Each variant has its own override: FOLDRUN_RUNNER_IMAGE names the full
  // image as it always has, FOLDRUN_RUNNER_SLIM_IMAGE the slim one.
  const set = opts.variant === "slim" ? process.env.FOLDRUN_RUNNER_SLIM_IMAGE : process.env.FOLDRUN_RUNNER_IMAGE;
  if (set) return { tag: set, explicit: true };
  const arch = opts.platform ? `-${opts.platform.split("/").pop()}` : "";
  return { tag: runnerImageTag(opts.variant) + arch, explicit: false };
}

export function ensureRunnerImage(
  opts: { platform?: string; variant?: RunnerVariant } = {},
): { tag: string; log: string[] } {
  const { tag, explicit } = runnerImageRef(opts);
  const log: string[] = [];
  if (explicit) return { tag, log };
  const base = runnerBase();
  // A base is one platform's images (the hosted base is linux/amd64): a
  // cross-build on it would pull the wrong arch or none.
  if (base && opts.platform) {
    throw new Error(`a runner base names one platform's images: unset FOLDRUN_RUNNER_BASE_SLIM and FOLDRUN_RUNNER_BASE_FULL to build for ${opts.platform}`);
  }

  const have = spawnSync(/*turbopackIgnore: true*/ cli(), ["image", "inspect", tag], { stdio: "ignore" });
  if (have.status === 0) return { tag, log };

  const build = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-runner-build-"));
  try {
    packInstalledCore(corePackageDir(), path.join(build, "foldrun-core.tgz"));
    fs.writeFileSync(path.join(build, "driver.mjs"), DRIVER);
    fs.writeFileSync(path.join(build, "entry.sh"), ENTRY);
    // The same text the tag hashed (runnerImageTag), base and all.
    fs.writeFileSync(path.join(build, "Dockerfile"), runnerDockerfile(base));
    log.push(`building runner image ${tag} (first run only)${base ? ` on base ${base.full.split("@")[1].slice(7, 19)}` : ""}`);
    const args = [
      "build",
      ...(opts.platform ? ["--platform", opts.platform] : []),
      "--target",
      opts.variant ?? "full",
      "-t",
      tag,
      build,
    ];
    const out = spawnSync(/*turbopackIgnore: true*/ cli(), args, { encoding: "utf8" });
    if (out.status !== 0) {
      const full = `${out.stdout ?? ""}\n${out.stderr ?? ""}`;
      // The whole log beside the summary, for a person on the build machine:
      // the error names the file; the summary is what CI shows.
      const logFile = path.join(os.tmpdir(), "foldrun-runner-build.log");
      try { fs.writeFileSync(logFile, full); } catch { /* the summary still says what failed */ }
      throw new Error(`runner image build failed (full log: ${logFile}):\n${buildFailureSummary(full)}`);
    }
    return { tag, log };
  } finally {
    fs.rmSync(build, { recursive: true, force: true });
  }
}

/**
 * What a failed runner build's error says: the lines that name the failure,
 * then the end of the log. Only the last 2000 characters used to survive,
 * and BuildKit ends a failed RUN by echoing the instruction — the engines
 * probe is a long one — so "chrome missing" scrolled out of the very error
 * that existed to say it. Every engine line the DOCKERFILE prints starts
 * "runner image:" (the retries, the giving up, the MISSING ENGINES line);
 * those are kept, from anywhere in the log, with BuildKit's "#12 3.456 "
 * prefix taken off, and so are BuildKit's own ERROR lines (each cut short:
 * they quote the whole instruction). Pure, so it is tested on fixtures.
 */
export function buildFailureSummary(log: string, opts: { tail?: number; maxLines?: number } = {}): string {
  const tail = opts.tail ?? 1500;
  const maxLines = opts.maxLines ?? 40;
  const seen = new Set<string>();
  const key: string[] = [];
  for (const raw of log.split("\n")) {
    const line = raw.replace(/^#\d+ \d+(\.\d+)? /, "").trim();
    // apt's own errors start "E: "; the legacy builder ends with "returned a non-zero code".
    if (!/^runner image:|^ERROR\b|^error:|^E: /i.test(line) && !/did not complete successfully|returned a non-zero code|no space left on device/i.test(line)) continue;
    const cut = line.length > 300 ? line.slice(0, 300) + " …" : line;
    if (seen.has(cut)) continue;
    seen.add(cut);
    key.push(cut);
  }
  // The ones that say what is missing first: a reader stops at the top.
  key.sort((a, b) => Number(/MISSING ENGINES/.test(b)) - Number(/MISSING ENGINES/.test(a)));
  // A full Docker disk is the commonest cause on one machine, and the fix is
  // not in foldrun: say it first, in plain words.
  if (/enough free space|no space left on device/i.test(log)) {
    key.unshift("the Docker disk is full: free space (`docker system df`, then `docker builder prune` / `docker image prune`) and run it again");
  }
  const head = key.length
    ? key.slice(0, maxLines).map((l) => `  ${l}`).join("\n") + (key.length > maxLines ? `\n  … ${key.length - maxLines} more` : "")
    : "  (no engine or ERROR line in the log)";
  return `${head}\n--- the last ${tail} characters of the build log ---\n${log.slice(-tail)}`;
}

// ---------- running one step ----------

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** A tool call's content from the sandbox, as far as it is well-formed and
 *  within the cap; anything else is dropped (FOL-54 step 4). */
function callIoOf(v: unknown): CallIo | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  // The cap plus the slack the runner masks inside before it cuts.
  const text = (x: unknown) => (typeof x === "string" ? x.slice(0, CAPTURE_CAP + 4096) : undefined);
  const io: CallIo = {
    ...(text(o.input) !== undefined ? { input: text(o.input) } : {}),
    ...(text(o.output) !== undefined ? { output: text(o.output) } : {}),
    ...(typeof o.inputChars === "number" ? { inputChars: num(o.inputChars) } : {}),
    ...(typeof o.outputChars === "number" ? { outputChars: num(o.outputChars) } : {}),
    ...(o.truncated === true ? { truncated: true } : {}),
  };
  return io.input !== undefined || io.output !== undefined ? io : null;
}

/** One model call from the sandbox, well-formed or dropped. */
function modelCallOf(v: unknown): ModelCall | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const t = (o.tokens ?? {}) as Record<string, unknown>;
  if (typeof o.id !== "string" || !o.id || o.id.length > 128 || typeof o.at !== "string" || Number.isNaN(Date.parse(o.at))) return null;
  return {
    id: o.id,
    n: Math.max(1, Math.floor(num(o.n))),
    at: o.at,
    ms: num(o.ms),
    ...(typeof o.model === "string" ? { model: o.model.slice(0, 128) } : {}),
    ...(typeof o.stop === "string" ? { stop: o.stop.slice(0, 64) } : {}),
    tokens: { input: num(t.input), output: num(t.output), cacheRead: num(t.cacheRead), cacheWrite: num(t.cacheWrite) },
    tools: Math.floor(num(o.tools)),
    ...(typeof o.subagent === "string" && /^[a-z0-9-]{1,64}$/.test(o.subagent) ? { subagent: o.subagent } : {}),
  };
}

/** What a step declared, for checking a driver line's display: the same lists on every sandbox (container, k8s). */
export function displayDeclaredOf(input: Pick<RunInContainerArgs["input"], "a2a" | "consults" | "delegates" | "apiOwners">): DisplayDeclared {
  const names = (xs: readonly { name?: unknown }[] | undefined) => (xs ?? []).map((x) => x.name).filter((n): n is string => typeof n === "string");
  return {
    remotes: names(input.a2a?.remotes),
    consults: names(input.consults),
    delegates: names(input.delegates),
    owners: Object.values(input.apiOwners ?? {}).filter((n): n is string => typeof n === "string"),
  };
}

export function parseDriverLine(
  line: string,
  /** The step's declared remotes: a2a_send's display names one of these or none. */
  declared: DisplayDeclared = {},
): { e: "event"; type: "text" | "tool" | "info" | "error"; text: string; call?: string; ms?: number; err?: boolean; bytes?: number; commandStarted?: true; commandNotRun?: true; exitCode?: number | null; exitSignal?: string; operator?: OperatorEvent; subagent?: string; check?: boolean; hook?: HookRecord; io?: CallIo; turn?: ModelCall; inCall?: string; display?: { id: string; variant: string; params: Record<string, string> }; responding?: true; browser?: BrowserEvent } | { e: "done" } & ContainerStepOutcome | null {
  const out = parseDriverRecord(line, declared);
  if (out) delete (out as { n?: number }).n;
  return out;
}

/** A driver line's sequence number (FOL-717): a positive safe integer, or undefined (a driver from before it, or
 *  not a valid number — which never counts as one). */
export function driverSeqOf(n: unknown): number | undefined {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** parseDriverLine with the line's sequence number kept as `n` (FOL-717): what an executor that dedupes by it reads.
 *  `n` is transport, not part of the event or the outcome — strip it before handing either on. */
export function parseDriverRecord(
  line: string,
  declared: DisplayDeclared = {},
): ({ e: "event"; type: "text" | "tool" | "info" | "error"; text: string; n?: number; call?: string; ms?: number; err?: boolean; bytes?: number; commandStarted?: true; commandNotRun?: true; exitCode?: number | null; exitSignal?: string; operator?: OperatorEvent; subagent?: string; check?: boolean; hook?: HookRecord; io?: CallIo; turn?: ModelCall; inCall?: string; display?: { id: string; variant: string; params: Record<string, string> }; responding?: true; browser?: BrowserEvent }) | ({ e: "done"; n?: number } & ContainerStepOutcome) | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed.e === "event" && typeof parsed.text === "string") {
      const browser = driverBrowserEvent(parsed.browser);
      return {
        e: "event",
        type: parsed.type,
        text: parsed.text,
        ...(driverSeqOf(parsed.n) ? { n: driverSeqOf(parsed.n)! } : {}),
        ...(typeof parsed.call === "string" ? { call: parsed.call } : {}),
        ...(typeof parsed.ms === "number" ? { ms: parsed.ms } : {}),
        ...(parsed.err === true ? { err: true } : {}),
        ...(typeof parsed.bytes === "number" && parsed.bytes >= 0 ? { bytes: parsed.bytes } : {}),
        ...(isOperatorEvent(parsed.operator) ? { operator: parsed.operator } : {}),
        ...(typeof parsed.subagent === "string" && /^[a-z0-9-]{1,64}$/.test(parsed.subagent) ? { subagent: parsed.subagent } : {}),
        ...(parsed.check === true ? { check: true } : {}),
        ...(isHookRecord(parsed.hook) ? { hook: parsed.hook } : {}),
        ...(callIoOf(parsed.io) ? { io: callIoOf(parsed.io)! } : {}),
        ...(typeof parsed.inCall === "string" && parsed.inCall.length <= 128 ? { inCall: parsed.inCall } : {}),
        ...(validDisplay(parsed.display, declared) ? { display: validDisplay(parsed.display, declared)! } : {}),
        ...(modelCallOf(parsed.turn) ? { turn: modelCallOf(parsed.turn)! } : {}),
        ...(browser ? { browser } : {}),
        ...(parsed.responding === true ? { responding: true as const } : {}),
        // run: (FOL-667) — the command was handed to the shell, and how it ended.
        ...(parsed.commandStarted === true ? { commandStarted: true as const } : {}),
        ...(parsed.commandNotRun === true ? { commandNotRun: true as const } : {}),
        ...(Number.isInteger(parsed.exitCode) || parsed.exitCode === null ? { exitCode: parsed.exitCode as number | null } : {}),
        ...(typeof parsed.exitSignal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(parsed.exitSignal) ? { exitSignal: parsed.exitSignal } : {}),
      };
    }
    if (parsed.e === "done") {
      return {
        e: "done",
        ...(driverSeqOf(parsed.n) ? { n: driverSeqOf(parsed.n)! } : {}),
        status: parsed.status === "completed" ? "completed" : "failed",
        result: typeof parsed.result === "string" ? parsed.result : null,
        conclusion: typeof parsed.conclusion === "string" ? parsed.conclusion : null,
        ...("data" in parsed ? { data: parsed.data } : {}),
        costUsd: typeof parsed.costUsd === "number" ? parsed.costUsd : null,
        ...(typeof parsed.turnsCostUsd === "number" ? { turnsCostUsd: parsed.turnsCostUsd } : {}),
        ...(parseSpend(parsed.spend) ? { spend: parseSpend(parsed.spend)! } : {}),
        ...(typeof parsed.sideCostUsd === "number" && parsed.sideCostUsd > 0 ? { sideCostUsd: parsed.sideCostUsd } : {}),
        ...(typeof parsed.turns === "number" && parsed.turns >= 0 ? { turns: parsed.turns } : {}),
        ...(typeof parsed.stopReason === "string" ? { stopReason: parsed.stopReason.slice(0, 64) } : {}),
        ...(parseBrowserPod(parsed.browserPod) ? { browserPod: parseBrowserPod(parsed.browserPod)! } : {}),
        ...(parsed.status === "failed" && typeof parsed.failRun === "string" && parsed.failRun.trim() ? { failRun: parsed.failRun.trim().slice(0, 1000) } : {}),
        ...(parsed.status !== "completed" && startAsksOf(parsed.startAsk) ? { startAsk: startAsksOf(parsed.startAsk)! } : {}),
        usage:
          parsed.usage &&
          typeof parsed.usage.inputTokens === "number" &&
          typeof parsed.usage.outputTokens === "number"
            ? {
                inputTokens: parsed.usage.inputTokens,
                outputTokens: parsed.usage.outputTokens,
                // A driver from before the split sends neither; zero, not
                // unknown, keeps the record's shape one thing.
                cacheReadTokens: typeof parsed.usage.cacheReadTokens === "number" ? parsed.usage.cacheReadTokens : 0,
                cacheWriteTokens: typeof parsed.usage.cacheWriteTokens === "number" ? parsed.usage.cacheWriteTokens : 0,
              }
            : null,
        res:
          parsed.res && typeof parsed.res === "object"
            ? {
                busyCpuSecs: typeof parsed.res.busyCpuSecs === "number" ? parsed.res.busyCpuSecs : null,
                peakMemBytes: typeof parsed.res.peakMemBytes === "number" ? parsed.res.peakMemBytes : null,
                // A driver from before 26 Oct 2026 sends none: unknown, not zero.
                throttledSecs: typeof parsed.res.throttledSecs === "number" ? parsed.res.throttledSecs : null,
                rxBytes: typeof parsed.res.rxBytes === "number" ? parsed.res.rxBytes : null,
                txBytes: typeof parsed.res.txBytes === "number" ? parsed.res.txBytes : null,
              }
            : null,
      };
    }
    return null;
  } catch {
    return null; // interleaved non-protocol output (npm, python) is noise
  }
}

// The network runner containers join when none is configured: a bridge with
// inter-container traffic disabled, so two tenants' runs sharing a host
// cannot see each other's ports. It has the internet, so it is used only by
// a step that is not told to send through the egress proxy (an install with
// none, FOLDRUN_EGRESS_FORWARD=0); a step that is gets an account network
// with no route out at all (runNetworkFor). Created once, reused forever.
const RUN_NETWORK = "foldrun-runs";

/** The legacy run network: a bridge with the internet (see above). */
function ensureRunNetwork(): string {
  const have = spawnSync(/*turbopackIgnore: true*/ cli(), ["network", "inspect", RUN_NETWORK], { stdio: "ignore" });
  if (have.status !== 0) {
    spawnSync(/*turbopackIgnore: true*/ 
      cli(),
      [
        "network", "create",
        "--opt", "com.docker.network.bridge.enable_icc=false",
        RUN_NETWORK,
      ],
      { stdio: "ignore" }, // a racing worker already created it — fine
    );
  }
  return RUN_NETWORK;
}

/** What a step's own network is labelled with, so a sweep finds what a crash left. */
const STEP_NETWORK_LABEL = "foldrun.step-network";
const RELAY_LABEL = "foldrun.egress-relay";
/** The one upstream the relay serves: the proxy on the host, as a compose
 *  install publishes it. Any other name is refused — the relay would resolve
 *  a name it is itself an alias for on the step networks (Codex, FOL-215). */
const RELAY_UPSTREAM_HOST = "host.docker.internal";

/** The step's egress door, from the lease's forward-proxy URL that the
 *  runner passes as a trusted field (never the step's env, which a declared
 *  secret could shadow). A reason instead when it cannot be walled to. */
export function egressDoorOf(proxyUrl: string | null | undefined): { host: string; port: number } | { why: string } {
  if (!proxyUrl) return { why: "the agent has no egress proxy to send through" };
  let u: URL;
  try {
    u = new URL(proxyUrl);
  } catch {
    return { why: "the egress proxy's address does not parse" };
  }
  const host = u.hostname.toLowerCase();
  const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  if (host !== RELAY_UPSTREAM_HOST) return { why: `the egress proxy is ${host}, and only ${RELAY_UPSTREAM_HOST} (the compose install's FOLDRUN_EGRESS_URL) can be walled to on Docker` };
  return { host, port };
}

/** The relay for one upstream: its container name, by the upstream, so a new
 *  proxy address gets a new relay and the old one drains instead of being cut. */
export function relayNameFor(door: { host: string; port: number }): string {
  const base = process.env.FOLDRUN_EGRESS_RELAY || "foldrun-egress-relay";
  return `${base}-${crypto.createHash("sha256").update(`${door.host}:${door.port}`).digest("hex").slice(0, 10)}`;
}

/** The relay's program: forward each connection to the proxy, resolved once at
 *  start (the hosts file entry, before it joins any step network), with a cap
 *  on connections in all and per step, and an idle limit. */
export function relayProgram(door: { host: string; port: number }, caps = { total: 512, perSource: 64, idleMs: 15 * 60_000 }): string {
  return `const n=require("net"),d=require("dns");d.lookup(${JSON.stringify(door.host)},{family:4},(e,ip)=>{if(e){console.error(String(e));process.exit(1);}let all=0;const by=new Map();n.createServer((c)=>{const k=c.remoteAddress||"?";const m=by.get(k)||0;if(all>=${caps.total}||m>=${caps.perSource}){c.destroy();return;}all++;by.set(k,m+1);const u=n.connect(${door.port},ip);let done=false;const end=()=>{if(done)return;done=true;all--;const v=(by.get(k)||1)-1;if(v)by.set(k,v);else by.delete(k);c.destroy();u.destroy();};for(const s of [c,u]){s.setTimeout(${caps.idleMs},end);s.on("error",end);s.on("close",end);}c.pipe(u);u.pipe(c);}).listen(${door.port});});`;
}

/** Start (or find) the relay for this upstream, verified to be ours, running. */
function ensureEgressRelay(door: { host: string; port: number }, image: string): string {
  const name = relayNameFor(door);
  const want = `${door.host}:${door.port}`;
  const run = (args: string[]) => spawnSync(/*turbopackIgnore: true*/ cli(), args, { encoding: "utf8", timeout: 60_000 });
  const look = () => {
    const got = run(["inspect", name, "--format", `{{index .Config.Labels "${RELAY_LABEL}"}}|{{.State.Running}}|{{.Id}}`]);
    if (got.status !== 0) return null;
    const [target, running, id] = got.stdout.trim().split("|");
    if (target !== want) throw new Error(`a container named ${name} exists and is not foldrun's egress relay for ${want}: remove or rename it`);
    return { running: running === "true", id };
  };
  let seen = look();
  if (!seen) {
    const made = run([
      "run", "-d", "--name", name, "--restart", "unless-stopped",
      "--label", `${RELAY_LABEL}=${want}`,
      "--add-host", `${RELAY_UPSTREAM_HOST}:host-gateway`,
      "--user", "65534:65534", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--memory", "64m", "--pids-limit", "64",
      "--entrypoint", "node", image, "-e", relayProgram(door),
    ]);
    if (made.status !== 0 && !/already in use/i.test(made.stderr || "")) throw new Error(`could not start the egress relay: ${(made.stderr || "").trim().slice(0, 300)}`);
    seen = look(); // a racing worker's is fine once it is checked to be the same
  }
  if (seen && !seen.running) {
    run(["start", name]);
    seen = look();
  }
  if (!seen?.running) throw new Error(`the egress relay ${name} is not running (docker logs ${name})`);
  return seen.id;
}

/** Docker's server version, asked for every held step (the socket may reach
 *  a different engine later): an isolated gateway is Docker 28's, and an older
 *  engine keeps an option it does not know without acting on it, so the
 *  network's own record cannot prove the wall (Codex, FOL-215). */
export function assertIsolatingEngine(version: () => string | null = () => {
  const v = spawnSync(/*turbopackIgnore: true*/ cli(), ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 30_000 });
  return v.status === 0 ? v.stdout.trim() : null;
}): void {
  const seen = version();
  // A whole release number (28.0.1, 29.5.2-rc.1, 28.3.0+dfsg): not "28." or "29.dev".
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+~][0-9A-Za-z.+~-]+)?$/.exec(seen ?? "");
  if (!m || Number(m[1]) < 28) {
    throw new Error(`this agent is held to its network list, and walling its container in needs Docker 28 or later (this engine: ${seen || "version unknown"}) — upgrade Docker`);
  }
}

let lastSweep = 0;
/** Remove step networks a crash left: older than an hour, with no step on them. */
function sweepStepNetworks(): void {
  if (Date.now() - lastSweep < 10 * 60_000) return;
  lastSweep = Date.now();
  const run = (args: string[]) => spawnSync(/*turbopackIgnore: true*/ cli(), args, { encoding: "utf8", timeout: 30_000 });
  const names = run(["network", "ls", "-q", "--filter", `label=${STEP_NETWORK_LABEL}=1`]).stdout.split("\n").filter(Boolean);
  for (const id of names) {
    const info = run(["network", "inspect", id, "--format", `{{.Created.Unix}}|{{range $k, $v := .Containers}}{{$v.Name}},{{end}}`]).stdout.trim();
    const [created, members] = info.split("|");
    if (!created || Date.now() / 1000 - Number(created) < 3600) continue;
    const names2 = (members ?? "").split(",").filter(Boolean);
    if (names2.some((m) => !m.startsWith(process.env.FOLDRUN_EGRESS_RELAY || "foldrun-egress-relay"))) continue;
    for (const m of names2) run(["network", "disconnect", "-f", id, m]);
    run(["network", "rm", id]);
  }
}

/** This step's own network (FOL-215): internal (no route out), its gateway
 *  isolated (no address of the host on it, so nothing listening on the host
 *  answers), nothing else on it but the egress relay under the proxy's name —
 *  the k8s tier's "the proxy and nothing else", with no other step reachable
 *  either. Made for the step, removed after it. Throws rather than fall back. */
export function stepNetwork(door: { host: string; port: number }, image: string, runId: string | undefined): { name: string; remove: () => void } {
  assertIsolatingEngine();
  sweepStepNetworks();
  const run = (args: string[]) => spawnSync(/*turbopackIgnore: true*/ cli(), args, { encoding: "utf8", timeout: 60_000 });
  const relayId = ensureEgressRelay(door, image);
  const name = `foldrun-step-${crypto.randomBytes(6).toString("hex")}`;
  const made = run([
    "network", "create", "--internal",
    "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated",
    // Both families: a daemon that turns IPv6 on for new bridges would
    // otherwise leave the host an address on the step's network (Codex).
    "-o", "com.docker.network.bridge.gateway_mode_ipv6=isolated",
    "--ipv6=false",
    "--label", `${STEP_NETWORK_LABEL}=1`,
    ...(runId ? ["--label", `${RUN_LABEL}=${runId}`] : []),
    name,
  ]);
  const remove = () => {
    run(["network", "disconnect", "-f", name, relayId]);
    run(["network", "rm", name]);
  };
  if (made.status !== 0) throw new Error(`could not make this agent's network: ${(made.stderr || "").trim().slice(0, 300)} — an isolated gateway needs Docker 28 or later; out of addresses means Docker's default-address-pools are used up`);
  try {
    const shape = run(["network", "inspect", name, "--format", `{{.Internal}}|{{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}|{{.EnableIPv6}}|{{index .Options "com.docker.network.bridge.gateway_mode_ipv6"}}`]).stdout.trim();
    if (!/^true\|isolated\|(false|true\|isolated)/.test(shape) || (shape.split("|")[2] === "true" && shape.split("|")[3] !== "isolated")) throw new Error(`this agent's network ${name} is not internal with an isolated gateway (${shape || "unreadable"})`);
    const joined = run(["network", "connect", "--alias", door.host, name, relayId]);
    if (joined.status !== 0) throw new Error(`could not join the egress relay to ${name}: ${(joined.stderr || "").trim().slice(0, 300)}`);
    const members = run(["network", "inspect", name, "--format", "{{range $k, $v := .Containers}}{{$k}} {{end}}"]).stdout;
    if (!members.includes(relayId)) throw new Error(`the egress relay is not on ${name}`);
  } catch (err) {
    remove();
    throw err;
  }
  return { name, remove };
}

// The cores the container engine can hand out, asked once. `--cpus` above it
// is refused outright ("range of CPUs is from 0.01 to N"), so a heavy step
// on a two-core server would fail before it began. The engine may be a VM
// (Docker Desktop) with fewer cores than this machine, which is why it is
// asked rather than read from os; podman answers a different template, and
// an engine that does not answer falls back to this machine's count.
let engineCpuCount: number | null = null;
function engineCpus(): number {
  if (engineCpuCount !== null) return engineCpuCount;
  const out = spawnSync(/*turbopackIgnore: true*/ cli(), ["info", "--format", "{{.NCPU}}"], { encoding: "utf8", timeout: 10_000 });
  const n = Number((out.stdout ?? "").trim());
  engineCpuCount = Number.isInteger(n) && n > 0 ? n : os.availableParallelism();
  return engineCpuCount;
}

/**
 * A memory figure Docker will accept: the mirror of k8sMemory.
 *
 * Docker reads b/k/m/g (binary) and refuses Kubernetes' Mi and Gi outright
 * ("invalid suffix: 'mi'", Docker 29). The class defaults for small and
 * heavy are Kubernetes quantities (1Gi, 8Gi), and `compute: memory` is
 * normalised to Mi, so before 26 Oct 2026 every small and heavy step failed
 * to start on the docker executor; only large's `2g` worked. Binary suffixes
 * become whole bytes (1.5Gi has no Docker spelling), Docker's own pass
 * through, and anything else is handed over for Docker's error to name.
 */
export function dockerMemory(value: string): string {
  const s = String(value).trim();
  // Lowercase only: case decides, as in k8sMemory — `1G` is Kubernetes'
  // decimal gigabyte, and Docker would read it as binary.
  if (/^\d+(\.\d+)?[bkmg]?$/.test(s)) return s;
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)$/.exec(s);
  if (!m) return s;
  const pow: Record<string, number> = { Ki: 1, Mi: 2, Gi: 3, Ti: 4 };
  const dec: Record<string, number> = { K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  const bytes = m[2] in pow ? Number(m[1]) * 1024 ** pow[m[2]] : Number(m[1]) * dec[m[2]];
  return String(Math.round(bytes));
}

/** The `--cpus` a step's container gets: its class's billed cores, no more
 *  than the engine has. Null when the figure is not a number, so the flag is
 *  left off rather than failing the step on an install's typo. */
export function dockerCpus(cpus: string, available: number = engineCpus()): string | null {
  const n = Number(cpus);
  if (!Number.isFinite(n) || n <= 0) return null;
  return String(Math.min(n, available));
}

/** The cores a step's sandbox actually holds, for its record (the bill and
 *  the compute in use): the asked-for figure, except on the docker
 *  executor, which lowers --cpus to what the engine has (dockerCpus). Until
 *  26 Oct 2026 the record said heavy's 4 on a two-core machine that gave 2. */
export function heldCores(cpus: string, isolation: string | undefined, available?: number): number {
  const asked = Number(cpus) || 2;
  if (isolation !== "container") return asked;
  const given = Number(available === undefined ? dockerCpus(cpus) : dockerCpus(cpus, available));
  return Number.isFinite(given) && given > 0 ? given : asked;
}

/** Old project and agent scripts directories are excluded when staging a step.
 * Helpers nested in skills/ and programs inside tools/ are ordinary files. */
export function retiredScriptPath(rel: string): boolean {
  return /^(?:agents\/[^/]+\/|library\/)?scripts(?:\/|$)/.test(rel);
}

export function stageLibrary(source: string, destination: string): void {
  fs.cpSync(source, destination, { recursive: true, filter: file => !retiredScriptPath(path.relative(source, file)) });
}

/** FOL-668: lay out exactly the pinned files, with their recorded times, and nothing else. */
export function stagePinned(files: { path: string; bytes: Buffer; mtimeMs: number }[], wsIn: string, libIn: string): void {
  fs.mkdirSync(wsIn, { recursive: true });
  fs.mkdirSync(libIn, { recursive: true });
  for (const f of files) {
    // Every pinned path is the workspace's (the manifest reads only the project); /library is left empty.
    const base = wsIn;
    const rel = f.path;
    if (retiredScriptPath(rel)) throw new Error(`retired scripts path in pinned inputs: ${rel}`);
    const abs = path.resolve(base, rel);
    if (!rel || path.isAbsolute(rel) || !abs.startsWith(base + path.sep)) throw new Error(`a pinned path leaves its folder: ${f.path}`);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.bytes, { flag: "wx" });
    const t = new Date(f.mtimeMs);
    fs.utimesSync(abs, t, t);
  }
}

export interface RunInContainerArgs {
  workspaceRoot: string;
  /** FOL-668: a reuse: step is given these files and nothing else of the workspace or library — the bytes its
   *  key was made from. No gallery, no test overlay, nothing applied back. */
  pinned?: { path: string; bytes: Buffer; mtimeMs: number }[];
  /** The flow line's `inputs:`, project-relative paths or globs (`[]` is
   *  `none`): large files of storage/ it does not name are not staged
   *  (step-storage.ts). Absent: the whole of storage/ is. */
  storageInputs?: string[];
  /** A snapshot run (Part B3): the folder a person sent, by id, for this
   *  step to work on. Only an executor that says it can (`supportsSnapshot`
   *  on its IsolatedStepRunner) is ever given one: it stages the folder at
   *  agents/<name>/snapshot/, takes back only that agent's outputs/, and
   *  leaves the patch there as outputs/snapshot.patch. FOL-496: the executor
   *  archives that outputs/ itself, for this run, under the agent's name,
   *  before the sandbox is let go — never via the project's shared
   *  agents/<name>/outputs/. */
  snapshot?: { id: string };
  /** FOL-163: the run's inputs, for the step its task reaches — staged at
   *  <agentRel>/inputs/ after the workspace copy, never copied back. */
  inputs?: { runId: string; files: RunInputFile[] };
  /** A person approved this step before it ran: configuration and code it
   *  changed are kept, not refused (copy-back.ts, FOL-96). */
  configWrites?: boolean;
  libraryRoot: string;
  /** The platform's gallery, staged under /library BEFORE the account library so the account's copies win. */
  galleryRoot?: string;
  /** The account this step belongs to — the key for its dependency cache.
   *  Optional so an embedder that has no tenancy simply gets no cache. */
  tenant?: string;
  input: ContainerStepInput;
  /** Secret + provider env — crosses as an env file, never argv. */
  env: Record<string, string>;
  /** The step's network (network.ts), for an executor that can wall the
   *  sandbox in itself: the k8s tier labels a filtered pod so its policy
   *  admits the proxy and DNS alone. `enforced` false is report-only. */
  network?: {
    level: NetworkLevel;
    enforced: boolean;
    /** The lease's forward-proxy URL, as the runner was handed it — the
     *  trusted address to wall the sandbox to (the step's env is not: a
     *  declared secret may shadow HTTPS_PROXY). */
    proxy?: string | null;
    /** FOL-695: the run was started with its own hosts — the sandbox is
     *  walled to the proxy whatever its level, and a resumed one that is not
     *  is stopped, never run on. */
    held?: true;
    /** secret.before / network.before guard the agent (platform-hooks.ts):
     *  the sandbox is walled to the proxy whatever its level, so every site
     *  it reaches is one the proxy asked network.before about. */
    guarded?: true;
  };
  emit: (type: "text" | "tool" | "info" | "error", text: string, extra?: EventExtra) => void;
  /** The run this step belongs to. Stamped on the sandbox as a label so a
   *  person stopping the run can reach the thing actually burning money —
   *  without it, "stop" could only mean "stop after this step", and a
   *  browser step has fifteen minutes left to spend. */
  runId?: string;
  /** Whether a person has stopped the run, read from the record. A step that
   *  waits for room before its sandbox exists asks this, since there is no
   *  sandbox yet for the stop to destroy. */
  stopRequested?: () => boolean;
  /** Whether the step's drive was superseded (the claim fence): another
   *  worker took the run over and re-attached to this sandbox. The executor
   *  lets go of it as on a detach: no copy-back, no stored outputs, nothing
   *  deleted; the new driver finishes the step. */
  superseded?: () => boolean;
  /** Why the drive was superseded, once it was: "takeover", another driver
   *  holds the run and may re-attach to this sandbox (let it go); "ended",
   *  the run was ended elsewhere and nobody takes the sandbox over (destroy
   *  it, copying nothing back). Null while it was not. */
  supersededBy?: () => "takeover" | "ended" | null;
  /** A fenced save now, for an executor about to do something unfenced (a
   *  copy-back): true while the drive still holds the run; false, and the
   *  drive is superseded from then on. A drive whose claim went stale says
   *  nothing until it saves, and a step may end without an event. */
  stillDriving?: () => boolean;
  /** The reservation class — which limits this step's sandbox holds. */
  size?: "small" | "large" | "heavy";
  /** The sandbox's effective compute limits. Absent: use the executor's defaults. */
  limits?: StepLimits;
  /** Re-attach to a sandbox a previous driver started, instead of creating
   *  one: its handle, and how many output lines that driver had applied.
   *  The executor replays nothing before `consumed`, and reads the step's
   *  files back from the sandbox's own copy-in snapshot. */
  /** `cursor`: what `consumed` counts — "seq" the driver's line numbers (FOL-717), "line" or unsaid the log's lines. */
  resume?: { ref: string; consumed: number; cursor?: "line" | "seq"; diskGiB?: number } | null;
  /** A configuration error that prevents starting a replacement sandbox. */
  startProblem?: string;
  /** Called by an executor that can be resumed: when its sandbox exists
   *  (consumed 0), and before each output line it applies. The runner
   *  records these on the step, so the next driver knows where to attach. */
  checkpoint?: (ref: string, consumed: number, cursor?: "line" | "seq") => void;
  /** The wait for room (27 Oct 2026), for an executor with a room gate.
   *  `since`: when this step first found none, carried across re-drives —
   *  its place in line. `waiting` is called when it finds none (and again
   *  when the reason changes); `mayDefer` says whether, instead of waiting
   *  on, it may answer `deferred` so its run goes back to the queue. */
  room?: {
    since: string | null;
    /** `${runId}#${step}` — breaks a tie between two equal ages. */
    key?: string;
    waiting: (why: string, level?: RoomLevel) => void;
    mayDefer: () => boolean;
    /** Its sandbox exists and waits for a machine (StepRecord.placementWait):
     *  called when the cluster says so, again when what is known changes,
     *  and with null once it is placed. Optional: an executor with no such
     *  wait never calls it. */
    placing?: (kind: PlacementKind | null) => void;
  };
  /** A test run: where state/ and storage/ changes go instead of the
   *  workspace, and who to tell about each. See test-mode.ts. */
  divert?: WriteDivert;
  /** What the host handed back into this sandbox mid-step (StepRecord.
   *  handedBack), read at copy-out — kept on the host, never read back from
   *  the sandbox alone (FOL-96). */
  handedBack?: () => Record<string, string | string[]> | undefined;
  /** The run is a test run. An isolated executor labels the sandbox so the
   *  cluster can cut its network down to the egress proxy: a script tool
   *  calls the network directly, not through the proxy where the test-mode
   *  policy lives, so without this a test run's script could still send. */
  test?: boolean;
}

/** What a test run does with a write it must not apply. */
export interface WriteDivert {
  /** The directory the diverted files are written under, by their
   *  workspace-relative path: runs/<id>/test-writes/. */
  to: string;
  note: (rel: string, summary: string) => void;
}

/**
 * What crosses into the container as its environment, and how.
 *
 * It crosses as a file the agent's shell sources after the drop (env.sh,
 * FOL-130); until then it was a docker --env-file, one `KEY=value` per
 * line, which cannot carry a newline — and what a step sees stays the shape
 * that file set. @file secrets are multi-line by nature (a PEM key, a cert), so
 * they are staged as files NOW, into the copied-in workspace, and the env
 * carries the container path — the one place a path is stable across the
 * boundary. A plain secret whose value happens to hold a newline gets the
 * same treatment, and the trace says so: it used to be dropped from the
 * env file without a word, and the step failed later, elsewhere, on a
 * variable that read as unset. Everything else goes through the env file.
 */
export function stageContainerEnv(
  env: Record<string, string>,
  wsIn: string,
  agentRel: string,
  emit: (type: "info" | "error", text: string) => void,
): Record<string, string> {
  const containerEnv: Record<string, string> = {};
  const stage = (k: string, content: string) => {
    const rel = path.join(agentRel, ".secret-files", k.toLowerCase());
    const abs = path.join(wsIn, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, content, { mode: 0o600 });
    return `/workspace/${rel.replaceAll("\\", "/")}`;
  };
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string") continue;
    if (isFileValue(v)) {
      containerEnv[k] = stage(k, fileContent(v));
    } else if (/[\r\n]/.test(v)) {
      containerEnv[k] = stage(k, v);
      emit(
        "info",
        `${k} holds a line break and cannot cross as an environment variable — ` +
          `passed as a file instead; $${k} is its path in the sandbox`,
      );
    } else {
      containerEnv[k] = v;
    }
  }
  return containerEnv;
}

/** The limits a size class reserves. Large is the install's configured
 *  limits unchanged, so existing installs bill and behave identically;
 *  small defaults to a quarter-ish slice and is env-tunable. */
/**
 * A memory figure Kubernetes will accept.
 *
 * `sizeLimits` speaks Docker, because that is who asked first: `--memory 2g`.
 * Kubernetes wants a quantity — `2Gi` — and rejects the lowercase form with
 * "quantities must match the regular expression", which names neither the
 * field nor the value. The default size returns `2g`, so every default-size
 * step failed to create a pod on any install that had not overridden
 * FOLDRUN_RUNNER_MEMORY. These manifests do override it, which is why this
 * survived: it broke for self-hosters and for nobody testing here.
 *
 * Docker's suffixes are binary, so `g` is `Gi` and not `G`. A value that is
 * already a Kubernetes quantity passes through, and an unrecognised one is
 * handed over unchanged so the cluster's own error is the one you read.
 *
 * Case decides, because one suffix is ambiguous: `k` is a legal Kubernetes
 * decimal suffix AND Docker's kibibytes. Everything this is given comes from
 * sizeLimits, which speaks Docker, so lowercase is read as Docker's — the
 * difference is 2.4% on a memory limit and the alternative is silently
 * misreading the default.
 */
export function k8sMemory(value: string): string {
  const s = String(value).trim();
  if (/^\d+(\.\d+)?(Ki|Mi|Gi|Ti|Pi|[KMGTP])?$/.test(s)) return s;
  const m = s.match(/^(\d+(?:\.\d+)?)([bkmgt])$/);
  if (!m) return s;
  return `${m[1]}${{ b: "", k: "Ki", m: "Mi", g: "Gi", t: "Ti" }[m[2]]}`;
}

// Keep sandbox presets available here for existing executor callers.
export { sizeLimits, resolveResources, classDisk, type StepLimits } from "./step-limits.ts";
import { resolveResources, type StepLimits } from "./step-limits.ts";

/** A memory figure in GiB, for the step's reservation record. */
export function memoryGiB(memory: string): number {
  const mi = anyMemoryMi(memory);
  return Number.isFinite(mi) ? mi / 1024 : 2;
}

/** The label both executors stamp, so one name means one thing. */
export const RUN_LABEL = "foldrun-run-id";

/**
 * Destroy any sandbox still running for this run. Best effort by design:
 * the step may have finished a moment ago, the daemon may be unreachable,
 * and neither is a reason to refuse to stop a run. Returns how many it
 * removed, which is what the trace reports.
 */
export function killRunSandboxes(runId: string): number {
  const ids = spawnSync(/*turbopackIgnore: true*/ cli(), ["ps", "-aq", "--filter", `label=${RUN_LABEL}=${runId}`], {
    encoding: "utf8",
  });
  const list = (ids.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const id of list) spawnSync(/*turbopackIgnore: true*/ cli(), ["rm", "-f", id], { stdio: "ignore" });
  return list.length;
}

export async function runStepInContainer(args: RunInContainerArgs): Promise<ContainerStepOutcome> {
  const { tag, log } = ensureRunnerImage();
  for (const line of log) args.emit("info", line);

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-"));
  let containerId = "";
  let stepNet: { name: string; remove: () => void } | null = null;
  // The revisions this step starts from (FOL-126 fixes): taken before the
  // folder is copied, held until the copy-back is done.
  let pinned: Awaited<ReturnType<typeof pinRunBase>> = null;
  try {
    pinned = args.tenant ? await pinRunBase(args.tenant, path.basename(args.workspaceRoot), `${args.runId ?? "step"}:${crypto.randomBytes(4).toString("hex")}`) : null;
    // Stage the workspace copy minus what the platform owns — the vault,
    // hook state, run history. The container gets the trust boundary, not
    // the bookkeeping. One definition of "platform-owned" for this filter,
    // the k8s executor's, and deploys: store.ts#isPlatformPath.
    const wsIn = path.join(staging, "workspace");
    const libIn = path.join(staging, "library");
    const leftOut = storageLeftOut(args.workspaceRoot, args.pinned ? undefined : args.storageInputs);
    if (leftOut.paths.size) args.emit("info", leftOutLine(leftOut));
    if (args.pinned) stagePinned(args.pinned, wsIn, libIn);
    else fs.cpSync(args.workspaceRoot, wsIn, {
      recursive: true,
      // Times too: a verify that asks "was this written in the last hour?"
      // is asking about the step, and a copy stamped "now" answers yes for a
      // file untouched since last week (see mtimeManifest).
      preserveTimestamps: true,
      filter: (src) => {
        const rel = path.relative(args.workspaceRoot, src);
        return !isPlatformPath(rel) && !retiredScriptPath(rel) && !leftOut.paths.has(rel.split(path.sep).join("/"));
      },
    });
    // A test run: what its earlier steps wrote, over the real files (the
    // copy is the baseline too, so only this step's own writes come back).
    if (args.divert) {
      const laid = overlayTestWrites(wsIn, args.divert.to, storageLeftOut(args.divert.to, args.pinned ? undefined : args.storageInputs).paths);
      if (laid.length) args.emit("info", `test: this agent sees ${laid.length} file${laid.length === 1 ? "" : "s"} earlier agents of this run wrote`);
    }
    // The run's inputs (FOL-163), at <agentRel>/inputs/ — after the copy and
    // the test overlay, so the copy is their baseline too and a folder of
    // that name in the workspace never mixes in.
    if (args.inputs?.files.length) {
      if (!args.tenant) throw new Error("an agent with inputs needs its organization");
      const inputsDir = path.join(wsIn, args.input.agentRel, INPUTS_DIR);
      const staged = await stageRunInputs(args.tenant, path.basename(args.workspaceRoot), args.inputs.runId, args.inputs.files, inputsDir);
      args.emit("info", stagedLine(staged.files, staged.bytes));
      // `<file>.txt` beside the media ones, when the platform extracts text:
      // best effort, bounded, never a reason the step does not start.
      if (platform.extractText) {
        await textBesideInputs({
          tenant: args.tenant,
          workspace: path.basename(args.workspaceRoot),
          runId: args.inputs.runId,
          files: args.inputs.files,
          dir: inputsDir,
          extract: (ask) => platform.extractText!(ask),
          emit: (line) => args.emit("info", line),
        });
      }
    }
    if (!args.pinned) {
      if (args.galleryRoot && fs.existsSync(args.galleryRoot)) stageLibrary(args.galleryRoot, libIn);
      if (fs.existsSync(args.libraryRoot)) stageLibrary(args.libraryRoot, libIn);
      else fs.mkdirSync(libIn, { recursive: true });
    }

    const jobIn = path.join(staging, "job");
    fs.mkdirSync(jobIn);
    fs.writeFileSync(path.join(jobIn, "input.json"), JSON.stringify(args.input, null, 2));
    // The account's snapshot key, for root's start-up alone (rootStartSh
    // moves it out of the agent's reach before the drop) — FOL-129.
    const snapKey = aptSnapshotKey(args.tenant);
    if (snapKey) fs.writeFileSync(path.join(jobIn, "snapshot.key"), snapKey, { mode: 0o600 });

    const containerEnv = stageContainerEnv(args.env, wsIn, args.input.agentRel, args.emit);

    // Files in the job folder, not the container's environment (FOL-130): a
    // docker --env-file is PID 1's environment, so a secret named LD_PRELOAD
    // reached the root shell before its first line. The agent's shell sources
    // env.sh after the drop; root's start-up reads only the proxy's lines.
    fs.writeFileSync(path.join(jobIn, "env.sh"), stepEnvShell(containerEnv), { mode: 0o600 });
    fs.writeFileSync(path.join(jobIn, "root-env.sh"), rootEnvShell(containerEnv), { mode: 0o600 });

    const lim = args.limits ?? resolveResources(args.size);
    const cpus = dockerCpus(lim.cpus);
    const flags = [
      "--security-opt", "no-new-privileges",
      ...(args.runId ? ["--label", `${RUN_LABEL}=${args.runId}`] : []),
      // Everything dropped except what the entrypoint's chown-and-drop
      // needs; the exec to the agent user sheds these three too.
      "--cap-drop", "ALL",
      "--cap-add", "CHOWN", "--cap-add", "SETUID", "--cap-add", "SETGID",
      "--pids-limit", "512",
      // Memory is a hard ceiling (not compressible — an OOM protects the host).
      // CPU is capped at the class's billed cores, matching the k8s path
      // (since 26 Oct 2026): a step runs on what it pays for and cannot take
      // the whole machine from the steps beside it.
      "--memory", dockerMemory(lim.memory),
      ...(cpus ? ["--cpus", cpus] : []),
    ];
    // gVisor (or kata) where the host has it: one env var, because the flag
    // is the same docker invocation everywhere else.
    if (process.env.FOLDRUN_RUNNER_RUNTIME) {
      flags.push("--runtime", process.env.FOLDRUN_RUNNER_RUNTIME);
    }
    // The network (FOL-215). A step held to its list (trusted or none, the
    // list enforced) gets a network of its own whose only way out is the
    // egress relay — what the k8s tier's network policy does for its pod —
    // and it does not start when that cannot be made. Report-only and open
    // steps keep the bridge, as the k8s tier leaves those pods unwalled.
    const walled = args.network && args.network.level !== "open" && args.network.enforced;
    if (walled) {
      if (process.env.FOLDRUN_RUNNER_NETWORK) {
        throw new Error(`this agent is held to its network list, and FOLDRUN_RUNNER_NETWORK (${process.env.FOLDRUN_RUNNER_NETWORK}) is a network foldrun cannot check is walled in: unset it, and each such agent gets its own network with the egress proxy as its only way out`);
      }
      const door = egressDoorOf(args.network!.proxy);
      if ("why" in door) throw new Error(`this agent is held to its network list and its container cannot be walled in: ${door.why}`);
      const net = stepNetwork(door, tag, args.runId);
      stepNet = net;
      flags.push("--network", net.name);
    } else if (process.env.FOLDRUN_RUNNER_NETWORK) {
      flags.push("--network", process.env.FOLDRUN_RUNNER_NETWORK, "--add-host", "host.docker.internal:host-gateway");
    } else {
      // A name for the host, so the egress proxy the platform runs is reachable
      // from inside a step as host.docker.internal on Linux as it already is on
      // Docker Desktop. The run bridge has inter-container traffic off.
      flags.push("--network", ensureRunNetwork(), "--add-host", "host.docker.internal:host-gateway");
    }

    // The dependency cache: this tenant's built venvs and npm prefixes, in a
    // per-tenant Docker named volume mounted where prepareRuntime already looks.
    // Not a host path — the daemon on the far end of the socket cannot resolve
    // the platform's FOLDRUN_DATA (runtimeCacheMount explains).
    const cacheMount = runtimeCacheMount(args.tenant);
    if (cacheMount) {
      // Create the volume WITH labels first: `docker create -v` auto-creates it
      // but cannot label it, and an unlabelled volume is unfindable and
      // unprunable later. Idempotent — a no-op when it already exists. The
      // segment is the one runtimeCacheMount already validated, so the
      // assertions below cannot fire when cacheMount is non-null.
      const seg = safeTenantSegment(args.tenant!)!;
      const vol = spawnSync(/*turbopackIgnore: true*/ cli(), [
        "volume", "create",
        "--label", "foldrun.io/kind=runtime-cache",
        "--label", `foldrun.io/tenant=${seg}`,
        cacheMount.source,
      ], { encoding: "utf8" });
      if (vol.status !== 0) throw new Error(`docker volume create failed:\n${vol.stderr}`);
      flags.push("-v", `${cacheMount.source}:${cacheMount.target}`);
    }

    // The rent clock starts here: staging the workspace is host work, but
    // from `create` to `rm` the sandbox is a resource the platform pays for.
    const t0 = Date.now();
    const create = spawnSync(/*turbopackIgnore: true*/ cli(), ["create", ...flags, tag], { encoding: "utf8" });
    if (create.status !== 0) throw new Error(`container create failed:\n${create.stderr}`);
    containerId = create.stdout.trim();
    const sandboxMs = Date.now() - t0;
    // Docker's phases are measured from create, its rent clock.
    const phases: StartupPhases = { ready: sandboxMs };

    const cp = (from: string, to: string) => {
      const out = spawnSync(/*turbopackIgnore: true*/ cli(), ["cp", from, to], { encoding: "utf8" });
      if (out.status !== 0) throw new Error(`docker cp failed:\n${out.stderr}`);
    };
    cp(`${wsIn}/.`, `${containerId}:/workspace`);
    cp(`${libIn}/.`, `${containerId}:/library`);
    cp(`${jobIn}/input.json`, `${containerId}:/opt/runner/job/input.json`);
    cp(`${jobIn}/env.sh`, `${containerId}:${STEP_ENV_FILE}`);
    cp(`${jobIn}/root-env.sh`, `${containerId}:${ROOT_ENV_FILE}`);
    if (snapKey) cp(`${jobIn}/snapshot.key`, `${containerId}:${SNAPSHOT_KEY_FILE}`);
    phases.files = Date.now() - t0;

    // Start attached and read the driver's JSONL. The step timeout gets a
    // backstop out here — a wedged container is killed, not waited on.
    let firstOutputAt: number | null = null;
    // A stop that came while the sandbox was being staged: nothing has run yet, and nothing starts (Codex r1).
    let stoppedEarly = false;
    try {
      stoppedEarly = args.stopRequested?.() === true;
    } catch {
      // an unreadable record is not a stop
    }
    if (stoppedEarly) {
      args.emit("error", "stopped before the sandbox started — nothing ran");
      return { status: "failed", result: null, costUsd: 0, usage: null, timing: { sandboxMs: Date.now() - t0, firstOutputMs: null, totalMs: Date.now() - t0 } } as ContainerStepOutcome;
    }
    const outcome = await new Promise<ContainerStepOutcome>((resolve) => {
      const child = spawn(/*turbopackIgnore: true*/ cli(), ["start", "-a", containerId], { stdio: ["ignore", "pipe", "pipe"] });
      let done: ContainerStepOutcome | null = null;
      let buffer = "";
      // Only when the step set a `timeout:` — no platform default. A step
      // that names no limit runs until it finishes.
      // Room for the paid waiting the step has left: its waits stop its timeout: clock (FOL-654).
      const backstopMs = args.input.timeoutSec ? (args.input.timeoutSec + stepWaitAllowanceSec(args.input) + 60) * 1000 : null;
      const backstop = backstopMs
        ? setLongTimeout(() => {
            args.emit("error", `container exceeded its ${Math.round(backstopMs / 1000)}s backstop — killed`);
            spawnSync(/*turbopackIgnore: true*/ cli(), ["kill", containerId], { stdio: "ignore" });
          }, backstopMs)
        : null;

      let cutDone = false;
      const declaredForDisplay = displayDeclaredOf(args.input);
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl < 0) break;
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const marked = parseDriverMark(line);
          if (marked) {
            phases[marked.name] ??= Math.max(0, marked.at - t0);
            continue;
          }
          const parsed = parseDriverLine(line, declaredForDisplay);
          if (!parsed) {
            if (line.trim().startsWith('{"e":"done"')) cutDone = true;
            continue;
          }
          firstOutputAt ??= Date.now();
          if (parsed.e === "event") {
            const { e: _e, type, text, ...extra } = parsed;
            args.emit(type, text, extra);
          }
          else done = parsed;
        }
      });
      let stderrTail = "";
      child.stderr.on("data", (c: Buffer) => {
        stderrTail = (stderrTail + c.toString()).slice(-2000);
      });
      child.on("close", () => {
        backstop?.clear();
        // The last line may have lost only its newline (FOL-374, Codex).
        if (!done && buffer.trim()) {
          const last = parseDriverLine(buffer);
          if (last?.e === "done") done = last;
          else if (buffer.trim().startsWith('{"e":"done"')) cutDone = true;
        }
        // The driver now waits for its last line to drain (finishWith), so a
        // cut one here is rare; it is named rather than read from the
        // container's done.json (a copy-out the platform's k8s path does
        // bounded; kept out of the Docker path, FOL-374).
        if (!done && cutDone) args.emit("error", "the agent's result line was cut off in the log");
        if (!done && stderrTail.trim()) args.emit("error", stderrTail.trim().slice(0, 1000));
        resolve(done ?? { status: "failed", result: null, costUsd: null });
      });
      child.on("error", (err) => {
        backstop?.clear();
        args.emit("error", err.message);
        resolve({ status: "failed", result: null, costUsd: null });
      });
    });

    // What came out, through the filter. On failure too: a failed step's
    // partial outputs are usually the interesting ones.
    const wsOut = path.join(staging, "out");
    fs.mkdirSync(wsOut);
    const back = spawnSync(/*turbopackIgnore: true*/ cli(), ["cp", `${containerId}:/workspace/.`, wsOut], { encoding: "utf8" });
    let applied: string[] = [];
    const refused: RefusedPath[] = [];
    const kept: RefusedPath[] = [];
    // FOL-668: a pinned step writes nothing back. Whether it changed anything only decides whether its answer is kept.
    let pinnedChanged: boolean | undefined;
    if (args.pinned) {
      pinnedChanged = back.status !== 0 || pinnedTreeChanged(wsIn, wsOut);
      if (pinnedChanged) args.emit("info", "reuse: the agent changed its files or they could not be read back — nothing was applied, and its answer is not kept");
    } else if (back.status === 0) {
      applied = applyContainerChanges(args.workspaceRoot, wsOut, wsIn, (m) => args.emit("error", m), args.divert, {
        onScratch: (m) => args.emit("info", m),
        handedBack: args.handedBack?.(),
        onRefused: (r) => refused.push(r),
        allowConfig: args.configWrites === true,
        onKept: (r) => kept.push(r),
        revision: args.tenant ? { tenant: args.tenant, runId: args.runId, step: containerId, base: pinned?.base ?? null } : undefined,
        // Staged inputs stay in the sandbox, whatever the step did there (FOL-163).
        ...(args.inputs?.files.length ? { drop: `${args.input.agentRel}/${INPUTS_DIR}/` } : {}),
      });
      if (refused.length) args.emit("info", refusedLine(refused));
      if (kept.length) args.emit("info", keptLine(kept));
    } else {
      args.emit("error", `copy-out failed — the agent's file changes were lost:\n${back.stderr.slice(0, 500)}`);
    }

    // Timed after the copy-out, because the container is still alive for it:
    // what gets billed is the sandbox's whole life, not the model's turn.
    const timing: StepTiming = {
      sandboxMs,
      firstOutputMs: firstOutputAt === null ? null : firstOutputAt - t0 - sandboxMs,
      totalMs: Date.now() - t0,
      phases,
      origin: t0,
    };
    args.emit("info", timingLine(timing));
    return { ...outcome, timing, applied, ...(refused.length ? { refused } : {}), ...(pinnedChanged !== undefined ? { pinnedChanged } : {}) };
  } finally {
    if (containerId) spawnSync(/*turbopackIgnore: true*/ cli(), ["rm", "-f", containerId], { stdio: "ignore" });
    stepNet?.remove();
    fs.rmSync(staging, { recursive: true, force: true });
    await pinned?.release();
  }
}
