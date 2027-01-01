// The model loop, extracted to run in two places: the server process (the
// classic path) and the runner container's driver (the isolated path). One
// implementation, because the moment these fork, the sandboxed path becomes
// the less-tested one — backwards from its whole purpose.
//
// Everything here takes values, not stores: the caller resolves secrets,
// assembles the system prompt and builds MCP servers, then hands this the
// results. That is what lets the same function run somewhere the vault, the
// library and the account do not exist.

import { MAX_TIMER_MS, setLongTimeout } from "./long-timeout.ts";
import { opsError } from "./ops-log.ts";
import { judgeVerdict, JUDGE_VERDICT_INSTRUCTION } from "./judge-verdict.ts";
import { asProcesses, PortableHooks, pluginServer, type PluginServer, STOP_CONTINUES_MAX, completedProfile, toolProfile, type PortableEvent, type PortableHook, type PortableResult } from "./portable-hooks.ts";
import { hookEnv, runHook, runToolCallHooks, matchesTool, hookLine, resolveHooks, hookMayAsk, ASK_REASON_MAX, START_ASKS_MAX, type HookDef, type HookEvent, type HookRecord, type StartAsk } from "./hooks.ts";
import fs from "node:fs";
import { openPlain } from "./safe-open.ts";
import os from "node:os";
import type { UseSlots } from "./limits.ts";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { engineToolsWithCompanions, SEARCH_NAME } from "./tool-search.ts";
import { supportsToolReferences } from "./model-supply.ts";
import { foldrunQuery, type Engine } from "./engine-loop.ts";
import type { HookInput, McpServerConfig, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { CAPTURE_CAP, type Effort, type ModelCall } from "./store.ts";
import { costOf, type TokenPrice } from "./catalog.ts";
import { modelSpend, type ClosingTotals, type ModelSpend, type SeenCall } from "./model-spend.ts";
import type { TestEffect } from "./test-mode.ts";
import type { OperatorEvent, PersonWaits } from "./operator.ts";
import { notApprovedReason, type Approver } from "./hook-ask.ts";
import { spawn } from "node:child_process";
import { checkPaths, checkBashInput, isFilesystemTool, linkWorkspace, workspaceLinkEnv, resolveAgentPath, isWithin } from "./confine.ts";
import { DELEGATE_TOOLS, delegateToolName, subagentGuard, toAgentDefinitions, type SubagentSpec } from "./subagents.ts";
import { endShell, hostBash, hostSafeEnv, loginShellArgs, shellSpawn } from "./host-env.ts";
import { sandboxShape, sdkLimitEnv, stepCommandLimits } from "./command-limits.ts";
import { startStepWatchdogThread } from "./step-watchdog.ts";
import { validateSchema, describeSchemaErrors, looksLikeSchema } from "./json-schema.ts";
import { CallCounter, callKeysFor, REFUSALS_BEFORE_STOP, type Limits } from "./limits.ts";
import { classifyCall, podAt, readPodEvents, type BrowserPodOutcome, type CallKind, type ClassifyContext } from "./browser-pod.ts";
import { toolGrants } from "./mcp-specs.ts";
import { canRunCommand } from "./tool-names.ts";
import { toolTitle, validDisplay } from "./tool-titles.ts";

/** The most memory files one call may change while memory.before hooks are on: each is asked about, in turn. */
const MEMORY_EDITS_ASKED = 20;

export interface ExecUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** The four counts from one SDK usage object (snake_case, as the API
 *  reports it). The API counts fresh input apart from the cache's; here
 *  `inputTokens` is all of it, as it always was on the record, and the
 *  cache fields say how much of that the cache served or stored. */
export function usageFromSdk(u: Record<string, number | undefined>): ExecUsage {
  return {
    inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

export interface ExecOutcome {
  status: "completed" | "failed";
  /** The step's shell `verify:` said the whole run must end, and why
   *  (VerifyVerdict.failRun). Only ever beside `failed`. */
  failRun?: string;
  result: string | null;
  /** The LAST text block, which is the model's answer. `result` is every
   *  block joined, and the first of those is usually narration before a tool
   *  call — so anything wanting "what did this conclude" must read this. */
  conclusion: string | null;
  /** The JSON an `output: json` step returned — parsed, so the next step
   *  gets the value and not a re-extraction of it from prose. Undefined for
   *  a step that declared no output shape. */
  data?: unknown;
  costUsd: number | null;
  /** Token counts off the SDK's result message. costUsd is priced from
   *  Anthropic's table, which is wrong for a routed model — these are the
   *  raw numbers a caller with a gateway's own prices can reprice from.
   *  `inputTokens` is every input token; `cacheReadTokens` and
   *  `cacheWriteTokens` are the part of it the prompt cache served or
   *  stored, so a usage page can say how much of a step's context was
   *  re-read for a tenth of the price. */
  usage: ExecUsage | null;
  /** Set only when some turns ran on a different model from the step's — a
   *  sub-agent with its own `model:`. The sum of every turn, each priced at
   *  its own model. `usage` above is one lump and cannot be repriced at the
   *  step's model without charging the sub-agent's turns at the wrong rate;
   *  the runner reads this instead (repriced in runner.ts). */
  turnsCostUsd?: number;
  /** Every model call's tokens by the model that answered, a sub-agent's and
   *  a colleague's too: what the host prices the step from (runner.ts
   *  pricedCost), because costUsd above is the SDK's guess for a model newer
   *  than the SDK. */
  spend?: ModelSpend[];
  /** What the second model's calls cost (tools: [debate, review]): metered where they were made, so never in
   *  costUsd; kept so the next step's budget sees it. */
  sideCostUsd?: number;
  /** Why the model's last turn ended, as the SDK's result message says:
   *  end_turn, max_tokens, stop_sequence, tool_use, pause_turn, refusal or
   *  model_context_window_exceeded. Null when no result arrived. */
  stopReason?: string | null;
  /** Model turns the step took (the SDK's num_turns; counted from the
   *  turns seen when no closing result arrived). */
  turns?: number;
  /** Set when the step browsed through the account's browser pod from the
   *  slim image (ExecOptions.browserPod): its reconnects, and — when the pod
   *  was lost — why, and what the step had written by then. */
  browserPod?: BrowserPodOutcome;
  /** FOL-794: agent.before hooks asked a person before the agent starts, and
   *  nobody has said yes to them yet. Nothing ran: no model call, no command.
   *  Only ever beside `failed`, so a caller that does not know the field
   *  fails closed; the runner parks the run at an approval gate instead. */
  startAsk?: StartAsk[];
}

/** A person's yes to one agent.before hook's ask (FOL-794), as the host read
 *  it from the run's record: that hook's ask does not hold this start again. */
export interface StartApproval {
  hook: string;
  /** Who, as the decision reads ("by ana@example.com"). */
  by: string;
  at: string;
}

export interface ExecOptions {
  /** `run:` (FOL-667): run this shell command in place of the model. The step's sandbox, env, hooks, clocks,
   *  output and verify apply as for a model step; no model process is started. */
  command?: string;
  /** What the command reads on stdin: the structured data a model step would be handed (verify's contract). */
  commandStdin?: string;
  /** Text a model step reads in its prompt, handed to a command as files (never spliced into it): each is written
   *  to a folder of this attempt's own outside the workspace, its path in FOLDRUN_<NAME>_FILE, removed after. */
  commandFiles?: { loop_notes?: string; previous?: string; item?: string; item_json?: string; event?: string; task?: string };
  /** The command runs only where this is set: the sandbox's own driver (run-container.ts) says it is in one.
   *  Anything else calling executeStep with a command (a host process) is refused, never spawned (Codex r1). */
  commandInSandbox?: boolean;
  /** Names of the env variables holding the step's secrets: a value cut in half by the output caps is masked
   *  where it was cut, which the host's redaction (whole values) cannot catch (Codex r1). Names only. */
  commandSecretNames?: string[];
  /** Set by executeStep from commandFiles: FOLDRUN_<NAME>_FILE → the file it wrote. */
  commandFileEnv?: Record<string, string>;
  /** A person approved this step before it ran: its file tools may write
   *  the workspace's configuration and code (confine.ts, FOL-96). */
  configWrites?: boolean;
  /** What the step reports beyond its events (FOL-54 step 4): `metadata`
   *  sends each model call (`turn`); `full` also sends each tool call's input
   *  and output (`io`). Unset sends neither — the consult, the probe and any
   *  caller that does not store them. */
  capture?: "metadata" | "full";
  /** `hooks:` resolved host-side (hooks.ts): run at this step's own dispatch,
   *  inside its sandbox. `hookBase` is what every hook event carries. */
  hooks?: HookDef[];
  /** Or the names (`hooks:` from the account, workspace and agent), resolved
   *  here against this step's own roots — in a sandbox those are not the
   *  host's paths. A name that resolves to nothing refuses the step. */
  hookNames?: string[];
  hookBase?: Record<string, unknown>;
  /** Of hookNames, those the team's AGENTS.md turns on: a project hook may
   *  not replace one (hooks.ts resolveHooks). */
  teamHookNames?: string[];
  /** FOL-794: the asks of agent.before hooks a person already approved, for this start and its retries. */
  startApprovals?: StartApproval[];
  /** Which loop runs the turns: the SDK (the default) or foldrun's own
   *  (engine-loop.ts). The caller's choice, from configuration it trusts —
   *  never read from `env`, which carries the tenant's secrets by name. */
  engine?: Engine;
  /** Agent tool_search: false keeps the full list on every turn. */
  toolSearch?: boolean;
  /** A translator, or an upstream checked before the egress URL rewrite. */
  sdkToolReferences?: boolean;
  /** With foldrun's engine on a host: run the shell with no OS sandbox.
   *  Only for a person's own machine, on their word; a run container is
   *  its own boundary and needs nothing said (`sandboxBash: false`). */
  engineHostShell?: boolean;
  /** foldrun's loop: the model's context window in tokens, when it is not
   *  the 200k the loop assumes — compaction starts 16k short of it. */
  contextWindow?: number;
  /** foldrun's loop: false turns compaction off (a step that must see its
   *  whole conversation, or fail). */
  compaction?: false;
  agentDir: string;
  workspaceRoot: string;
  libraryRoot: string;
  prompt: string;
  model: string;
  /** How hard the model thinks before answering — orthogonal to which model
   *  it is. Null leaves it to the SDK's own default rather than guessing a
   *  level on the author's behalf. */
  effort?: Effort | null;
  systemPrompt: string;
  /** Exact SDK tool names the agent may use. */
  allowed: string[];
  /** Explicit denials still apply to whole-server grants and SDK discovery. */
  disallowedTools?: string[];
  /** MCP server names the agent was granted — tools from these pass. */
  mcpNames: string[];
  mcpServers: Record<string, McpServerConfig | ((alwaysLoad: boolean) => McpServerConfig)>;
  /** The child environment: process env + secrets + provider. */
  env: Record<string, string | undefined>;
  timeoutSec?: number;
  /** Give tools the same clock as the running attempt, after setup. */
  setStepClock?: (remainingMs: () => number) => void;
  /** Where a limited step's web.browse uses are kept, for a web fetch that opens the browser (script-tools.ts). */
  browseSlots?: (limit: number) => UseSlots;
  /** Time spent waiting for a person's answer (ask_person) stops this
   *  step's `timeout:` clock (FOL-654): the same object the ask tool holds. */
  personWaits?: PersonWaits;
  /** FOL-167: who a tool.before hook's `ask` goes to (hook-ask.ts buildApprover,
   *  sharing the try's paid waiting with ask_person). Absent: nobody can
   *  approve here, and a call a hook asks about does not run. */
  approve?: Approver;
  /** The longest one approval may wait, seconds — for the SDK hook's own
   *  timeout, which must outlast it (a hook the SDK times out is blocked). */
  approvalWaitSec?: number;
  /** The most this step may spend, in USD, before it is stopped mid-turn.
   *  The runner derives it from the flow's `budget:` and what the run has
   *  already spent; absent means no ceiling on this step. */
  budgetUsd?: number | null;
  /** Which line set the ceiling, for the error that names it — "budget: in
   *  the flow file" or "budget: on the <agent> agent". */
  budgetNote?: string;
  /** Spend beside the step's own turns that counts against its ceiling:
   *  the second model's calls (tools: [debate, review], second-tool.ts).
   *  Already metered where they were made, so never added to costUsd. Its
   *  `left` is set here, to what the ceiling has left. */
  sideSpend?: { usd: number; left?: () => number | null };
  /** Price per token for the model, when the catalogue knows it, so spend
   *  can be counted turn by turn instead of learned at the end. Without it
   *  the step prices its turns from the SDK's own running total. */
  price?: TokenPrice | null;
  /** The same for a sub-agent that runs on another model than the step's:
   *  by the id a model is sent as, and by the word its file declares
   *  (runner.ts subagentPrices). Absent: the model's name is the only guide. */
  modelPrices?: Record<string, TokenPrice>;
  /** A check the step must pass to count as done: a shell command that must
   *  exit 0, or an eval-style assertion (`contains: x`, `not-contains: x`,
   *  `matches: re`, `file: path`, `judge: sentence`) — see checkVerify. */
  verify?: string;
  verifyEnv?: Record<string, string>;
  /** The model `verify: judge:` grades with — the workspace's `judge:` from
   *  AGENTS.md, resolved; absent, the fast tier. */
  judgeModel?: string;
  /** And how long it thinks — `judge: {effort}`; absent, the SDK's default. */
  judgeEffort?: Effort;
  /** `output: json` — the reply must carry one JSON value; extracting it is
   *  part of finishing the step, and failing to is failing the step. */
  output?: "json";
  /** `schema:` — what that value must look like; a value that does not fit
   *  fails the step naming the field. See json-schema.ts. */
  schema?: Record<string, unknown> | boolean;
  /** `max_turns:` — the most model turns before the step is stopped. The
   *  SDK enforces it; the step reads the result's reason and says so. */
  maxTurns?: number;
  /** false when the caller is already an isolation boundary (a run
   *  container): the SDK's bash sandbox is then redundant and would block
   *  declared network use. Default (undefined/true) keeps it on. */
  sandboxBash?: boolean;
  /** The caller is a run container with its own PID namespace and memory limit (run-container.ts): the step's
   *  memory watchdog may stop its largest command (step-watchdog.ts). Only that entrypoint says so. */
  memoryWatchdog?: boolean;
  /** Has a person asked for the run to stop? Polled every couple of
   *  seconds while the model loop runs; true interrupts it. The in-process
   *  runner answers from the run record (stopRun writes there from another
   *  process); a container has a sandbox that is destroyed instead. */
  stopRequested?: () => boolean;
  /** Reads the run's inbox (operator.ts inboxReader): what a person wrote
   *  in while the step runs, handed to the model after its next tool call.
   *  Absent where nobody can write in (no egress proxy). */
  inbox?: () => Promise<string | null>;
  /** `subagents:` — colleagues the model may delegate to, each with its own
   *  context and tools no wider than this step's (subagents.ts). Absent or
   *  empty: no Agent tool, as before. */
  subagents?: SubagentSpec[];
  /** `limits:` — the most calls this step may make, per tool and in all,
   *  resolved host-side (account, workspace, agent, step: nearest wins per
   *  key). Counted in the PreToolUse hook below; see limits.ts. */
  limits?: Limits;
  /** SDK tool name → the foldrun name it counts under, for the tools whose
   *  SDK name does not say (limits.ts toolOwners). */
  toolOwners?: Record<string, string>;
  /** The step's declared `apis:` owners by exact wire name, and its declared `remotes:` names: what a call's
   *  display may name (never an input field). Set whether or not the step has limits. */
  apiOwners?: Record<string, string>;
  remoteNames?: string[];
  /** The declared `agents:` (consults) and `sandbox: own` sub-agents (delegates), by name as declared. */
  consultNames?: string[];
  delegateNames?: string[];
  /** The step runs on the slim image and browses through the account's
   *  browser pod (browser-pod.ts). `events` is the file the web tool writes
   *  its reconnects to; the classify context says which API operations and
   *  web actions are writes. A lost pod stops the step, and the outcome
   *  says what it had written, so the runner can re-run it or fail it. */
  browserPod?: { events: string } & ClassifyContext;
  emit: (type: "text" | "tool" | "info" | "error", text: string, extra?: EventExtra) => void;
}

/** How often the stop flag is read while a step runs. */
export const STOP_POLL_MS = 2000;

/** What of `said` was not read yet: the last blocks read may be its start. */
function unread(said: string, read: string[]): string {
  for (let k = 0; k < read.length; k++) {
    let rest = said;
    if (read.slice(k).every((t) => rest.startsWith(t.trim()) && ((rest = rest.slice(t.trim().length).trimStart()), true))) return rest;
  }
  return said;
}
/** The least a `verify:` gets when the step used up most of its `timeout:` —
 *  capped by the timeout itself, so the step and its check together never
 *  run past timeout + this. Under the isolated path's backstop (+60 s). */
export const VERIFY_FLOOR_MS = 30_000;

/** How long a `verify:` may run: what is left of the step's `timeout:`,
 *  with a floor. Null when the flow set no timeout — `timeout:` is the only
 *  clock there is, and a stop still ends the check. */
export function verifyBudgetMs(timeoutSec: number | undefined, elapsedMs: number): number | null {
  if (!timeoutSec || timeoutSec <= 0) return null;
  const total = timeoutSec * 1000;
  return Math.max(total - elapsedMs, Math.min(VERIFY_FLOOR_MS, total));
}
/** After an interrupt is asked for, how long the model loop gets to wind
 *  down on its own before the query is aborted outright. */
export const INTERRUPT_GRACE_MS = 10_000;

/** The model loop, as executeStep needs it — the SDK's `query`, or a test's
 *  stand-in. Only the shape the loop reads. */
export type QueryLike = AsyncIterable<unknown> & { interrupt(): Promise<unknown> };
export type QueryFn = (args: { prompt: string; options: Record<string, unknown> }) => QueryLike;

/** The pairing fields on a tool event — see RunEvent in store.ts. */
export type EventExtra = {
  browser?: import("./browser-events.ts").BrowserEvent;
  /** run: (FOL-667) — the command was handed to the shell: it may have acted, so nothing re-runs it unasked. */
  commandStarted?: true;
  /** run: — set by foldrun's own refusal before the shell started (never by anything the command printed). */
  commandNotRun?: true;
  /** run: — how the command ended (exit code, or the signal that ended it). */
  exitCode?: number | null;
  exitSignal?: string;
  call?: string;
  ms?: number;
  err?: boolean;
  bytes?: number;
  effect?: TestEffect;
  operator?: OperatorEvent;
  subagent?: string;
  check?: boolean;
  hook?: HookRecord;
  /** A tool call's content, on its way to the runner (FOL-54 step 4): the
   *  runner masks it, stores it beside the run and keeps only `captured` on
   *  the event. Sent only under `capture: "full"`. */
  io?: CallIo;
  /** One model call, on its way to the runner's `step.calls` — not an event. */
  turn?: ModelCall;
  /** The model's first response of the step has begun streaming — the
   *  moment the prompt cache entry its request wrote becomes readable. Sent
   *  once; the runner's fan-out gate reads it. Not an event. */
  responding?: true;
  /** Set by the runner once it stored `io` (RunEvent.captured). */
  captured?: boolean;
  /** On a tool call: the model call (its message id) that asked for it. */
  inCall?: string;
  /** On a tool call: what a screen needs to title it without the input (FOL-608): the resolver's id, variant and short names. */
  display?: ToolDisplay;
};

/** The display metadata of a tool call: ids and short names only, never the input. */
export interface ToolDisplay {
  id: string;
  variant: string;
  params: Record<string, string>;
}

/** The recorded display of a call: the resolver's answer with each name capped, so no large value rides along. */
export function toolDisplay(
  name: string,
  input: unknown,
  declared: { apiOwners?: Record<string, string>; remoteNames?: readonly string[]; consultNames?: readonly string[]; delegateNames?: readonly string[] } = {},
): ToolDisplay | null {
  const owner = declared.apiOwners && Object.hasOwn(declared.apiOwners, name) ? declared.apiOwners[name] : undefined;
  const remotes = declared.remoteNames ?? [];
  const t = toolTitle(name, input, { ...(owner ? { owner } : {}), remotes });
  // A name rides along only when the step declared that wire name: what the model typed is never a name. The
  // name is the declared identifier as written (its title carries the words form).
  let variant = t.variant;
  let params: Record<string, string> = t.params;
  if (t.id === "consult" || t.id === "delegate") {
    const wire = (n: string) => (t.id === "consult" ? `mcp__foldrun_agents__consult_${n.replaceAll("-", "_")}` : `mcp__foldrun_delegate__delegate_${n.replaceAll("-", "_")}`);
    const hit = variant === "name" ? (t.id === "consult" ? declared.consultNames : declared.delegateNames)?.find((n) => wire(n) === name) : undefined;
    [variant, params] = hit ? ["name", { name: hit }] : ["any", {}];
  } else if (t.id === "call") {
    [variant, params] = owner ? ["name", { name: owner }] : ["any", {}];
  } else if (t.id === "api" && variant !== "owner") {
    [variant, params] = ["any", {}];
  } else if (t.id === "a2a_send" && variant === "to") {
    params = { name: params.name ?? "" };
  }
  const ctx = { remotes, consults: declared.consultNames ?? [], delegates: declared.delegateNames ?? [], owners: Object.values(declared.apiOwners ?? {}) };
  return validDisplay({ id: t.id, variant, params }, ctx) ?? validDisplay({ id: t.id, variant: "any", params: {} }, ctx) ?? validDisplay({ id: t.id, variant: "default", params: {} }, ctx);
}

/** A tool call's input (on the call) or output (on its completion), capped. */
export interface CallIo {
  input?: string;
  output?: string;
  /** The whole input's / output's length, in characters, before any cut. */
  inputChars?: number;
  outputChars?: number;
  truncated?: boolean;
}

// The cap plus slack: the runner masks, then cuts to the cap (capture.ts), so
// a secret on the edge is masked whole.
const SEND_CAP = CAPTURE_CAP + 4096;

function capped(text: string): { text: string; chars: number; truncated: boolean } {
  if (text.length <= SEND_CAP) return { text, chars: text.length, truncated: false };
  return { text: text.slice(0, SEND_CAP), chars: text.length, truncated: true };
}

/** The tag on every event a failed check writes — `verify:`, `output: json`,
 *  a schema — headline and detail alike. The runner's no-retry rule for
 *  outward steps reads it (actedThenFailedCheck); reading the wording of the
 *  last error missed a check whose detail line came after its headline. */
const CHECK = { check: true } as const;


/** Conservative per-token rates for a model nothing else can price — an
 *  unknown id on a gateway with no catalogue. Opus-class, so a ceiling
 *  still means something. Only ever reached when `knownPrice` below does
 *  not recognise the model either. */
export const FALLBACK_PRICE = { input: 15e-6, output: 75e-6 };

/** The rates we know without asking anyone: the tiers this runtime resolves
 *  (`fast`/`default`/`max` → haiku/sonnet/opus) and the model ids that carry
 *  those words. A gateway with a catalogue still wins — that is the
 *  authority — but the platform's own Anthropic key has no catalogue, and
 *  pricing its steps at Opus rates made every mid-turn ceiling read up to
 *  fifteen times high: an indexing run was stopped at "$1.17" having
 *  actually spent $0.15 (2026-09-08). Per token, input/output. */
const KNOWN_PRICES: [RegExp, { input: number; output: number }][] = [
  [/haiku/i, { input: 1e-6, output: 5e-6 }],
  [/sonnet/i, { input: 2e-6, output: 10e-6 }],
  [/\bopus\b/i, { input: 5e-6, output: 25e-6 }],
];

/** What a token costs on this model, when we can say without a catalogue. */
export function knownPrice(model: string | undefined): { input: number; output: number } | null {
  if (!model) return null;
  return KNOWN_PRICES.find(([re]) => re.test(model))?.[1] ?? null;
}

/**
 * What one assistant turn cost, from the usage the SDK reports. Pure.
 *
 * Cache reads and writes are priced at the model's own cache prices when
 * the catalogue quotes them, else at Anthropic's multipliers (costOf in
 * catalog.ts, the same arithmetic the record is repriced with). Counting
 * both at the full input rate — as this did —
 * makes a long cached prompt read about ten times its price, which on a
 * ceiling is not "the honest direction to be wrong in", it is a step
 * killed for spending money it never spent.
 *
 * The run record's own cost is repriced from the catalogue afterwards and
 * stays the authority on the bill. This number exists to stop a runaway
 * step mid-turn, and wants to be close.
 */
export function priceTurn(u: Record<string, number | undefined>, price: TokenPrice | null): number {
  return costOf(usageFromSdk(u), price ?? FALLBACK_PRICE);
}

/**
 * Each step launched together gets an equal share of what is left of the
 * run's budget: the shares sum to the remainder, so a group cannot end
 * over the cap however many steps it fans out to. No budget, no ceiling.
 *
 * @deprecated FOL-669: the runner no longer gives a step a share of the
 * run's budget (the even split starved the last steps, 21 Sep 2026); a
 * run's budget is a gate between groups (run-budget.ts).
 */
export function stepCeiling(budgetUsd: number | null | undefined, spentUsd: number, launching: number): number | null {
  if (!budgetUsd || budgetUsd <= 0) return null;
  return Math.max(0, budgetUsd - spentUsd) / Math.max(1, launching);
}

/**
 * The ceiling a step actually runs under, and which line set it.
 *
 * Two caps can apply to one step: the flow's `budget:` gives it an equal
 * share of what the run has left; the agent's own `budget:` is the most that
 * agent may spend in one run, less what its steps in this run have cost or
 * may still cost, shared across `sharing` — this step and the agent's steps
 * launched with it that have not started yet. Without the share, twenty
 * fan-out copies of one agent each got the whole remainder, because none of
 * them has recorded a cent when the next one starts.
 * The tighter one wins, and the note says which, because "over budget" with
 * no line to go and raise is a message that sends someone to the wrong file.
 */
export function stepCeilingFor(
  flowShareUsd: number | null,
  agentBudgetUsd: number | null | undefined,
  agentSpentUsd: number,
  agent: string,
  sharing = 1,
): { ceilingUsd: number | null; note: string } {
  const flow = { ceilingUsd: flowShareUsd, note: "budget: in the flow file" };
  if (!agentBudgetUsd || agentBudgetUsd <= 0) return flow;
  const left = Math.max(0, agentBudgetUsd - agentSpentUsd) / Math.max(1, sharing);
  if (flowShareUsd !== null && flowShareUsd <= left) return flow;
  return { ceilingUsd: left, note: `budget: on the ${agent} agent` };
}

export async function executeStep(
  opts: ExecOptions,
  /** The model loop. Injected so the clock and the stop can be tested
   *  without a model; production passes nothing and gets the SDK — or
   *  foldrun's own loop when the caller asked for it (`opts.engine`,
   *  engine-loop.ts). */
  runQuery: QueryFn = opts.engine === "foldrun" ? foldrunQuery : (query as unknown as QueryFn),
): Promise<ExecOutcome> {
  // run: (FOL-667) — a command outside its sandbox is refused at the door, before any folder, link, hook or
  // file is made (Codex r2, r3).
  if (opts.command !== undefined && opts.commandInSandbox !== true) {
    opts.emit("error", "run: a run: line runs only inside its sandbox, and this executor is not in one — the command did not run", { commandNotRun: true });
    return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
  }
  // `project/…` for the shell, the scripts and a shell `verify:` — the
  // file tools expand the prefix themselves. Held for the step, verify
  // included, and gone before anyone reads the step's files back
  // (confine.ts#linkWorkspace says why it is not permanent).
  fs.mkdirSync(opts.agentDir, { recursive: true });
  const link = linkWorkspace(opts.agentDir, opts.workspaceRoot);
  if (link.projectError) {
    link.release();
    opts.emit("error", `Project path: ${link.projectError}`, opts.command !== undefined ? { commandNotRun: true } : undefined);
    return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
  }
  if (link.note) opts.emit("info", `Project path: ${link.note}`);
  // In a run container with a memory limit, the largest command is stopped before the sandbox fills and the
  // kernel takes the model process with it (step-watchdog.ts) — for the whole step, its verify: included (Codex).
  // Not on a person's machine or an in-process runner.
  const stopWatchdog =
    opts.memoryWatchdog === true && process.platform === "linux" && sandboxShape().memoryBytes !== null
      ? startStepWatchdogThread({
          mcpServers: asProcesses(opts.mcpServers as Record<string, unknown>, opts),
          onStop: (n) =>
            opts.emit("info", `stopped ${n.command}: the sandbox held ${Math.round(n.usedBytes / 2 ** 20)} MiB of its ${Math.round(n.limitBytes / 2 ** 20)} MiB, and the largest command goes before the agent does`),
        })
      : () => {};
  // run: (FOL-667) — the command's input files, in this attempt's own folder outside the workspace (parallel
  // instances share the agent's directory, and copy-back reads it), gone with the attempt whatever happens.
  let filesDir: string | null = null;
  const commandFileEnv: Record<string, string> = {};
  try {
    if (opts.command !== undefined) {
      const files = Object.entries(opts.commandFiles ?? {}).filter((e): e is [string, string] => typeof e[1] === "string");
      if (files.length) {
        filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-"));
        for (const [name, text] of files) {
          const file = path.join(filesDir, `${name}.txt`);
          fs.writeFileSync(file, text, { mode: 0o600 });
          commandFileEnv[`FOLDRUN_${name.toUpperCase()}_FILE`] = file;
        }
      }
    }
    // And a Node program started through it is still its own main module
    // (confine.ts#workspaceLinkEnv) — for the model's Bash, which inherits
    // the SDK's env; the shell verify: and the scripts get it where they
    // spawn.
    return await executeStepInner({ ...opts, env: workspaceLinkEnv(opts.env, opts.agentDir), commandFileEnv }, runQuery);
  } finally {
    if (filesDir) fs.rmSync(filesDir, { recursive: true, force: true });
    stopWatchdog();
    link.release();
  }
}

async function executeStepInner(opts: ExecOptions, runQuery: QueryFn): Promise<ExecOutcome> {
  const { agentDir, workspaceRoot, libraryRoot, emit } = opts;
  let status: "running" | "completed" | "failed" = "running";
  /** A shell verify:'s word that the run must end (FOL-450). */
  let failRun: string | undefined;
  let costUsd: number | null = null;
  let usage: ExecOutcome["usage"] = null;
  let stopReason: string | null = null;
  let numTurns: number | null = null;
  const texts: string[] = [];
  // An answer a Stop hook sent back whose message has not been read yet (the
  // SDK asks a hook beside its stream): skipped when it comes.
  // `held`: blocks that may be its start, until the whole of it was read.
  const sentBack = { pending: [] as string[], held: [] as string[] };

  fs.mkdirSync(path.join(agentDir, "outputs"), { recursive: true });
  fs.mkdirSync(path.join(agentDir, "memory"), { recursive: true });

  // The one handle that can end the loop from outside: the timeout and a
  // stop both ask the query to interrupt, and abort it outright if it has
  // not wound down within the grace period.
  const abort = new AbortController();
  const serverNames = Object.keys(opts.mcpServers ?? {});
  // Omitting ToolSearch from the SDK's explicit tools list disables deferral.
  // Give the SDK and both permission checks the same list, including for
  // declared sub-agents with their own MCP grants.
  const sdkSearch = runQuery !== foldrunQuery && opts.engine !== "foldrun" && opts.command === undefined
    && opts.toolSearch !== false && !opts.disallowedTools?.includes("ToolSearch") && serverNames.length > 0
    && (opts.sdkToolReferences ?? supportsToolReferences(opts.env.ANTHROPIC_BASE_URL));
  // alwaysLoad also makes the SDK wait for customer servers at startup.
  // In-process API tools need the same decision at registration time.
  const pluginStarts = new Map<string, { command: string; args: string[]; env: Record<string, string> }>();
  for (const [name, server] of Object.entries(opts.mcpServers)) {
    const from = typeof server === "function" ? undefined : (server as { plugin?: PluginServer }).plugin;
    if (!from) continue;
    try {
      const { command, args, env } = pluginServer(server as { command: string }, from, { workspaceRoot, libraryRoot });
      pluginStarts.set(name, { command, args, env });
    } catch (err) {
      emit("error", `tools/${from.folder}: the plugin's server cannot start (${(err as Error).message})`);
      return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
    }
  }
  const mcpServers = Object.fromEntries(Object.entries(opts.mcpServers).map(([name, server]) => [
    name, typeof server === "function" ? server(!sdkSearch)
      : pluginStarts.has(name) ? { type: "stdio" as const, ...pluginStarts.get(name)!, ...(sdkSearch ? {} : { alwaysLoad: true }) }
      : sdkSearch || server.type === "sdk" ? server : { ...server, alwaysLoad: true },
  ]));
  const withSearch = (tools: string[]) => tools.includes("ToolSearch") ? tools : [...tools, "ToolSearch"];
  const allowed = runQuery === foldrunQuery || opts.engine === "foldrun"
    ? engineToolsWithCompanions(opts.allowed, opts.disallowedTools)
    : sdkSearch ? withSearch(opts.allowed) : opts.allowed;
  const subagents = opts.subagents?.length ? opts.subagents.map((s) => {
    if (!sdkSearch || s.toolSearch === false || s.disallowedTools.includes("ToolSearch") || !s.tools.some((name) => name.startsWith("mcp__"))) return s;
    return { ...s, tools: withSearch(s.tools) };
  }) : null;
  const guardSubagent = subagents ? subagentGuard(subagents) : null;
  // A sub-agent's calls reach both the hook (which sees its id AND name) and
  // canUseTool (which sees only the id). Remembered here so every refusal —
  // its own list, a path outside the workspace, a shell command — names the
  // agent that tried, not just the step.
  const subagentNames = new Map<string, string>();
  const grants = toolGrants(serverNames, { allowed, mcpNames: opts.mcpNames, disallowedTools: opts.disallowedTools });
  let engineSearch = false;
  const grantedTool = (name: string) => (engineSearch && name === SEARCH_NAME) || grants.allows(name);
  // `limits:` — this step's counts. A new step, a retry of one, or a
  // fan-out instance each start from zero.
  const counter = new CallCounter(opts.limits);

  // Hooks (hooks.ts): the person's own code at this dispatch, same on every
  // model. Each runs in the agent's directory with a bare environment.
  let hooks = opts.hooks ?? [];
  if (opts.hookNames?.length) {
    const r = resolveHooks({ workspaceRoot, libraryRoot, names: opts.hookNames, ...(opts.teamHookNames?.length ? { teamNames: opts.teamHookNames } : {}) });
    const bad = [...r.missing.map((n) => `no hook named ${n} in hooks/ or the library`), ...r.errors];
    if (bad.length) {
      emit("error", `hooks: ${bad.join("; ")} — the agent is refused rather than run without its hooks`);
      return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
    }
    for (const n of r.notes) emit("info", n);
    hooks = [...hooks, ...r.hooks];
  }
  const hookBase = { ...(opts.hookBase ?? {}) };
  const callHook = (hook: HookDef, event: Record<string, unknown>) => runHook(hook, event, { cwd: agentDir, env: opts.env });
  const record = (r: HookRecord, via?: string) =>
    emit(r.did === "error" || r.did === "deny" ? "error" : "info", hookLine(r), { hook: r, ...(via ? { subagent: via } : {}) });

  // Hooks in the open Agent Plugins format (`on: plugin`). This step is one
  // session of theirs; what a plugin keeps lives in the project's state/.
  const pluginHooks = hooks.filter((h) => h.on === "plugin");
  const pluginHalt = new AbortController();
  /** What the plugins' handlers took before the loop began; null once it has. */
  let startupMs: number | null = 0;
  let startupTimedOut = false;
  const plugins = new PortableHooks(
    pluginHooks.map((h): PortableHook => ({ name: h.name, dir: h.dir, digest: h.code, handlers: h.handlers ?? [], timeoutSec: h.timeoutSec })),
    { cwd: path.resolve(agentDir), dataRoot: path.join(workspaceRoot, "state", "plugins"), sessionId: crypto.randomUUID(), signal: pluginHalt.signal, env: (h) => hookEnv(opts.env, pluginHooks.find((x) => x.name === h.name)!) },
  );
  const mcpServerNames = new Set(Object.entries(opts.mcpServers).filter(([, s]) => typeof s !== "function" && s.type !== "sdk").map(([n]) => n));
  /** Fire one event: its failures on the trail, and what the rest said. */
  const plugin = async (event: PortableEvent, fields: Record<string, unknown> = {}, tool?: string, via?: string) => {
    const said: (PortableResult & { answer: { ok: true } })[] = [];
    let failed: string | null = null;
    // A stop ends the handlers too, also before the loop's own clocks exist.
    const stopped = () => {
      try {
        if (opts.stopRequested?.()) pluginHalt.abort();
      } catch {
        // an unreadable record is not a stop
      }
    };
    stopped();
    const clock = setInterval(stopped, STOP_POLL_MS);
    // Before the loop its clock is not there yet: the step's `timeout:` counts this work too.
    const began = Date.now();
    const limit = startupMs !== null && opts.timeoutSec ? setLongTimeout(() => {
      startupTimedOut = true;
      pluginHalt.abort();
    }, Math.max(0, opts.timeoutSec * 1000 - startupMs)) : null;
    const results = await plugins.fire(event, fields).finally(() => {
      clearInterval(clock);
      limit?.clear();
      if (startupMs !== null) startupMs += Date.now() - began;
    });
    for (const r of results) {
      if (r.answer.ok) said.push(r as PortableResult & { answer: { ok: true } });
      else {
        failed ??= `hook ${r.hook} failed on ${event} (${r.command}: ${r.answer.failure})`;
        record({ hook: r.hook, event: "plugin", did: "error", ...(tool ? { tool } : {}), reason: `${event}: ${r.command} ${r.answer.failure}`, ms: r.ms }, via);
      }
    }
    const denied = said.filter((r) => r.answer.decision === "deny");
    for (const r of denied) record({ hook: r.hook, event: "plugin", did: "deny", ...(tool ? { tool } : {}), reason: r.answer.reason, ms: r.ms }, via);
    const context = said.filter((r) => r.answer.context !== undefined);
    return {
      failed,
      deny: denied.length ? denied.map((r) => `hook ${r.hook}: ${r.answer.reason}`).join("; ") : null,
      goOn: said.filter((r) => r.answer.decision === "continue"),
      /** What they add, put on the trail only by who uses it. */
      context: () => context.map((r) => {
        record({ hook: r.hook, event: "plugin", did: "context", ...(tool ? { tool } : {}), ms: r.ms }, via);
        return r.answer.context!;
      }),
    };
  };
  /** PreToolUse on a call as it will run. A hook that fails refuses it, as tool.before's do. */
  const pluginRefusal = async (tool: string, input: Record<string, unknown>, id: string, via?: string): Promise<string | null> => {
    if (!plugins.has("PreToolUse")) return null;
    const profile = toolProfile(tool, input, { cwd: agentDir, mcpServers: mcpServerNames });
    const r = await plugin("PreToolUse", { tool_use_id: id, tool_name: tool, tool_input: input, ...(profile ? { tool_profile: profile } : {}) }, tool, via);
    return r.deny ?? (r.failed ? `${r.failed}, so the call is refused` : null);
  };
  /** PostToolUse: what the hooks add to the result, for whoever made the call. */
  const pluginAfter = async (tool: string, input: unknown, result: unknown, error: string | null, id: string, via?: string): Promise<string | null> => {
    if (!plugins.has("PostToolUse")) return null;
    const profile = completedProfile(toolProfile(tool, (input ?? {}) as Record<string, unknown>, { cwd: agentDir, mcpServers: mcpServerNames }), error);
    const r = await plugin("PostToolUse", { tool_use_id: id, tool_name: tool, tool_input: input ?? {}, tool_result: result ?? null, ...(profile ? { tool_profile: profile } : {}) }, tool, via);
    return r.context().join("\n\n") || null;
  };
  let stopContinues = 0;

  // agent.before — a gate: context it returns goes in front of the task; a
  // hook that fails refuses the step rather than run it unguarded.
  //
  // An `ask` (FOL-794) does not end the chain, as on a tool call: a later
  // deny or a hook that fails still wins, and several asks are one question.
  // The hooks are run again once a person answered, so what this pass added
  // to the task is dropped with it.
  let prompt = opts.prompt;
  const startAsk: StartAsk[] = [];
  for (const hook of hooks.filter((h) => h.on === "agent.before")) {
    const yes = opts.startApprovals?.find((x) => x.hook === hook.name);
    const a = await callHook(hook, { ...hookBase, event: "agent.before", hook: hook.name, prompt, ...(yes ? { approved: { by: yes.by, at: yes.at } } : {}) });
    if (!a.ok) {
      record({ hook: hook.name, event: "agent.before", did: "error", reason: `${a.failure}, so the agent is refused`, ms: a.ms });
      return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
    }
    // Exit 2 is a deny on every event (runHook). On a gate that means the
    // step does not run — it used to come back ok with no context, and the
    // step went ahead as if the hook had agreed.
    if (a.decision === "deny") {
      record({ hook: hook.name, event: "agent.before", did: "deny", reason: `${a.reason}, so the agent is refused`, ms: a.ms });
      return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
    }
    if (a.decision === "ask") {
      // Checked again where the grant is in hand, as runToolCallHooks does.
      if (!hookMayAsk(hook)) {
        record({ hook: hook.name, event: "agent.before", did: "error", reason: "it answered ask without can: [ask] in its hook.md, so the agent is refused", ms: a.ms });
        return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
      }
      const why = (a.reason ?? "").trim().slice(0, ASK_REASON_MAX);
      if (!yes) {
        startAsk.push({ hook: hook.name, reason: why });
        record({ hook: hook.name, event: "agent.before", did: "ask", reason: why, ms: a.ms });
        continue;
      }
      record({ hook: hook.name, event: "agent.before", did: "note", reason: `asked, and already approved ${yes.by}: ${why}`, ms: a.ms });
    }
    if (a.context) {
      prompt = `${prompt}\n\n${a.context}`;
      record({ hook: hook.name, event: "agent.before", did: "context", ms: a.ms });
    } else if (a.note) {
      record({ hook: hook.name, event: "agent.before", did: "note", reason: a.note, ms: a.ms });
    }
  }
  if (startAsk.length > START_ASKS_MAX) {
    emit("error", `hooks: ${startAsk.length} agent.before hooks asked a person at once, and one question holds at most ${START_ASKS_MAX} — the agent is refused`);
    return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
  }
  // Before anything that is paid for: no model call, no command.
  if (startAsk.length) return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null, startAsk };
  // The plugins' turn, on the task as it now stands. A run: line has no
  // agent session: only its command is asked about (PreToolUse, below).
  if (opts.command === undefined && pluginHooks.length) {
    const added = (await plugin("SessionStart")).context();
    const task = await plugin("UserPromptSubmit", { prompt });
    if (pluginHalt.signal.aborted) {
      emit("error", startupTimedOut ? `timed out after ${opts.timeoutSec}s (timeout: in the flow file) — a plugin's hooks took all of it before the agent began` : "stopped by a person while the agent was working");
      return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
    }
    if (task.deny || task.failed) {
      emit("error", `${task.deny ?? task.failed}, so the agent is refused`);
      return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
    }
    added.push(...task.context());
    if (added.length) prompt = `${prompt}\n\n${added.join("\n\n")}`;
  }
  // The engine's own hooks (13 Dec 2026): each model call and reply, work
  // handed to a sub-agent and back, a memory saved, a conversation shortened.
  const hooksOn = (e: HookEvent) => hooks.filter((h) => h.on === e);
  const modelBefore = hooksOn("model.before");
  const modelAfter = hooksOn("model.after");
  const subagentBefore = hooksOn("subagent.before");
  const subagentAfter = hooksOn("subagent.after");
  const memoryBefore = hooksOn("memory.before");
  const compactionBefore = hooksOn("compaction.before");
  /** A gate's chain (model.before, subagent.before): in order, the first deny
   *  ends it, a hook that fails refuses, what each adds is kept in order. */
  const gateChain = async (list: HookDef[], event: HookEvent, payload: Record<string, unknown>, via?: string, tool?: string): Promise<{ deny?: string; context: string[] }> => {
    const context: string[] = [];
    for (const hook of list) {
      const a = await callHook(hook, { ...hookBase, ...(via ? { subagent: via } : {}), event, hook: hook.name, ...payload });
      if (!a.ok) {
        record({ hook: hook.name, event, did: "error", ...(tool ? { tool } : {}), reason: `${a.failure}, so it is refused`, ms: a.ms }, via);
        return { deny: `hook ${hook.name} failed (${a.failure}), so it is refused`, context };
      }
      if (a.decision === "deny") {
        record({ hook: hook.name, event, did: "deny", ...(tool ? { tool } : {}), reason: a.reason, ms: a.ms }, via);
        return { deny: `hook ${hook.name}: ${a.reason}`, context };
      }
      if (a.context) {
        context.push(a.context);
        record({ hook: hook.name, event, did: "context", ...(tool ? { tool } : {}), ms: a.ms }, via);
      } else if (a.note) record({ hook: hook.name, event, did: "note", ...(tool ? { tool } : {}), reason: a.note, ms: a.ms }, via);
    }
    return { context };
  };
  /** A watcher's chain (model.after, subagent.after): every hook; a failure is a line, never a stop. */
  const watchChain = async (list: HookDef[], event: HookEvent, payload: Record<string, unknown>, via?: string, tool?: string): Promise<void> => {
    for (const hook of list) {
      const a = await callHook(hook, { ...hookBase, ...(via ? { subagent: via } : {}), event, hook: hook.name, ...payload });
      if (!a.ok) record({ hook: hook.name, event, did: "error", ...(tool ? { tool } : {}), reason: a.failure, ms: a.ms }, via);
      else if (a.note) record({ hook: hook.name, event, did: "note", ...(tool ? { tool } : {}), reason: a.note, ms: a.ms }, via);
    }
  };
  /** Work handed to a sub-agent: the SDK's Agent call (its own sandbox's
   *  sub-agents are `delegate_<name>` tools). A sub-agent hands nothing on:
   *  depth one. */
  const delegationOf = (tool: string, input: Record<string, unknown>, agentId?: string): { agent: string; field: "prompt" | "job"; task: string; own: boolean } | null => {
    if (agentId) return null;
    if ((DELEGATE_TOOLS as readonly string[]).includes(tool)) return { agent: String(input.subagent_type ?? "subagent"), field: "prompt", task: String(input.prompt ?? ""), own: false };
    const prefix = "mcp__foldrun_delegate__";
    if (!tool.startsWith(prefix)) return null;
    const short = tool.slice(prefix.length);
    const agent = opts.delegateNames?.find((n) => delegateToolName(n) === short) ?? short.replace(/^delegate_/, "");
    return { agent, field: "job", task: String(input.job ?? ""), own: true };
  };
  /** Where a write lands in memory/ — the agent's own or the project's — with
   *  the text it saves, one per file an edit touches. `set` puts a hook's
   *  rewrite in place. Bash is not read: a tool.before hook sees the shell. */
  const memoryRoots = [{ dir: path.join(agentDir, "memory"), label: "memory" }, { dir: path.join(workspaceRoot, "memory"), label: "workspace/memory" }];
  const memoryLabel = (raw: unknown): string | null => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    const abs = resolveAgentPath(workspaceRoot, agentDir, raw);
    // The file the tool will change: the file itself when it exists (a link
    // into memory/ is a memory write — Codex), else its nearest existing parent.
    let real = abs;
    try { real = fs.realpathSync(abs); } catch {
      let dir = path.dirname(abs);
      const rest = [path.basename(abs)];
      for (;;) {
        try { real = path.join(fs.realpathSync(dir), ...rest); break; } catch { /* go up */ }
        const up = path.dirname(dir);
        if (up === dir) break;
        rest.unshift(path.basename(dir));
        dir = up;
      }
    }
    for (const r of memoryRoots) {
      let rootReal = r.dir;
      try { rootReal = fs.realpathSync(/*turbopackIgnore: true*/ r.dir); } catch { /* not there yet */ }
      for (const [a, root] of [[abs, r.dir], [real, rootReal]] as const) {
        if (isWithin(root, a) && path.resolve(a) !== path.resolve(/*turbopackIgnore: true*/ root)) return `${r.label}/${path.relative(root, a).split(path.sep).join("/")}`;
      }
    }
    return null;
  };
  type MemoryTarget = { path: string; text: Record<string, unknown>; set: (input: Record<string, unknown>, content: string) => Record<string, unknown> };
  const memoryTargets = (tool: string, input: Record<string, unknown>): MemoryTarget[] => {
    if (!["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) return [];
    const out: MemoryTarget[] = [];
    const main = memoryLabel(input.file_path ?? input.notebook_path);
    if (tool === "Write" && main) out.push({ path: main, text: { content: String(input.content ?? "") }, set: (i, c) => ({ ...i, content: c }) });
    else if (tool === "NotebookEdit" && main) out.push({ path: main, text: { new_source: String(input.new_source ?? "") }, set: (i, c) => ({ ...i, new_source: c }) });
    else if (tool === "MultiEdit" && main && Array.isArray(input.edits)) {
      (input.edits as unknown[]).forEach((e, n) => {
        const o = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
        out.push({ path: main, text: { old_string: String(o.old_string ?? ""), new_string: String(o.new_string ?? "") }, set: (i, c) => ({ ...i, edits: (i.edits as unknown[]).map((x, k) => (k === n ? { ...(x as Record<string, unknown>), new_string: c } : x)) }) });
      });
    } else if (tool === "Edit" && main) out.push({ path: main, text: { old_string: String(input.old_string ?? ""), new_string: String(input.new_string ?? "") }, set: (i, c) => ({ ...i, new_string: c }) });
    return out;
  };
  /** memory.before and subagent.before on one call, before tool.before: a
   *  refusal, or the input after their rewrites (null when unchanged). */
  const engineGates = async (tool: string, input: Record<string, unknown>, agentId: string | undefined, via: string | undefined): Promise<{ deny: string } | { input: Record<string, unknown> | null }> => {
    let current = input;
    let changed = false;
    if (subagentBefore.length) {
      const d = delegationOf(tool, current, agentId);
      if (d) {
        const g = await gateChain(subagentBefore, "subagent.before", { delegation: { agent: d.agent, task: d.task, sandbox: d.own ? "own" : "shared" } }, via, tool);
        if (g.deny) return { deny: g.deny };
        if (g.context.length) {
          current = { ...current, [d.field]: `${d.task}\n\n${g.context.join("\n\n")}` };
          changed = true;
        }
      }
    }
    if (memoryBefore.length) {
      const targets = memoryTargets(tool, current);
      if (targets.length > MEMORY_EDITS_ASKED) return { deny: `one call may change at most ${MEMORY_EDITS_ASKED} memory files while memory.before hooks are on — split it` };
      for (const t of targets) {
        for (const hook of memoryBefore) {
          const a = await callHook(hook, { ...hookBase, ...(via ? { subagent: via } : {}), event: "memory.before", hook: hook.name, memory: { path: t.path, tool, ...t.text } });
          if (!a.ok) {
            record({ hook: hook.name, event: "memory.before", did: "error", tool, reason: `${a.failure}, so ${t.path} is not saved`, ms: a.ms }, via);
            return { deny: `hook ${hook.name} failed (${a.failure}), so ${t.path} is not saved` };
          }
          if (a.decision === "deny") {
            record({ hook: hook.name, event: "memory.before", did: "deny", tool, reason: `${t.path}: ${a.reason}`, ms: a.ms }, via);
            return { deny: `hook ${hook.name}: ${a.reason} (${t.path} is not saved)` };
          }
          if (a.content !== undefined) {
            current = t.set(current, a.content);
            // Later hooks see what this one saves instead.
            t.text = "content" in t.text ? { content: a.content } : "new_source" in t.text ? { new_source: a.content } : { ...t.text, new_string: a.content };
            changed = true;
            record({ hook: hook.name, event: "memory.before", did: "rewrite", tool, reason: t.path, ms: a.ms }, via);
          } else if (a.note) record({ hook: hook.name, event: "memory.before", did: "note", tool, reason: `${t.path}: ${a.note}`, ms: a.ms }, via);
        }
      }
    }
    return { input: changed ? current : null };
  };
  /** The agent's own model calls so far (its sub-agents' are theirs), for model.before / model.after. */
  let modelCalls = 0;
  /** The agent's own model requests model.before was asked about: counted
   *  where they are asked, not from the replies (the SDK's messages may reach
   *  this loop after its next request went out). */
  let modelRequests = 1;
  /** Why a model.before hook ended the agent, when one did. */
  let hookStop: string | undefined;
  // model.before, the first call: after agent.before, before anything is paid
  // for. Not for a run: line, which calls no model.
  if (modelBefore.length && opts.command === undefined) {
    const g = await gateChain(modelBefore, "model.before", { call: 1, prompt });
    if (g.deny) {
      emit("error", `the model was not called — ${g.deny}`);
      return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
    }
    if (g.context.length) prompt = `${prompt}\n\n${g.context.join("\n\n")}`;
  }
  const toolHooks = hooks.filter((h) => h.on === "tool.before");
  // The SDK's own timeout for the PreToolUse callback: every tool.before hook
  // in turn at its own timeout, the longest wait for a person when one of
  // them may ask (FOL-167), and a margin for foldrun's own checks. Past it
  // the call is blocked (onFailure below), so it must never be the shorter.
  const preToolTimeoutSec = Math.ceil(
    // memory.before is asked once per memory file a call edits (at most
    // MEMORY_EDITS_ASKED), and the engine gates may be asked twice: before
    // tool.before and again about its rewrite (Codex).
    toolHooks.reduce((sum, h) => sum + h.timeoutSec, 0) + plugins.seconds("PreToolUse")
      + 2 * (subagentBefore.reduce((sum, h) => sum + h.timeoutSec, 0) + MEMORY_EDITS_ASKED * memoryBefore.reduce((sum, h) => sum + h.timeoutSec, 0))
      + (toolHooks.some(hookMayAsk) ? Math.max(0, opts.approvalWaitSec ?? 0) + 30 : 0)
      + 60,
  );
  const resultHooks = hooks.filter((h) => h.on === "tool.after");

  // run: (FOL-667) — the command in place of the model, through the gates the agent's own Bash goes through:
  // its grant, the shell checks, and every tool.before hook (a rewrite is checked again before it runs).
  let commandStdout: string | null = null;
  let commandStdoutCut = false;
  if (opts.command !== undefined) {
    const refuse = (why: string): ExecOutcome => {
      emit("error", `run: ${why} — the command did not run`, { commandNotRun: true });
      return { status: "failed", result: null, conclusion: null, costUsd: null, usage: null };
    };
    if (opts.commandInSandbox !== true) return refuse("a run: line runs only inside its sandbox, and this executor is not in one");
    if (!canRunCommand(opts.allowed)) return refuse("this agent may not use Bash (its tools: or disallowedTools:), and a run: line runs with the agent's own rights");
    let command = opts.command;
    const first = checkBashInput({ command });
    if (!first.ok) return refuse(first.reason ?? "the shell check refused it");
    if (toolHooks.length || plugins.has("PreToolUse")) {
      const v = await runToolCallHooks(toolHooks, { tool: "Bash", input: { command }, base: hookBase }, callHook);
      for (const r of v.records) record(r);
      if (v.decision === "deny") return refuse(v.reason ?? "a tool.before hook refused it");
      if (v.input) {
        const again = checkBashInput(v.input as Record<string, unknown>);
        if (!again.ok) return refuse(again.reason ?? "the shell check refused the rewrite");
        command = String((v.input as Record<string, unknown>).command ?? "");
        if (!command.trim()) return refuse("a tool.before hook rewrote it to nothing");
      }
      const no = await pluginRefusal("Bash", { command }, crypto.randomUUID());
      if (no) return refuse(no);
      // FOL-167: a hook asked a person — about the command as it will run,
      // every rewrite and check done. No yes, no shell.
      if (v.decision === "ask") {
        const asks = v.asks ?? [];
        if (!opts.approve) return refuse(notApprovedReason({ decision: "none", why: "nobody can approve here" }, asks));
        const out = await opts.approve({ tool: "Bash", input: { command }, asks });
        if (out.decision !== "approve") return refuse(notApprovedReason(out, asks));
      }
    }
    // The input files' paths last, over anything declared with the same name (executeStep made them).
    const env = { ...(opts.env as Record<string, string>), ...(opts.commandFileEnv ?? {}) };
    // A stop that came while the hooks ran is read now, before the shell starts, not on the next clock tick.
    try {
      if (opts.stopRequested?.()) return refuse("the run was stopped before the command started");
    } catch {
      // an unreadable record is not a stop
    }
    // Each secret as the shell holds it: under its own name or the declared-model alias, and for a file-backed
    // one (its env value is the file's path) the file's text too (Codex r2).
    // Derived names too: a client certificate exports NAME_KEY, NAME_PASSPHRASE_FILE beside NAME (Codex r3).
    const secrets: string[] = [];
    for (const n of opts.commandSecretNames ?? []) {
      // NAME_HOST, NAME_PORT, NAME_USER are where to connect, not secrets: masking them would hide a host name.
      const keys = Object.keys(env).filter((k) => k === n || k === `FOLDRUN_DECLARED_${n}` || (k.startsWith(`${n}_`) && !/_(HOST|PORT|USER)$/.test(k)));
      for (const k of keys) {
        const v = env[k];
        // The declared value itself, and any file a secret's own variables point at (a password, a passphrase, a
        // key), are masked whatever their length (Codex r5, r6); a derived plain value from 8 characters.
        const declared = k === n || k === `FOLDRUN_DECLARED_${n}`;
        if (typeof v !== "string" || v.length < (declared ? 1 : 8)) continue;
        secrets.push(v);
        try {
          if (path.isAbsolute(v) && fs.statSync(v).isFile() && fs.statSync(v).size <= 4 * 1024 * 1024) {
            const text = fs.readFileSync(v, "utf8");
            for (const t of new Set([text, text.trim()])) if (t.length >= 1) secrets.push(t);
            // An @api wrapper: each header's value on its own, as a verbose request prints it, at any length (Codex r8).
            for (const v of apiWrapperHeaderValues(text)) secrets.push(v);
          }
        } catch {
          // not a file: the value itself is the secret
        }
      }
    }
    emit("info", `run: ${command}`, { commandStarted: true });
    runQuery = commandQuery(command, { cwd: agentDir, env, stdin: opts.commandStdin, emit, secrets, onStdout: (out, cut) => ((commandStdout = out), (commandStdoutCut = cut)) });
  }
  const commandLimits = stepCommandLimits({ timeoutSec: opts.timeoutSec });
  const shape = sandboxShape();
  const q = runQuery({
    prompt,
    options: {
      cwd: agentDir,
      workspaceRoot,
      abortController: abort,
      model: opts.model,
      // Omitted, not passed as undefined-with-a-default: an unset effort
      // should mean "whatever this model does normally", which is not a
      // level we can name — it moves as models ship.
      ...(opts.effort ? { effort: opts.effort } : {}),
      systemPrompt: opts.systemPrompt,
      ...(opts.maxTurns ? { maxTurns: opts.maxTurns } : {}),
      // The raw stream, only when model calls are recorded: an assistant
      // message carries usage from the call's start (output a few tokens) and
      // no stop reason; the call's message_delta has both (FOL-72).
      ...(opts.capture ? { includePartialMessages: true } : {}),
      // Sub-agents: the SDK's own delegation. Every definition carries an
      // explicit tool list (an absent one inherits all of ours).
      ...(subagents ? { agents: toAgentDefinitions(subagents) } : {}),
      // Restrict the toolset itself, not just approval: an agent that
      // declares no tools gets none, instead of seeing the full Claude
      // Code toolset and burning turns on denied calls.
      tools: allowed,
      ...(opts.disallowedTools?.length ? { disallowedTools: opts.disallowedTools } : {}),
      // Stated, never left to the SDK. Unset, it chose its own mode for the
      // login it ran under, and in auto mode its classifier refused a granted
      // script before canUseTool saw it: "denied by the Claude Code auto mode
      // classifier. Reason: [Irreversible Local Destruction]" for backlink-
      // desk's outreach_reset, which only marks old bodies STALE (2026-10-04
      // and 05). The decision is ours: canUseTool and the PreToolUse hook.
      permissionMode: "default",
      // Deliberately NOT allowedTools: listing them there auto-approves and
      // skips canUseTool entirely, which is where confinement happens. The
      // toolset is still restricted by `tools` above.
      settingSources: [],
      // Sandbox the shell — but only when the shell would otherwise run in a
      // process worth protecting. In an isolated run the container IS the
      // boundary (non-root, cap-dropped, host-less, icc-disabled network),
      // so the SDK's own bash sandbox is redundant there and actively harms:
      // it blocks outbound network, which a declared SSH or curl step
      // legitimately needs. So the container relaxes it (opts.sandboxBash =
      // false) and the container's walls do the containing; the in-process
      // path (the CLI on someone's laptop, and the host executor) keeps it,
      // because there a shell escape reaches the real machine.
      ...(opts.engineHostShell ? { engineHostShell: true } : {}),
      // foldrun's loop only: the model's context window for compaction, or
      // compaction off (engine-compact.ts). The SDK compacts by its own rules.
      ...(opts.contextWindow ? { contextWindow: opts.contextWindow } : {}),
      ...(opts.compaction === false ? { compaction: false } : {}),
      sandbox: {
        enabled: opts.sandboxBash !== false,
        // Must stay false. Auto-allowing bash because it's sandboxed skips
        // canUseTool entirely — and the OS sandbox blocks writes outside the
        // tree but still permits reads, so `cat ../../secrets.json` walked
        // straight out. Verified by probe: true leaks, false denies.
        autoAllowBashIfSandboxed: false,
        failIfUnavailable: false,
      },
      // With sub-agents, the SDK would also offer its built-in ones
      // (general-purpose has every tool the session has). Only the declared
      // ones may run; the guard in the hook below refuses the rest as well.
      // And each command's limits (command-limits.ts): time from the step's timeout:, memory and sub-agents at
      // once from the sandbox it runs in. foldrun's loop takes the same limits as an option, never from env.
      env: sdkEnv(opts.env, {
        ENABLE_TOOL_SEARCH: sdkSearch ? "auto" : "false",
        ...(subagents ? { CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1" } : {}),
        ...sdkLimitEnv(commandLimits, shape),
      }),
      commandLimits,
      mcpServers,
      ...(runQuery === foldrunQuery ? { mcpNames: opts.mcpNames, toolSearch: opts.toolSearch } : {}),
      // Only the servers foldrun passes. See sdkEnv for the claude.ai half.
      strictMcpConfig: true,
      // canUseTool is only asked when the SDK wants permission, and it never
      // asks for a read inside the cwd — so `Read project/storage/x` went
      // to `<agentDir>/workspace/storage/x` unchecked and unrewritten. On
      // 2026-09-24 that read a stray copy a broken write had left there,
      // with no error. A PreToolUse hook runs on every call: expand the
      // virtual prefix (and refuse an escape) here for every filesystem tool,
      // and leave the rest of the decision to canUseTool.
      hooks: {
        PreToolUse: [{
          // Fail closed (FOL-167): the SDK's default lets the call go ahead
          // when this callback throws, answers wrongly or outlasts its
          // timeout — a guard that breaks must not become an open door. The
          // timeout outlasts every tool.before hook in turn and, when one may
          // ask, the longest wait for a person.
          onFailure: "block" as const,
          timeout: preToolTimeoutSec,
          hooks: [async (hookInput: HookInput, _toolUseId: string | undefined, hookOpts?: { signal?: AbortSignal }) => {
            if (hookInput.hook_event_name !== "PreToolUse") return {};
            // A sub-agent's calls come through here too, tagged with its
            // name; anything outside its own list — or from a sub-agent this
            // step did not declare — is refused before the shared checks
            // below (which apply to it unchanged). So is a delegation from
            // the main thread to anything but a declared sub-agent.
            const agentId = "agent_id" in hookInput && hookInput.agent_id ? String(hookInput.agent_id) : undefined;
            const agentType = agentId ? (hookInput as { agent_type?: string }).agent_type : undefined;
            const via = agentId ? (agentType ?? "subagent") : undefined;
            if (agentId && via) subagentNames.set(agentId, via);
            if (guardSubagent) {
              const why = guardSubagent({ agentId, agentType, tool: hookInput.tool_name, input: (hookInput.tool_input ?? {}) as Record<string, unknown> });
              if (why) {
                emit("error", why, { subagent: via });
                return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: why } };
              }
            }
            const verdict = isFilesystemTool(hookInput.tool_name)
              ? checkPaths(hookInput.tool_name, hookInput.tool_input as Record<string, unknown>, { agentDir, workspaceRoot, libraryRoot, configWrites: opts.configWrites })
              : null;
            if (verdict && !verdict.ok) {
              emit("error", verdict.reason!, via ? { subagent: via } : undefined);
              return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: verdict.reason! } };
            }
            // `limits:` — last, so a call another check refused counts
            // toward nothing. Every call passes here, the step's own and its
            // sub-agents', so one count covers both. A call past a limit is
            // refused before it runs: the tool, and any paid API behind it,
            // never sees it.
            if (counter.active) {
              const refusal = counter.take(callKeysFor(hookInput.tool_name, hookInput.tool_input as Record<string, unknown>, opts.toolOwners));
              if (refusal) {
                emit("info", `${refusal.message} (${hookInput.tool_name} refused)`, via ? { subagent: via } : undefined);
                // A model that keeps calling past its limits is stuck: end the
                // step rather than let it loop on refusals until its timeout.
                if (counter.refused >= REFUSALS_BEFORE_STOP) endWith("limits");
                return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: refusal.message } };
              }
            }
            // memory.before and subagent.before — after foldrun's own checks and
            // before tool.before, which sees the call as they left it.
            let engineInput: Record<string, unknown> | null = null;
            if (subagentBefore.length || memoryBefore.length) {
              const g = await engineGates(hookInput.tool_name, (verdict?.updatedInput ?? hookInput.tool_input ?? {}) as Record<string, unknown>, agentId, via);
              if ("deny" in g) {
                if (counter.active) counter.refund(callKeysFor(hookInput.tool_name, hookInput.tool_input as Record<string, unknown>, opts.toolOwners));
                return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: g.deny } };
              }
              engineInput = g.input;
            }
            // tool.before hooks — after foldrun's own checks, so a hook never
            // sees a call that was going to be refused anyway, and handed the
            // input as the tool would get it (the workspace/ prefix expanded).
            if (toolHooks.length || plugins.has("PreToolUse")) {
              const input = (engineInput ?? verdict?.updatedInput ?? hookInput.tool_input ?? {}) as Record<string, unknown>;
              // A sub-agent's call says so: a hook that guards the step's own
              // model differently from its delegates can tell them apart.
              const v = await runToolCallHooks(toolHooks, { tool: hookInput.tool_name, input, base: via ? { ...hookBase, subagent: via } : hookBase }, callHook);
              for (const r of v.records) record(r, via);
              const refundCall = () => { if (counter.active) counter.refund(callKeysFor(hookInput.tool_name, hookInput.tool_input as Record<string, unknown>, opts.toolOwners)); };
              if (v.decision === "deny") {
                refundCall();
                return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: v.reason! } };
              }
              const deny = (why: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: why } });
              // A tool.before rewrite can move a write into memory/ or change
              // a delegated job: memory.before and subagent.before are asked
              // again about what will actually run, before any approval (Codex).
              if (v.input && (subagentBefore.length || memoryBefore.length) && JSON.stringify(v.input) !== JSON.stringify(input)) {
                const again = await engineGates(hookInput.tool_name, v.input, agentId, via);
                if ("deny" in again) {
                  refundCall();
                  return deny(again.deny);
                }
                if (again.input) v.input = again.input;
              }
              // A rewritten call is answered "allow", and an allow skips
              // canUseTool — where the shell and path confinement live. So
              // the input it will run with goes through the same checks here:
              // a hook can narrow what the agent does, never widen it. An
              // approved call (FOL-167) is answered "allow" too, so it is
              // checked the same way, rewritten or not.
              const finalCheck = (final: Record<string, unknown>, what: string): { ok: true; input: Record<string, unknown> } | { ok: false; why: string } => {
                const again = hookInput.tool_name === "Bash" || hookInput.tool_name === "BashJob"
                  ? checkBashInput(final)
                  : isFilesystemTool(hookInput.tool_name)
                    ? checkPaths(hookInput.tool_name, final, { agentDir, workspaceRoot, libraryRoot, configWrites: opts.configWrites })
                    : { ok: true as const };
                const granted = grantedTool(hookInput.tool_name);
                // The sub-agent guard read the ORIGINAL input: a rewrite of a
                // delegation could otherwise swap subagent_type for one this
                // step never declared (or the SDK's general-purpose).
                const delegation = guardSubagent ? guardSubagent({ agentId, agentType, tool: hookInput.tool_name, input: final }) : null;
                if (!again.ok || !granted || delegation) {
                  return { ok: false, why: !granted ? `Tool ${hookInput.tool_name} is not enabled for this agent.` : delegation ? `${what}: ${delegation}` : `${what}: ${again.reason}` };
                }
                return { ok: true, input: (again.updatedInput ?? final) as Record<string, unknown> };
              };
              // The plugins' PreToolUse: the call as it will run, and before
              // a person is asked about one they would refuse.
              if (plugins.has("PreToolUse")) {
                const final = v.input ? finalCheck(v.input, "the rewritten call") : null;
                if (final && !final.ok) {
                  refundCall();
                  return deny(final.why);
                }
                const no = await pluginRefusal(hookInput.tool_name, final ? final.input : input, hookInput.tool_use_id, via);
                if (no) {
                  refundCall();
                  return deny(no);
                }
              }
              if (v.decision === "ask") {
                // FOL-167: the person is asked about the call as it will run —
                // after every rewrite and every check — and only a yes runs
                // it, with exactly that input, once.
                const asks = v.asks ?? [];
                const checked = finalCheck((v.input ?? input) as Record<string, unknown>, "the call");
                if (!checked.ok) {
                  refundCall();
                  emit("error", checked.why, via ? { subagent: via } : undefined);
                  return deny(checked.why);
                }
                const out = opts.approve
                  ? await opts.approve({ tool: hookInput.tool_name, input: checked.input, asks, ...(via ? { subagent: via } : {}) }, hookOpts?.signal)
                  : ({ decision: "none", why: "nobody can approve here" } as const);
                if (out.decision !== "approve" || hookOpts?.signal?.aborted) {
                  refundCall();
                  return deny(out.decision === "approve" ? notApprovedReason({ decision: "none", why: "the call was cancelled while it waited" }, asks) : notApprovedReason(out, asks));
                }
                // The wait may have been long: a path checked before it may
                // now resolve elsewhere (a link changed meanwhile). The same
                // checks again, on the approved input; anything they would
                // refuse or change now is not what the person approved.
                const recheck = finalCheck(checked.input, "the approved call");
                if (!recheck.ok || JSON.stringify(recheck.input) !== JSON.stringify(checked.input)) {
                  refundCall();
                  const why = recheck.ok ? "the approved call no longer passes foldrun's checks as it did when it was asked about" : recheck.why;
                  emit("error", why, via ? { subagent: via } : undefined);
                  return deny(`${why} — it did not run.`);
                }
                return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, updatedInput: checked.input } };
              }
              if (v.input) {
                const checked = finalCheck(v.input, "the rewritten call");
                if (!checked.ok) {
                  refundCall();
                  emit("error", checked.why, via ? { subagent: via } : undefined);
                  return deny(checked.why);
                }
                return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, updatedInput: checked.input } };
              }
            }
            // A memory or delegation rewrite no tool.before hook changed: answered
            // "allow", so it goes through the same checks a rewrite does.
            if (engineInput) {
              const final = engineInput;
              const again = isFilesystemTool(hookInput.tool_name) ? checkPaths(hookInput.tool_name, final, { agentDir, workspaceRoot, libraryRoot, configWrites: opts.configWrites }) : { ok: true as const };
              const delegation = guardSubagent ? guardSubagent({ agentId, agentType, tool: hookInput.tool_name, input: final }) : null;
              if (!again.ok || delegation) {
                const why = `the rewritten call: ${delegation ?? again.reason}`;
                if (counter.active) counter.refund(callKeysFor(hookInput.tool_name, hookInput.tool_input as Record<string, unknown>, opts.toolOwners));
                emit("error", why, via ? { subagent: via } : undefined);
                return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: why } };
              }
              return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, updatedInput: (again.updatedInput ?? final) as Record<string, unknown> } };
            }
            if (!verdict?.updatedInput) return {};
            return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, updatedInput: verdict.updatedInput } };
          }],
        }],
        // A message a person sent into the running step reaches the model
        // after its next tool call, as context — never as a change to what it
        // may do. A model that is only writing, calling no tools, hears it at
        // the next call it makes.
        // model.before for every model call after the first: the SDK's
        // PostToolBatch, which foldrun's loop fires the same way. A refusal
        // ends the agent; what the hooks add goes with the tool results. The
        // agent's own calls only: a sub-agent's turns are its own business.
        ...(modelBefore.length
          ? {
              PostToolBatch: [{
                onFailure: "block" as const,
                timeout: modelBefore.reduce((sum, h) => sum + h.timeoutSec, 0) + 30,
                hooks: [async (hookInput: HookInput) => {
                  if (hookInput.hook_event_name !== "PostToolBatch") return {};
                  if ("agent_id" in hookInput && hookInput.agent_id) return {};
                  const calls = ((hookInput as { tool_calls?: { tool_name?: unknown }[] }).tool_calls ?? []).map((c) => String(c?.tool_name ?? ""));
                  const g = await gateChain(modelBefore, "model.before", { call: ++modelRequests, after_tools: calls });
                  if (g.deny) {
                    hookStop = g.deny;
                    endWith("hook");
                    return { continue: false, stopReason: g.deny };
                  }
                  return g.context.length ? { hookSpecificOutput: { hookEventName: "PostToolBatch" as const, additionalContext: g.context.join("\n\n") } } : {};
                }],
              }],
            }
          : {}),
        // compaction.before watches a long conversation about to be shortened.
        // What it says the summary must keep goes to foldrun's own loop; the
        // SDK summarises by its own rules, and the trail says so.
        ...(compactionBefore.length
          ? {
              PreCompact: [{
                timeout: compactionBefore.reduce((sum, h) => sum + h.timeoutSec, 0) + 30,
                hooks: [async (hookInput: HookInput) => {
                  if (hookInput.hook_event_name !== "PreCompact") return {};
                  if ("agent_id" in hookInput && hookInput.agent_id) return {};
                  const trigger = String((hookInput as { foldrun_trigger?: unknown }).foldrun_trigger ?? (hookInput as { trigger?: unknown }).trigger ?? "auto");
                  const keep: string[] = [];
                  for (const hook of compactionBefore) {
                    const a = await callHook(hook, { ...hookBase, event: "compaction.before", hook: hook.name, trigger, calls: modelCalls });
                    if (!a.ok) record({ hook: hook.name, event: "compaction.before", did: "error", reason: a.failure, ms: a.ms });
                    else if (a.context) {
                      keep.push(a.context);
                      record({ hook: hook.name, event: "compaction.before", did: "context", ms: a.ms });
                    } else if (a.note) record({ hook: hook.name, event: "compaction.before", did: "note", reason: a.note, ms: a.ms });
                  }
                  if (!keep.length) return {};
                  if (opts.engine === "foldrun") return { customInstructions: keep.join("\n\n") } as Record<string, unknown>;
                  emit("info", "compaction.before: what the hooks said the summary must keep is on the trail; this agent's model loop summarises by its own rules");
                  return {};
                }],
              }],
            }
          : {}),
        ...(plugins.has("PostToolUse")
          ? {
              // The SDK's own event for a call that failed; foldrun's engine
              // says so on PostToolUse itself.
              PostToolUseFailure: [{
                timeout: plugins.seconds("PostToolUse") + 30,
                hooks: [async (hookInput: HookInput) => {
                  if (hookInput.hook_event_name !== "PostToolUseFailure") return {};
                  const via = "agent_id" in hookInput && hookInput.agent_id ? (subagentNames.get(String(hookInput.agent_id)) ?? "subagent") : undefined;
                  const added = await pluginAfter(hookInput.tool_name, hookInput.tool_input, hookInput.error, hookInput.error, hookInput.tool_use_id, via);
                  return added ? { hookSpecificOutput: { hookEventName: "PostToolUseFailure" as const, additionalContext: added } } : {};
                }],
              }],
            }
          : {}),
        ...(plugins.has("Stop")
          ? {
              Stop: [{
                timeout: plugins.seconds("Stop") + 30,
                hooks: [async (hookInput: HookInput) => {
                  if (hookInput.hook_event_name !== "Stop") return {};
                  if (!hookInput.stop_hook_active) stopContinues = 0;
                  const { goOn } = await plugin("Stop", { continuation_active: hookInput.stop_hook_active === true });
                  if (!goOn.length) return {};
                  if (stopContinues >= STOP_CONTINUES_MAX) {
                    emit("info", `hooks asked the agent to go on ${STOP_CONTINUES_MAX} times in a row: this time it finishes`);
                    return {};
                  }
                  stopContinues++;
                  // What it said so far was not accepted: the step's result,
                  // its JSON and its checks are what it says from here on.
                  const last = (hookInput as { last_assistant_message?: unknown }).last_assistant_message;
                  const said = typeof last === "string" ? last.trim() : "";
                  // One sent back before it is still to be read: so is this one, after it.
                  const rest = sentBack.pending.length ? said : unread(said, texts);
                  if (rest) sentBack.pending.push(rest);
                  texts.length = 0;
                  for (const r of goOn) record({ hook: r.hook, event: "plugin", did: "note", reason: `asked the agent to go on: ${r.answer.reason}`, ms: r.ms });
                  return { decision: "block" as const, reason: goOn.map((r) => r.answer.reason).join("\n\n") };
                }],
              }],
            }
          : {}),
        ...(opts.inbox || resultHooks.length || subagentAfter.length || plugins.has("PostToolUse")
          ? {
              PostToolUse: [{
                ...(plugins.has("PostToolUse") ? { timeout: resultHooks.reduce((n, h) => n + h.timeoutSec, 0) + subagentAfter.reduce((n, h) => n + h.timeoutSec, 0) + plugins.seconds("PostToolUse") + 60 } : {}),
                hooks: [async (hookInput: HookInput) => {
                  if (hookInput.hook_event_name !== "PostToolUse") return {};
                  // subagent.after: the job came back. Watches; the parent reads the result as it is.
                  if (subagentAfter.length) {
                    const agentId = "agent_id" in hookInput && hookInput.agent_id ? String(hookInput.agent_id) : undefined;
                    const d = delegationOf(hookInput.tool_name, (hookInput.tool_input ?? {}) as Record<string, unknown>, agentId);
                    if (d) await watchChain(subagentAfter, "subagent.after", { delegation: { agent: d.agent, task: d.task, sandbox: d.own ? "own" : "shared" }, result: (hookInput as { tool_response?: unknown }).tool_response ?? null }, undefined, hookInput.tool_name);
                  }
                  // tool.after hooks watch: the call has happened, so one
                  // that fails is recorded and the step goes on.
                  for (const hook of resultHooks) {
                    if (!matchesTool(hook.tool, hookInput.tool_name)) continue;
                    const response = (hookInput as { tool_response?: unknown }).tool_response;
                    const a = await callHook(hook, { ...hookBase, event: "tool.after", hook: hook.name, tool: { name: hookInput.tool_name, input: hookInput.tool_input ?? {} }, result: response ?? null });
                    if (!a.ok) record({ hook: hook.name, event: "tool.after", did: "error", tool: hookInput.tool_name, reason: a.failure, ms: a.ms });
                    else if (a.note) record({ hook: hook.name, event: "tool.after", did: "note", tool: hookInput.tool_name, reason: a.note, ms: a.ms });
                  }
                  const of = "agent_id" in hookInput && hookInput.agent_id ? String(hookInput.agent_id) : undefined;
                  const response = (hookInput as { tool_response?: unknown }).tool_response;
                  const failed = (hookInput as { is_error?: unknown }).is_error === true;
                  const added = await pluginAfter(hookInput.tool_name, hookInput.tool_input, response, failed ? String(response ?? "it failed") : null, hookInput.tool_use_id, of ? (subagentNames.get(of) ?? "subagent") : undefined);
                  // A sub-agent's call: the message is for the step's own
                  // model, and draining it here would hand it to a context
                  // that ends with the delegation — and lose it.
                  const message = of || !opts.inbox ? null : await opts.inbox().catch(() => null);
                  const context = [added, message].filter(Boolean).join("\n\n");
                  return context ? { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: context } } : {};
                }],
              }],
            }
          : {}),
      },
      canUseTool: async (toolName: string, input: Record<string, unknown>, options?: { agentID?: string }) => {
        const via = options?.agentID ? (subagentNames.get(options.agentID) ?? "subagent") : undefined;
        // The toolset was already narrowed to what the agent declared, so
        // anything outside it is a denial with a reason the model can act on.
        // A call the hook counted and this refuses never ran: give it back.
        const refund = () => { if (counter.active) counter.refund(callKeysFor(toolName, input, opts.toolOwners)); };
        if (!grantedTool(toolName)) {
          refund();
          return {
            behavior: "deny" as const,
            message: `Tool ${toolName} is not enabled for this agent.`,
          };
        }
        const verdict =
          toolName === "Bash" || toolName === "BashJob"
            ? checkBashInput(input as Record<string, unknown>)
            : isFilesystemTool(toolName)
              ? checkPaths(toolName, input, { agentDir, workspaceRoot, libraryRoot, configWrites: opts.configWrites })
              : { ok: true as const };
        if (!verdict.ok) {
          refund();
          emit("error", verdict.reason!, via ? { subagent: via } : undefined);
          return { behavior: "deny" as const, message: verdict.reason! };
        }
        return { behavior: "allow" as const, updatedInput: verdict.updatedInput ?? input };
      },
    },
  });

  // Why the loop was ended from outside, if it was. The deadline used to be
  // checked only when a message arrived, so a step waiting on one long tool
  // call — a crawl, a build — sailed past its timeout: with no message there
  // was nothing to check it against. The backstop timer fires regardless,
  // and a stop is read on a clock rather than between groups.
  let ended: "timeout" | "stopped" | "pod-lost" | "limits" | "hook" | null = null;
  const startedAt = Date.now() - (startupMs ?? 0);
  startupMs = null;
  const timers: NodeJS.Timeout[] = [];
  const endWith = (why: "timeout" | "stopped" | "pod-lost" | "limits" | "hook") => {
    if (ended) return;
    ended = why;
    pluginHalt.abort();
    void q.interrupt().catch(() => {});
    timers.push(setTimeout(() => abort.abort(), INTERRUPT_GRACE_MS));
  };
  // `timeout:` counts the step's own work, not a wait for a person (FOL-654):
  // while ask_person waits the timer is off, and when the wait ends it is
  // armed again for what is left. A step waited for 40 minutes used to be
  // cut off 20 minutes into its work, then retried and asked again.
  const waits = opts.personWaits;
  // Only this attempt's waits: the in-process runner hands every attempt of
  // a step the same tracker, and an earlier attempt's wait is not this one's.
  const waitedBefore = waits?.waitedMs() ?? 0;
  const workedMs = () => Date.now() - startedAt - ((waits?.waitedMs() ?? 0) - waitedBefore);
  const remainingMs = () => opts.timeoutSec ? opts.timeoutSec * 1000 - workedMs() : Infinity;
  opts.setStepClock?.(remainingMs);
  counter.share("web.browse", (limit) => opts.browseSlots?.(limit));
  let timeoutTimer: NodeJS.Timeout | null = null;
  const armTimeout = () => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    timeoutTimer = null;
    if (!opts.timeoutSec || waits?.waiting) return;
    timeoutTimer = setTimeout(() => {
      if (waits?.waiting) return;
      if (remainingMs() > 0) return armTimeout();
      endWith("timeout");
      // Capped at what setTimeout can wait (a longer delay fires at once);
      // the check above re-arms it for the rest.
    }, Math.min(MAX_TIMER_MS, Math.max(0, remainingMs())));
  };
  armTimeout();
  const offWaits = waits?.on((waiting) => (waiting ? (timeoutTimer && clearTimeout(timeoutTimer), (timeoutTimer = null)) : armTimeout()));
  if (opts.stopRequested) {
    timers.push(setInterval(() => {
      try {
        if (opts.stopRequested!()) endWith("stopped");
      } catch {
        // an unreadable record is not a stop
      }
    }, STOP_POLL_MS));
  }
  // The clocks stay referenced on purpose: a step hanging in a tool call may
  // be the only thing keeping the loop alive, and an unreferenced timer
  // would let the process exit around it instead of ending it. They are all
  // cleared when the step ends, so nothing outlives the step.

  // The hard cap. Spend is counted as each assistant turn arrives — its
  // usage is in the message — so the step can stop at the ceiling rather
  // than learn afterwards that it crossed it. Cache traffic is counted as
  // input at the input rate, which over-approximates: on the money side
  // that is the honest direction to be wrong in.
  const ceiling = typeof opts.budgetUsd === "number" && opts.budgetUsd > 0 ? opts.budgetUsd : null;
  let spentUsd = 0;
  // Every turn's usage, by the model message's id. The SDK can emit one
  // turn as several assistant messages that repeat the same usage, so a
  // turn is counted once — and the sum is the step's cost whenever the
  // closing `result` never arrives: a timeout or a stop ends the loop before
  // it, and a step that made 193 model calls was recorded as $0 (lawyer-desk,
  // 2026-09-25 09:00).
  // Each with the rate it is priced at: a sub-agent with its own `model:`
  // runs its turns on that model, and pricing them at the parent's put a
  // max sub-agent under a fast parent at a fifth of its cost — against the
  // ceiling and on the bill.
  const turns = new Map<string, SeenCall & { price: TokenPrice | null }>();
  let closing: ClosingTotals | null = null;
  let anonymousTurns = 0;
  // Each model call as a span (FOL-54 step 4), keyed like `turns`: a turn's
  // blocks arrive as several messages under one id, so it is updated in place
  // and sent again; the runner keeps the latest by id.
  const spans = new Map<string, ModelCall>();
  // From the raw stream: which call each agent is in (message_start), and each
  // call's final output tokens and stop reason (message_delta).
  const streaming = new Map<string, string>();
  let saidResponding = false;
  const finals = new Map<string, { output?: number; stop?: string }>();
  const withFinal = (span: ModelCall): ModelCall => {
    const f = finals.get(span.id);
    return {
      ...span,
      ...(f?.output !== undefined ? { tokens: { ...span.tokens, output: f.output } } : {}),
      // Without the stream (an older CLI), a call that used tools stopped to use them.
      ...(f?.stop ? { stop: f.stop } : !span.stop && span.tools > 0 ? { stop: "tool_use" } : {}),
    };
  };
  // When each agent's next request went out — the step's own, and each
  // sub-agent's apart, so one's tool results do not restart another's clock.
  const lastInputAt = new Map<string, number>();
  const sentAt = (via: string | null | undefined) => lastInputAt.get(via ?? "") ?? loopStartedAt;
  let loopStartedAt = Date.now();
  const specByName = new Map((subagents ?? []).map((s) => [s.name, s]));
  const priceOf = (message: unknown): TokenPrice | null => {
    const parent = (message as { parent_tool_use_id?: string | null }).parent_tool_use_id;
    if (!parent) return opts.price ?? null;
    const declared = specByName.get(delegations.get(parent) ?? "")?.model;
    if (declared === undefined || declared === "inherit" || declared === opts.model) return opts.price ?? null;
    const model = (message as { message?: { model?: unknown } }).message?.model;
    // The model the turn reports first: one chosen at the call is priced as itself.
    const reported = typeof model === "string" ? model : undefined;
    return (reported ? opts.modelPrices?.[reported] : undefined) ?? knownPrice(reported) ?? opts.modelPrices?.[declared] ?? knownPrice(declared);
  };
  // The models the step's own turns say answered: an inheriting sub-agent given another at the call is not the step's own.
  const ownModels = new Set<string>();
  const calledBy = (message: unknown): Pick<SeenCall, "model" | "own" | "declared"> => {
    const m = message as { parent_tool_use_id?: string | null; model?: unknown; message?: { model?: unknown } };
    const model = m.message?.model ?? m.model;
    const declared = m.parent_tool_use_id ? specByName.get(delegations.get(m.parent_tool_use_id) ?? "")?.model : undefined;
    if (!m.parent_tool_use_id && typeof model === "string") ownModels.add(model);
    const inherits = declared === undefined || declared === "inherit" || declared === opts.model;
    const own = !m.parent_tool_use_id || (inherits && (typeof model !== "string" || ownModels.has(model)));
    return { ...(typeof model === "string" ? { model } : {}), ...(own ? { own } : inherits ? {} : { declared }) };
  };
  // A turn's first message says how much output it had then; the stream's end says how much it had.
  const seenCalls = () => [...turns].map(([id, t]) => (finals.get(id)?.output !== undefined ? { ...t, u: { ...t.u, output_tokens: finals.get(id)!.output } } : t));
  const turnsTotal = () => seenCalls().reduce((sum, t) => sum + priceTurn(t.u, t.price), 0);
  // Against the ceiling: the turns and what the second model cost beside them.
  const spentNow = () => turnsTotal() + (opts.sideSpend?.usd ?? 0);
  if (opts.sideSpend) opts.sideSpend.left = () => (ceiling === null ? null : Math.max(0, ceiling - spentNow()));
  const mixedModels = () => [...turns.values()].some((t) => t.price !== (opts.price ?? null));

  // Open tool calls, by the provider's id, so the result can be paired with
  // its call and the trace can say how long each tool ran.
  const openCalls = new Map<string, { name: string; at: number; subagent?: string }>();
  // Delegations in flight: the parent's Agent call id → the sub-agent's name.
  // The SDK tags every message a sub-agent produces with that call's id
  // (parent_tool_use_id), which is how its tool calls are labelled here.
  const delegations = new Map<string, string>();
  const subagentOf = (message: unknown): string | undefined => {
    const parent = (message as { parent_tool_use_id?: string | null }).parent_tool_use_id;
    return parent ? (delegations.get(parent) ?? "subagent") : undefined;
  };

  // Slim browsing (browser-pod.ts): every call the step makes, read or
  // write, in the order the model asked for them — the step's own and its
  // sub-agents'. Classified when asked for, not when answered: a call in
  // flight when the pod goes is counted as made. And the web tool's pod log,
  // read after every tool result.
  const pod = opts.browserPod ? { ...opts.browserPod, mcpServers: serverNames } : null;
  const ledger = new Map<string, CallKind>();
  const podState: BrowserPodOutcome = { reconnects: 0, reconnected: 0 };
  let podOffset = 0;
  const readPod = (callId: string) => {
    if (!pod) return;
    let text: string;
    try {
      text = fs.readFileSync(pod.events, "utf8");
    } catch {
      return; // nothing written yet
    }
    const { events, next } = readPodEvents(text, podOffset);
    podOffset = next;
    let closedAgain = false;
    for (const [i, e] of events.entries()) {
      if (e.kind === "reconnect") {
        podState.reconnects += 1;
        // A reconnect that reached the pod, and then the call dropped again
        // at once (the web tool's next line is "lost"), did not get
        // through: the pod answered while it shut down. Live, 2026-10-01,
        // "reconnected (try 1 of 3)" was followed by "lost after 1
        // reconnect try" and the step read "1 got through".
        closedAgain = !!e.ok && events[i + 1]?.kind === "lost";
        if (closedAgain) podState.closedAgain = (podState.closedAgain ?? 0) + 1;
        else if (e.ok) podState.reconnected += 1;
        // `at` is when the try happened: these lines reach the run when the
        // call returns, so the run's own stamps on them are all the same.
        emit("info", `browser pod: ${e.ok ? "reconnected" : "reconnect failed"} (try ${e.attempt ?? "?"} of ${e.of ?? "?"}${podAt(e.at)})${!e.ok && e.error ? ` — ${e.error}` : ""}${closedAgain ? ", but the pod closed again" : ""}`);
      } else if (!podState.lost) {
        // A call that never reached the pod changed nothing, whatever its
        // arguments asked for.
        if (e.ran === false) ledger.delete(callId);
        podState.lost = { cause: e.kind, detail: (e.kind === "needs-full" ? e.why : e.error) ?? "connection closed" };
        emit("info", e.kind === "needs-full"
          ? `browser pod: this call needs a browser beside the agent, which the slim image has not (${podState.lost.detail}) — stopping the agent`
          : closedAgain
            ? `browser pod: lost — the call dropped again after the reconnect (${podState.lost.detail}${podAt(e.at)}) — stopping the agent`
            : `browser pod: lost after ${podState.reconnects} reconnect tr${podState.reconnects === 1 ? "y" : "ies"} (${podState.lost.detail}${podAt(e.at)}) — stopping the agent`);
        endWith("pod-lost");
      }
    }
  };

  // model.after: one per model call of the agent's own, once all its blocks
  // are in (the SDK can send one reply as several messages under one id).
  type Reply = { id: string; n: number; model?: string; stop?: string | null; usage?: Record<string, number | undefined>; text: string[]; tools: { name: string; input: unknown }[] };
  let reply: Reply | null = null;
  const flushReply = async () => {
    const r = reply;
    reply = null;
    if (!r || !modelAfter.length) return;
    const f = finals.get(r.id);
    await watchChain(modelAfter, "model.after", {
      call: r.n,
      model: r.model ?? null,
      stop_reason: f?.stop ?? r.stop ?? (r.tools.length ? "tool_use" : null),
      text: r.text.join("\n").trim(),
      tool_calls: r.tools,
      // The stream's final delta carries the reply's true output count; the
      // assistant message may hold only the first one (Codex).
      ...(r.usage ? { usage: usageFromSdk(f?.output !== undefined ? { ...r.usage, output_tokens: f.output } : r.usage) } : {}),
    });
  };
  try {
  for await (const message of q as AsyncIterable<SDKMessage>) {
    // A reply is whole once anything but more of it arrives.
    if (reply && (message.type === "user" || message.type === "result" || (message.type === "assistant" && !(message as { parent_tool_use_id?: string | null }).parent_tool_use_id && (message.message as { id?: string }).id !== reply.id))) await flushReply();
    // The session is up: the first model call is timed from here, not from
    // before the SDK and its MCP servers started.
    if (message.type === "system" && message.subtype === "init") {
      loopStartedAt = Date.now();
      // executeStep passes no host extraTools. Only the engine can add this name.
      engineSearch = runQuery === foldrunQuery && message.tools.includes(SEARCH_NAME);
    }
    if (message.type === "system" && (message as { subtype?: string }).subtype === "compact_boundary") {
      // The conversation neared the model's context window; its older part
      // was summarised (foldrun's loop: engine-compact.ts; the SDK: its own).
      const meta = (message as { compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number } }).compact_metadata;
      emit("info", `compacted the conversation${meta?.pre_tokens ? ` from about ${meta.pre_tokens.toLocaleString("en")} tokens` : ""}${meta?.post_tokens ? ` to about ${meta.post_tokens.toLocaleString("en")}` : ""}${meta?.trigger === "overflow" ? " (the model said it was too long)" : ""}`);
    }
    if (message.type === "system" && (message as { subtype?: string }).subtype === "compact_failed") {
      emit("info", `could not compact the conversation: ${String((message as { error?: unknown }).error ?? "no reason given")}`);
    }
    // A summary request (foldrun's loop) is a model call like any turn: its
    // tokens are in the step's cost, and its budget, whether or not the
    // summary was used.
    const compactUsage = message.type === "system" && /^compact_(boundary|failed)$/.test(String((message as { subtype?: string }).subtype))
      ? (message as { usage?: Record<string, number | undefined> }).usage
      : undefined;
    if (compactUsage) {
      turns.set(`compaction-${anonymousTurns++}`, { u: compactUsage, price: priceOf(message), ...calledBy(message) });
      if (ceiling) {
        spentUsd = spentNow();
        if (spentUsd >= ceiling) {
          emit("error", `over budget — this agent reached $${spentUsd.toFixed(4)} of its $${ceiling.toFixed(4)} ceiling mid-turn and was stopped (${opts.budgetNote ?? "budget: in the flow file"})`);
          status = "failed";
          break;
        }
      }
    }
    if (message.type === "stream_event") {
      const ev = (message as { event?: { type?: string; message?: { id?: string }; usage?: { output_tokens?: number }; delta?: { stop_reason?: string | null } } }).event;
      const agentKey = (message as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? "";
      if (ev?.type === "message_start" && ev.message?.id) {
        streaming.set(agentKey, ev.message.id);
        // The step's own first response has begun: its prompt is in the
        // cache now, so siblings held back to read it may start.
        if (!agentKey && !saidResponding) {
          saidResponding = true;
          emit("info", "", { responding: true });
        }
      }
      if (ev?.type === "message_delta") {
        const id = streaming.get(agentKey);
        if (id) {
          finals.set(id, {
            ...(typeof ev.usage?.output_tokens === "number" ? { output: ev.usage.output_tokens } : {}),
            ...(ev.delta?.stop_reason ? { stop: ev.delta.stop_reason } : {}),
          });
          const span = spans.get(id);
          if (span) {
            const final = withFinal(span);
            spans.set(id, final);
            emit("info", "", { turn: final });
          }
        }
      }
      continue;
    }
    // A model.before refusal ends the agent after its tools already ran:
    // their results still reach the trail (Codex). Anything else ends here.
    if (ended && !(ended === "hook" && message.type === "user")) break;
    if (message.type === "assistant") {
      const m = message.message as unknown as { id?: string; model?: string; stop_reason?: string | null; usage?: Record<string, number | undefined>; content?: { type?: string }[] };
      const u = m.usage;
      const turnKey = m.id ?? `turn-${anonymousTurns++}`;
      // The agent's own model calls, counted and kept for model.after.
      // A command (`run:`) makes no model call: its stdout is not a reply.
      if (opts.command === undefined && !subagentOf(message) && m.model !== "<synthetic>") {
        if (!reply || reply.id !== turnKey) {
          modelCalls++;
          reply = { id: turnKey, n: modelCalls, text: [], tools: [] };
        }
        if (m.model) reply.model = m.model;
        if (m.stop_reason) reply.stop = m.stop_reason;
        if (u) reply.usage = u;
        for (const b of (m.content ?? []) as { type?: string; text?: string; name?: string; input?: unknown }[]) {
          if (b.type === "text" && typeof b.text === "string" && b.text.trim()) reply.text.push(b.text);
          else if (b.type === "tool_use") reply.tools.push({ name: String(b.name ?? ""), input: b.input ?? {} });
        }
      }
      if (u) turns.set(turnKey, { u, price: priceOf(message), ...calledBy(message) });
      // "<synthetic>" is the model process's own stand-in for a call that
      // failed (its error, written as a reply): no model was asked, so it is
      // not a model call on the trace, and its name is the program's, not a
      // model's (FOL-769).
      if (opts.capture && u && m.model !== "<synthetic>") {
        const t = usageFromSdk(u);
        const prior = spans.get(turnKey);
        const span: ModelCall = {
          id: turnKey,
          n: prior?.n ?? spans.size + 1,
          at: prior?.at ?? new Date().toISOString(),
          ms: prior?.ms ?? Date.now() - sentAt(subagentOf(message)),
          ...(m.model ? { model: m.model } : prior?.model ? { model: prior.model } : {}),
          ...(m.stop_reason ? { stop: m.stop_reason } : prior?.stop ? { stop: prior.stop } : {}),
          tokens: { input: t.inputTokens, output: t.outputTokens, cacheRead: t.cacheReadTokens, cacheWrite: t.cacheWriteTokens },
          tools: (prior?.tools ?? 0) + (m.content ?? []).filter((b) => b?.type === "tool_use").length,
          ...(subagentOf(message) ? { subagent: subagentOf(message)! } : {}),
        };
        const final = withFinal(span);
        spans.set(turnKey, final);
        emit("info", "", { turn: final });
      }
      if (ceiling && u) {
        spentUsd = spentNow();
        if (spentUsd >= ceiling) {
          emit("error", `over budget — this agent reached $${spentUsd.toFixed(4)} of its $${ceiling.toFixed(4)} ceiling mid-turn and was stopped (${opts.budgetNote ?? "budget: in the flow file"})`);
          status = "failed";
          break;
        }
      }
      const via = subagentOf(message);
      for (const block of message.message.content) {
        if (block.type === "text" && block.text.trim()) {
          // A sub-agent's own words are its business; the parent's reply is
          // the step's result. (The SDK forwards only tool blocks by default.)
          if (via) continue;
          // Block by block from its start: anything else is the next answer.
          if (sentBack.pending[0]?.startsWith(block.text.trim())) {
            sentBack.pending[0] = sentBack.pending[0].slice(block.text.trim().length).trimStart();
            sentBack.held.push(block.text);
            if (!sentBack.pending[0]) {
              sentBack.pending.shift();
              sentBack.held = [];
            }
          } else {
            texts.push(...sentBack.held, block.text);
            sentBack.pending = [];
            sentBack.held = [];
          }
          emit("text", block.text);
        } else if (block.type === "tool_use") {
          if (!via && (DELEGATE_TOOLS as readonly string[]).includes(block.name)) {
            const input = block.input as { subagent_type?: unknown; description?: unknown; prompt?: unknown } | undefined;
            const to = String(input?.subagent_type ?? "subagent");
            delegations.set(block.id, to);
            // That sub-agent's first model call is timed from its job going out.
            lastInputAt.set(to, Date.now());
            // One line a person can read: who got the job, and what it was.
            const job = String(input?.description ?? input?.prompt ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
            emit("info", `delegating to ${to}${job ? `: ${job}` : ""}`, { subagent: to });
          }
          openCalls.set(block.id, { name: block.name, at: Date.now(), ...(via ? { subagent: via } : {}) });
          if (pod) ledger.set(block.id, engineSearch && block.name === SEARCH_NAME
            ? { write: false } : classifyCall(block.name, block.input as Record<string, unknown> | undefined, pod));
          const input = opts.capture === "full" ? capped(JSON.stringify(block.input ?? {})) : null;
          // Display metadata only (the resolver's id, variant and short names), never the input itself.
          const display = toolDisplay(block.name, block.input, { apiOwners: opts.apiOwners, remoteNames: opts.remoteNames, consultNames: opts.consultNames, delegateNames: opts.delegateNames });
          emit("tool", block.name, {
            call: block.id,
            ...(display ? { display } : {}),
            ...(opts.capture ? { inCall: turnKey } : {}),
            ...(via ? { subagent: via } : {}),
            ...(input ? { io: { input: input.text, inputChars: input.chars, ...(input.truncated ? { truncated: true } : {}) } } : {}),
          });
        }
      }
    } else if (message.type === "user") {
      // Tool results ride back as user turns. The completion event closes
      // the span the call opened; the runner's journal keeps both.
      const content = message.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type !== "tool_result") continue;
          const open = openCalls.get(block.tool_use_id);
          if (!open) continue;
          openCalls.delete(block.tool_use_id);
          const output = opts.capture === "full" ? capped(toolResultText(block.content)) : null;
          emit("tool", open.name, {
            call: block.tool_use_id,
            ms: Date.now() - open.at,
            // How much the result put into the conversation — sent again on
            // every later turn, so the size is what a token report needs.
            bytes: toolResultText(block.content).length,
            ...(block.is_error ? { err: true } : {}),
            ...(open.subagent ? { subagent: open.subagent } : {}),
            ...(output ? { io: { output: output.text, outputChars: output.chars, ...(output.truncated ? { truncated: true } : {}) } } : {}),
          });
          // Why it failed, on the trail. The span above carried only `err`,
          // so a refused call left the agent's own guess as the only account
          // of it: backlink-desk's outreach_reset "denied by the permission
          // classifier" (run-muufboma-2t6l, 2026-10-05) could not be checked.
          if (block.is_error) {
            const why = toolResultText(block.content).replace(/\s+/g, " ").trim().slice(0, 300);
            if (why) emit("error", `${open.name}: ${why}`, { call: block.tool_use_id, ...(open.subagent ? { subagent: open.subagent } : {}) });
          }
          readPod(block.tool_use_id);
        }
        // That agent's next model call is timed from here: the results went back.
        lastInputAt.set(subagentOf(message) ?? "", Date.now());
      }
    } else if (message.type === "result") {
      status = message.subtype === "success" ? "completed" : "failed";
      // Calls the SDK itself refused, which canUseTool never saw.
      for (const d of ("permission_denials" in message && Array.isArray(message.permission_denials) ? message.permission_denials : [])) {
        emit("error", `refused before it ran: ${String((d as { tool_name?: unknown }).tool_name ?? "a tool")}`);
      }
      if (message.subtype === "error_max_turns") {
        emit("error", `stopped after ${opts.maxTurns ?? "its"} turns (max_turns: in the flow file) — the agent did not finish`);
      } else if (message.subtype !== "success" && opts.engine === "foldrun") {
        // Why it did not finish, when foldrun's loop said: a reply cut off at
        // the output limit, a refusal, a full context (engine-loop.ts endOf).
        // The SDK's own error results are left as they were reported before.
        for (const why of ("errors" in message && Array.isArray(message.errors) ? message.errors : [])) {
          if (typeof why === "string" && why.trim()) emit("error", why.trim().slice(0, 500));
        }
      }
      costUsd = "total_cost_usd" in message ? (message.total_cost_usd ?? null) : null;
      closing = "modelUsage" in message ? (message.modelUsage as ClosingTotals) ?? null : null;
      stopReason = "stop_reason" in message && typeof message.stop_reason === "string" ? message.stop_reason : null;
      if ("num_turns" in message && typeof message.num_turns === "number") numTurns = message.num_turns;
      if ("usage" in message && message.usage) {
        // Cache reads and writes counted beside the input total: with only
        // the total (until 18 Oct 2026) the hit rate could not be read and
        // the catalogue repriced every cached token at the full rate.
        usage = usageFromSdk(message.usage as unknown as Record<string, number | undefined>);
      }
    }
  }
  } catch (err) {
    // An abort we asked for is not an error of the step's; anything else is.
    if (!ended) throw err;
  } finally {
    for (const t of timers) clearTimeout(t);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    offWaits?.();
  }
  // The last reply, however the loop ended: it was made, and paid for.
  try {
    await flushReply();
  } catch {
    // a watcher never fails the agent
  }
  // What the step used of each limit, on the trace whenever any is set —
  // so "it stopped searching at 40" is read off the run, not guessed.
  const limitLine = counter.summary();
  if (limitLine) emit("info", limitLine);
  // No result message — a timeout, a stop, a budget stop, a stream that
  // died — means no total from the SDK. The turns it did take were billed by
  // the provider all the same, so the step's cost is their sum.
  if (costUsd === null && turns.size) {
    const summed: ExecUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let priced = 0;
    for (const { u: t, price } of seenCalls()) {
      const one = usageFromSdk(t);
      summed.inputTokens += one.inputTokens;
      summed.outputTokens += one.outputTokens;
      summed.cacheReadTokens += one.cacheReadTokens;
      summed.cacheWriteTokens += one.cacheWriteTokens;
      priced += priceTurn(t, price);
    }
    costUsd = priced;
    usage ??= summed;
    emit("info", `cost from ${turns.size} model turn${turns.size === 1 ? "" : "s"}: $${priced.toFixed(4)} — the agent ended before the model's closing total`);
  }
  if (ended === "timeout") {
    emit("error", `timed out after ${opts.timeoutSec}s (timeout: in the flow file) — the agent was stopped with the files it wrote so far kept`);
    status = "failed";
  } else if (ended === "stopped") {
    emit("error", "stopped by a person while the agent was working");
    status = "failed";
  } else if (ended === "limits") {
    emit("error", `stopped: ${counter.refused} calls were refused by this agent's limits and the model kept calling — it is stuck (raise them with \`limits:\` if the work really needs more calls)`);
    status = "failed";
  } else if (ended === "hook") {
    // A model.before hook refused the next model call: its line is on the trail.
    emit("error", `stopped before the next model call — ${hookStop ?? "a model.before hook refused it"}`);
    status = "failed";
  } else if (ended === "pod-lost") {
    // The runner says what happens next — a re-run on the full image, or a
    // failure naming what was written. Not an error of the step's own.
    status = "failed";
  }
  if (pod) {
    readPod("");
    if (podState.lost) {
      podState.writes = [...ledger.values()].flatMap((k) => (k.write ? [k.what] : []));
    }
  }
  // The SDK ends a healthy run with a `result` message. A stream that just
  // stops — subprocess OOM-killed, crashed, or torn down — used to fall
  // through as "completed", which reported a run that produced nothing as a
  // success. Silence is not success.
  if (status === "running") {
    status = "failed";
    emit(
      "error",
      "the model stream ended without a result — the model process likely died (out of memory?)",
    );
  }
  // Only the start of the one sent back: an answer of its own after all.
  texts.push(...sentBack.held);
  // agent.after hooks watch the reply, and may rewrite it. One that fails is
  // recorded and the reply stands: the work it describes is done.
  if (status === "completed") {
    for (const hook of hooks.filter((h) => h.on === "agent.after")) {
      const a = await callHook(hook, { ...hookBase, event: "agent.after", hook: hook.name, reply: texts.join("\n").trim() });
      if (!a.ok) record({ hook: hook.name, event: "agent.after", did: "error", reason: a.failure, ms: a.ms });
      else if (a.reply !== undefined) {
        texts.splice(0, texts.length, a.reply);
        record({ hook: hook.name, event: "agent.after", did: "reply", ms: a.ms });
      } else if (a.note) record({ hook: hook.name, event: "agent.after", did: "note", reason: a.note, ms: a.ms });
    }
  }
  const result = texts.join("\n").trim() || null;
  // A step's reply is not one message: the model narrates ("Now let me read
  // the outputs…"), calls tools, and answers last. Joining those and reading
  // the first line — which is what the run summary did — reports the plan
  // and never the outcome. The final block is the answer; keep it so the
  // summary has something true to read.
  const conclusion = texts.at(-1)?.trim() || null;

  // output: json — the declared shape is a contract, checked here where both
  // executors run. A reply with no JSON in it is not "done with a caveat";
  // it is the failure the next step would otherwise inherit as garbage.
  let data: unknown = undefined;
  if (status === "completed" && opts.output === "json") {
    // A command's stdout is one JSON value, read whole (any value: false and 42 too), and a agent.after hook's
    // rewrite of the reply never changes it (FOL-667, Codex).
    const extracted = opts.command !== undefined ? strictJson(commandStdout, commandStdoutCut) : extractJson(result);
    if (extracted.ok) {
      data = extracted.value;
      emit("info", `output: json — ${describeJson(data)}`);
      // The declared shape, checked here beside the extraction: a value
      // that parses but is not what the next step was promised is the same
      // failure as no value, and the message names the field.
      const errors = opts.schema !== undefined && looksLikeSchema(opts.schema) ? validateSchema(data, opts.schema) : [];
      if (errors.length) {
        emit("error", `schema: the value does not fit — ${describeSchemaErrors(errors)}`, CHECK);
        status = "failed";
      }
    } else {
      emit("error", `output: json — ${extracted.reason}`, CHECK);
      status = "failed";
    }
  }

  // "Done" should mean a check passed, not that the model stopped talking.
  // The loop's clocks are cleared by now, so the check gets its own: what is
  // left of the step's `timeout:` (never less than VERIFY_FLOOR_MS of it),
  // and a stop read on the same clock the loop used. No `timeout:`, no clock:
  // it is the only one there is, here as in the loop. A `verify:` that hangs
  // — a build waiting on a lock, a judge that never answers — used to hold
  // the step, and the run, with nothing to end it.
  if (status === "completed" && opts.verify) {
    const verifyMs = verifyBudgetMs(opts.timeoutSec, workedMs());
    const halt = new AbortController();
    let cut: "timeout" | "stopped" | null = null;
    const clocks: NodeJS.Timeout[] = [];
    // A long one too: `timeout: 25d` leaves more than setTimeout can wait.
    const verifyClock = verifyMs !== null
      ? setLongTimeout(() => {
          cut ??= "timeout";
          halt.abort();
        }, verifyMs)
      : null;
    if (opts.stopRequested) {
      clocks.push(setInterval(() => {
        try {
          if (opts.stopRequested!()) {
            cut ??= "stopped";
            halt.abort();
          }
        } catch {
          // an unreadable record is not a stop
        }
      }, STOP_POLL_MS));
    }
    let verdict: VerifyVerdict;
    try {
      verdict = await checkVerify(agentDir, opts.verify, {
        env: opts.verifyEnv ?? {},
        result,
        conclusion,
        data,
        modelEnv: opts.env,
        signal: halt.signal,
        ...(opts.judgeModel ? { judgeModel: opts.judgeModel } : {}),
        ...(opts.judgeEffort ? { judgeEffort: opts.judgeEffort } : {}),
      });
    } finally {
      for (const t of clocks) clearTimeout(t);
      verifyClock?.clear();
    }
    if (cut === "timeout") {
      emit("error", `verify \`${opts.verify}\` → timed out after ${Math.round(verifyMs! / 1000)}s (what was left of timeout: in the flow file) — it was stopped`, CHECK);
      status = "failed";
    } else if (cut === "stopped") {
      emit("error", `verify \`${opts.verify}\` → stopped by a person mid-check`, CHECK);
      status = "failed";
    } else {
      emit(verdict.ok ? "info" : "error", `verify \`${opts.verify}\` → ${verdict.headline}`, verdict.ok ? undefined : CHECK);
      if (verdict.detail.trim()) emit(verdict.ok ? "info" : "error", verdict.detail.slice(0, 1000), verdict.ok ? undefined : CHECK);
      if (!verdict.ok) status = "failed";
      if (!verdict.ok && verdict.failRun) {
        failRun = verdict.failRun;
        emit("error", `verify ends the run: ${failRun.slice(0, 300)}`, CHECK);
      }
    }
  }

  const spend = modelSpend(seenCalls(), closing);
  return {
    status, result, conclusion, ...(opts.output ? { data } : {}), costUsd, usage,
    ...(spend.length ? { spend } : {}),
    ...(mixedModels() ? { turnsCostUsd: turnsTotal() } : {}),
    ...(opts.sideSpend && opts.sideSpend.usd > 0 ? { sideCostUsd: opts.sideSpend.usd } : {}),
    stopReason,
    turns: numTurns ?? turns.size,
    ...(pod ? { browserPod: podState } : {}),
    ...(failRun ? { failRun } : {}),
  };
}

// ------------------------------------------------------------ output: json

/**
 * The one JSON value a reply carries. A ```json fence wins — it is what the
 * step was asked to write — and the LAST one at that, because a model that
 * shows its working often quotes an earlier draft first. Without a fence,
 * the reply's trailing `{…}` or `[…]` is tried, so a model that answered
 * with bare JSON is not failed for good behaviour.
 */
export function extractJson(result: string | null): { ok: true; value: unknown } | { ok: false; reason: string } {
  const text = (result ?? "").trim();
  if (!text) return { ok: false, reason: "the reply was empty" };
  const fences = [...text.matchAll(/```(?:json|JSON)?\s*\n([\s\S]*?)\n\s*```/g)].map((m) => m[1].trim());
  const candidates = fences.length ? fences.reverse() : [];
  if (!candidates.length) {
    // The largest trailing bracketed span: walk back from the end to the
    // last closing bracket, then forward to the matching opener.
    const close = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (close !== -1) {
      const opener = text[close] === "}" ? "{" : "[";
      for (let i = text.indexOf(opener); i !== -1 && i < close; i = text.indexOf(opener, i + 1)) {
        candidates.push(text.slice(i, close + 1));
      }
    }
  }
  let lastError = "no JSON value found in the reply";
  for (const c of candidates) {
    try {
      return { ok: true, value: JSON.parse(c) };
    } catch (err) {
      lastError = `could not parse: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return { ok: false, reason: lastError };
}

function describeJson(value: unknown): string {
  if (Array.isArray(value)) return `an array of ${value.length}`;
  if (value && typeof value === "object") return `an object with keys ${Object.keys(value).slice(0, 8).join(", ")}`;
  return `a ${typeof value}`;
}

// ----------------------------------------------------------------- verify:

/** The eval vocabulary a `verify:` may borrow. Anything else is a shell command. */
export const VERIFY_ASSERTION = /^(contains|not-contains|matches|file|judge):\s*([\s\S]+)$/;

export interface VerifyVerdict {
  ok: boolean;
  /** One line for the trace: "exit 0", "found", "PASS"… */
  headline: string;
  detail: string;
  /** The shell check said no further attempt can mend this: it wrote a
   *  reason to the file named in FOLDRUN_FAIL_RUN_FILE and exited non-zero
   *  (FOL-450). The run ends failed: no retry, no rescue. */
  failRun?: string;
}

/** The name a shell `verify:` reads for where to write the reason the whole
 *  run must end (FOL-450). */
export const FAIL_RUN_FILE_ENV = "FOLDRUN_FAIL_RUN_FILE";
/** The reason a shell check left, as one line; null when it left none. */
function failRunReason(file: string): string | null {
  let fd: number | null = null;
  try {
    // A regular file of our own making only (openPlain: never through a
    // link, never waiting on a pipe put in its place), and no more of it
    // than a reason needs, whatever its size.
    fd = openPlain(file).fd;
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, n).toString("utf8").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    // Longer than the record keeps: the runner masks it first, then cuts it.
    return line ? line.slice(0, 1000) : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Decide a `verify:`. Two dialects, one key: an eval assertion, when the
 * value starts with one of the eval file's assertion words, or a shell
 * command. The assertion form exists so that a flow and an eval share a
 * vocabulary — "the output must mention the price" is the same sentence in
 * both places — and so that the commonest checks need no shell at all.
 */
export async function checkVerify(
  agentDir: string,
  verify: string,
  ctx: {
    env: Record<string, string>;
    result: string | null;
    /** The final turn — what the step concluded. `contains:`, `not-contains:`
     *  and `matches:` test this, because it is also what the run's headline
     *  is read from: a reporter that narrated between tool calls ("Now let
     *  me write the report…") failed `matches: ^BAD\b` with a correct
     *  headline while the check read every turn joined. `judge:` grades this
     *  too, as "the reply", with the whole result beside it as the work. */
    conclusion?: string | null;
    data?: unknown;
    /** The step's own model environment, for `judge:` — it grades on the
     *  fast tier through the same credential the step rode. */
    modelEnv?: Record<string, string | undefined>;
    /** The judge's model and effort (the workspace's `judge:`). */
    judgeModel?: string;
    judgeEffort?: Effort;
    /** Ends a shell check or a judge mid-way: the step's clock ran out, or a
     *  person asked the run to stop. */
    signal?: AbortSignal;
  },
): Promise<VerifyVerdict> {
  const m = verify.trim().match(VERIFY_ASSERTION);
  if (!m) {
    // The step's final turn, as a file named in FOLDRUN_REPLY_FILE — so one
    // command can check the reply and the artefact together
    // (`grep -q '^READY' "$FOLDRUN_REPLY_FILE" && test -s out.json`). A step
    // has one `verify:`, and a shell check that could not see the reply
    // made authors choose between the two.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-reply-"));
    const replyFile = path.join(dir, "reply.md");
    fs.writeFileSync(replyFile, ctx.conclusion ?? ctx.result ?? "");
    try {
      // Where the check says "end the run": a path made for this check, in a
      // folder that did not exist while the step worked, so nothing the step
      // left can be there. Only read when the check itself failed: a check
      // that passes ends nothing.
      const failRunFile = path.join(dir, "fail-run");
      const { code, out } = await runVerify(agentDir, verify, { ...ctx.env, FOLDRUN_REPLY_FILE: replyFile, [FAIL_RUN_FILE_ENV]: failRunFile }, ctx.data, ctx.signal);
      // A real non-zero exit only: a check killed by a signal, or cut off by
      // the step's clock or a stop, did not finish saying anything.
      const failRun = typeof code === "number" && code !== 0 && !ctx.signal?.aborted ? failRunReason(failRunFile) : null;
      return { ok: code === 0, headline: `exit ${code ?? "error"}`, detail: out, ...(failRun ? { failRun } : {}) };
    } finally {
      // Best effort: a folder the check left unremovable must not replace
      // its verdict with an error.
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // swept with the temp folder
      }
    }
  }
  const [, kind, rawValue] = m;
  const value = rawValue.trim().replace(/^["']|["']$/g, "");
  const output = (kind === "judge" ? ctx.result : (ctx.conclusion ?? ctx.result)) ?? "";
  const hay = output.toLowerCase();
  switch (kind) {
    case "contains": {
      const ok = hay.includes(value.toLowerCase());
      return { ok, headline: ok ? "found" : `"${value}" not in the reply`, detail: "" };
    }
    case "not-contains": {
      const ok = !hay.includes(value.toLowerCase());
      return { ok, headline: ok ? "absent" : `"${value}" appeared in the reply`, detail: "" };
    }
    case "matches": {
      try {
        const ok = new RegExp(value, "i").test(output);
        return { ok, headline: ok ? "matched" : "no match", detail: "" };
      } catch {
        return { ok: false, headline: "invalid regular expression", detail: "" };
      }
    }
    case "file": {
      // Agent-relative like every path in a flow, or `project/…` from the
      // workspace root; confined to the workspace. It was confined to the
      // agent's own folder, so the one place a step's deliverable belongs —
      // `project/storage/x`, or `../../storage/x` — was always "escapes".
      const workspaceRoot = path.resolve(agentDir, "..", "..");
      const target = resolveAgentPath(workspaceRoot, agentDir, value);
      if (!isWithin(workspaceRoot, target) || target === workspaceRoot) {
        return { ok: false, headline: "path escapes the project", detail: "" };
      }
      const ok = fs.existsSync(target) && fs.statSync(target).size > 0;
      return { ok, headline: ok ? "present and non-empty" : `${value} is missing or empty`, detail: "" };
    }
    case "judge": {
      // The reply is the final turn, as everywhere else; every turn goes
      // beside it as the work, so a claim about what the step did can still
      // be checked. Both as one <reply> failed `judge: the reply opens with
      // GOOD` on a reply that did (fix-desk, run-muwevg72-7mza): the joined
      // text opened with the narration before it.
      const reply = ctx.conclusion?.trim() ? ctx.conclusion : output;
      const said = await judgeReply(value, reply, output, ctx.modelEnv ?? {}, ctx.signal, ctx.judgeModel, ctx.judgeEffort);
      const { passed: ok, detail } = judgeVerdict(said);
      return { ok, headline: ok ? "PASS" : "FAIL", detail };
    }
  }
  return { ok: false, headline: `unknown check "${kind}"`, detail: "" };
}

/**
 * A toolless, fast-tier grading call: does the reply satisfy the sentence?
 * Same shape as the eval judge: reasoning first, then the verdict alone on
 * the last line (judge-verdict.ts says why).
 */
export function judgePrompt(rubric: string, reply: string, work: string): string {
  const shown = reply.slice(0, 20_000);
  const context = work.trim() && work.trim() !== reply.trim()
    ? `Everything the agent wrote while working, for context. "The reply" means only the reply block below, ` +
      `never this:\n<work>\n${work.slice(-20_000)}\n</work>\n\n`
    : "";
  return (
    `You are grading a reply against one requirement. ${JUDGE_VERDICT_INSTRUCTION}\n\nRequirement: ${rubric}\n\n` +
    context +
    `<reply>\n${shown}\n</reply>`
  );
}

async function judgeReply(
  rubric: string,
  reply: string,
  work: string,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
  model = "haiku",
  effort?: Effort,
): Promise<string> {
  const texts: string[] = [];
  const abortController = new AbortController();
  if (signal?.aborted) abortController.abort();
  signal?.addEventListener("abort", () => abortController.abort(), { once: true });
  try {
    const q = query({
      prompt: judgePrompt(rubric, reply, work),
      options: {
        model,
        ...(effort ? { effort } : {}),
        systemPrompt: "You grade text against a stated requirement. Be strict and literal.",
        tools: [],
        settingSources: [],
        env: sdkEnv(env),
        strictMcpConfig: true,
        maxTurns: 1,
        abortController,
      },
    });
    for await (const message of q) {
      if (message.type === "assistant") {
        for (const block of message.message.content) {
          if (block.type === "text") texts.push(block.text);
        }
      }
    }
  } catch (err) {
    return `FAIL — the judge could not run: ${modelProcessError(err, "verify judge").message}`;
  }
  return texts.join("\n").trim();
}

// Verification runs in the agent's directory with its secrets available, so
// a check can be as simple as `npm run build` or `test -s outputs/report.md`.
function runVerify(
  agentDir: string,
  command: string,
  env: Record<string, string>,
  data?: unknown,
  signal?: AbortSignal,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    // The clock is the caller's (executeStep): what is left of the step's
    // `timeout:`, ended through `signal`, which a stop also fires.
    // The allowlisted host base plus what the caller passed: the step's
    // secrets and identifiers on the in-process path (runner.ts), the
    // container's own environment on the isolated one (run-container.ts).
    // Never process.env whole — see host-env.ts.
    // workspaceLinkEnv: `node project/tools/x/check.mjs` must run its
    // check, not pass for having skipped it (confine.ts says how).
    const shellEnv = workspaceLinkEnv({ ...hostSafeEnv(), ...env }, agentDir);
    const child = spawn(hostBash(), loginShellArgs(command, shellEnv), {
      cwd: agentDir,
      env: shellEnv,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so an abort ends what the shell started
      // (`npm run build` and its children) and not only bash.
      ...shellSpawn(),
    });
    const kill = () => {
      if (process.platform === "win32") return endShell(child, "SIGKILL");
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    if (signal?.aborted) kill();
    else signal?.addEventListener("abort", kill, { once: true });
    child.on("close", () => signal?.removeEventListener("abort", kill));
    // An `output: json` step's data arrives on stdin, so a check can be
    // `jq -e '.total > 0'` — arithmetic in a real tool, reading the value
    // the step actually returned rather than re-parsing its prose.
    child.stdin.on("error", () => {});
    if (data !== undefined) child.stdin.end(JSON.stringify(data));
    else child.stdin.end();
    let out = "";
    const append = (c: Buffer) => {
      if (out.length < 4000) out += c.toString();
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (e) => resolve({ code: null, out: e.message }));
    child.on("close", (code) => resolve({ code, out }));
  });
}

/**
 * The environment an Agent SDK session starts with: the step's, minus the
 * connectors of whoever is signed in to claude.ai on this machine. Claude
 * Code loads an account's claude.ai MCP servers (Docs, Drive, …) unless told
 * not to, and `settingSources: []` does not reach them — they come with the
 * login, not from a settings file. A local `foldrun run` handed every agent
 * the person's own connectors: the hello template's agents reported that
 * "the only tools I have are the Claude Docs ones". `strictMcpConfig` keeps
 * the rest of the on-disk MCP configuration out; this keeps the account's.
 */
/**
 * A model process's failure as a person should read it: one short line. The
 * SDK's error for a CLI that died carries the CLI's stderr, which can be KBs
 * of its minified bundle — internal prompt text included (FOL-107) — so that
 * part goes neither to an eval result or a trace, nor to a hosted log
 * (FOL-121): there the log line is the failure's class and our frames. An
 * error that is already short (an API error the model answered) is kept as
 * it is.
 */
export function modelProcessError(err: unknown, where: string): Error {
  const full = err instanceof Error ? err.message : String(err);
  const at = full.indexOf(" stderr:");
  if (at < 0 && full.length <= 500) return err instanceof Error ? err : new Error(full);
  // Inside the hosted boundary this is the class, name and our frames only:
  // the stderr is the CLI's, and can carry the prompt (FOL-107, FOL-121).
  // On a laptop the full text comes along, for the person it belongs to.
  opsError("model.process_failed", err, { where: where.replace(/\W+/g, "_").toLowerCase(), errorClass: "model_error" });
  const head = (at >= 0 ? full.slice(0, at) : full.slice(0, 300)).trim().replace(/[.:]$/, "");
  return new Error(`${head} — the model process failed`);
}

export function sdkEnv(base: Record<string, string | undefined> | undefined, extra: Record<string, string> = {}): Record<string, string | undefined> {
  // No telemetry, error reports, update checks or feature-flag fetches from
  // the model process: none of it is the step, and it held back the SDK's
  // start by ~0.85 s a step on an open network (FOL-49: init median 1.4 s →
  // 0.56 s, 9 runs each); behind the egress filter those hosts are refused.
  // Nor does it publish, schedule, sync skills or install plugins on its own
  // (FOL-338): a step's work is its reply and its files.
  return {
    ...(base ?? process.env), ENABLE_TOOL_SEARCH: "auto", ...extra,
    ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_ARTIFACT: "1", CLAUDE_CODE_DISABLE_CRON: "1", CLAUDE_CODE_SYNC_SKILLS: "0",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    // The model process never updates itself mid-step: the image pins its version (nonessential traffic is off
    // already; this says it outright).
    DISABLE_UPDATES: "1",
  };
}

/** The text of a tool result, whichever shape it came in: a string, or a
 *  list of content blocks of which only the text ones say anything. */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => !!b && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
    .map((b) => b.text)
    .join(" ");
}


/** One whole JSON value, or why not: a command step's stdout under `output: json` (FOL-667). */
export function strictJson(text: string | null, cut = false): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (text === null || !text.trim()) return { ok: false, reason: "the command printed nothing on stdout" };
  if (cut) return { ok: false, reason: `stdout reached the ${COMMAND_STDOUT_MAX / 1024} KiB cap, so the JSON value is cut off` };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, reason: `stdout is not one JSON value — ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The header values an @api secret's wrapper sends (`-H 'Name: value'`, shell-quoted), and the credential after a
 *  scheme word (`Bearer x`, `Basic x`): each is the secret a verbose request prints alone. */
export function apiWrapperHeaderValues(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/-H '((?:[^']|'\\'')*)'/g)) {
    const h = m[1]!.replace(/'\\''/g, "'");
    const at = h.indexOf(": ");
    if (at < 0) continue;
    const v = h.slice(at + 2);
    // Credential headers only, at any length: masking X-API-Version: 1 or Accept: application/json would break
    // what the command prints, a valid output: json included (Codex r9). The host scrubber still masks every
    // header value from 8 characters, as on every step.
    const credential = /auth|key|token|secret|pass|code|cookie|session|signature|credential/i.test(h.slice(0, at));
    if (v && credential) out.push(v);
    const scheme = /^(?:Bearer|Basic|Token|Bot)\s+(\S+)$/i.exec(v);
    if (scheme) out.push(scheme[1]!);
  }
  return out;
}

/** The most of a command's stdout kept as its result (bytes), and of its stderr kept in the error. */
export const COMMAND_STDOUT_MAX = 64 * 1024;
export const COMMAND_STDERR_TAIL = 4 * 1024;

/**
 * A `run:` step's command as the model loop's stand-in (FOL-667): it spawns `bash -lc` in the agent's directory
 * with the step's env, in its own process group, and yields what the loop reads from a model — stdout as the
 * reply's text, then a result that is success on exit 0. `interrupt` ends the whole group, so the step's
 * timeout and a stop end the command as they end a model turn. No model, no usage, no cost.
 */
export function commandQuery(
  command: string,
  o: { cwd: string; env: Record<string, string>; stdin?: string; emit: ExecOptions["emit"]; secrets?: string[]; onStdout?: (out: string, cut: boolean) => void },
): QueryFn {
  return () => {
    let child: ReturnType<typeof spawn> | null = null;
    let killed: NodeJS.Signals | null = null;
    const killGroup = (sig: NodeJS.Signals) => {
      if (!child?.pid) return;
      killed ??= sig;
      if (process.platform === "win32") return endShell(child, sig);
      try {
        process.kill(-child.pid, sig);
      } catch {
        child.kill(sig);
      }
    };
    async function* run(): AsyncGenerator<unknown> {
      const c = spawn(hostBash(), loginShellArgs(command, o.env), { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], ...shellSpawn() });
      child = c;
      c.stdin!.on("error", () => {});
      c.stdin!.end(o.stdin ?? "");
      const out: Buffer[] = [];
      let outBytes = 0;
      let outCut = false;
      let errTail = Buffer.alloc(0);
      let errCut = false;
      c.stdout!.on("data", (chunk: Buffer) => {
        if (outBytes >= COMMAND_STDOUT_MAX) {
          if (chunk.length) outCut = true;
          return;
        }
        const take = chunk.subarray(0, COMMAND_STDOUT_MAX - outBytes);
        if (take.length < chunk.length) outCut = true;
        out.push(take);
        outBytes += take.length;
      });
      c.stderr!.on("data", (chunk: Buffer) => {
        errTail = Buffer.concat([errTail, chunk]);
        if (errTail.length > COMMAND_STDERR_TAIL) {
          errTail = errTail.subarray(errTail.length - COMMAND_STDERR_TAIL);
          errCut = true;
        }
      });
      const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>((resolve) => {
        c.on("error", (e) => resolve({ code: null, signal: null, error: e.message }));
        c.on("close", (code, signal) => resolve({ code, signal }));
      });
      const stdout = maskCut(Buffer.concat(out).toString("utf8"), o.secrets ?? [], outCut ? "end" : null);
      o.onStdout?.(stdout, outCut);
      if (outCut) o.emit("info", `run: stdout kept to its first ${COMMAND_STDOUT_MAX / 1024} KiB`);
      if (stdout.trim()) yield { type: "assistant", message: { content: [{ type: "text", text: stdout }] } };
      const ok = ended.code === 0 && !killed;
      if (!ok) {
        const why = ended.error
          ? `could not start (${ended.error})`
          : killed
            ? `ended by ${killed}`
            : ended.signal
              ? `killed by ${ended.signal}`
              : `exited ${ended.code}`;
        const tail = maskCut(errTail.toString("utf8"), o.secrets ?? [], errCut ? "start" : null).trim();
        o.emit("error", `run: the command ${why}${tail ? ` — ${tail.slice(-COMMAND_STDERR_TAIL)}` : ""}`, { exitCode: ended.code, exitSignal: ended.signal ?? killed ?? undefined });
      } else {
        const tail = maskCut(errTail.toString("utf8"), o.secrets ?? [], errCut ? "start" : null).trim();
        o.emit("info", `run: the command exited 0${tail ? ` — stderr: ${tail.slice(-COMMAND_STDERR_TAIL)}` : ""}`, { exitCode: 0 });
      }
      yield { type: "result", subtype: ok ? "success" : "error_command", total_cost_usd: 0, num_turns: 0 };
    }
    const it = run();
    return Object.assign(it, {
      interrupt: async () => {
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), 2000).unref();
      },
    });
  };
}

/**
 * A command's kept output with the step's secrets masked, whole values and the piece of one the cap cut through
 * (FOL-667, Codex r1): kept to its first bytes, the end may hold the start of a value; kept to its last, the
 * start may hold the end of one. The host masks whole values again; a fragment it could not recognise.
 */
export function maskCut(text: string, secrets: string[], cut: "start" | "end" | null): string {
  let out = text;
  for (const v of secrets) out = out.split(v).join("[redacted]");
  if (!cut) return out;
  for (const v of secrets) {
    for (let k = Math.min(v.length - 1, out.length); k >= 4; k--) {
      if (cut === "end" && out.endsWith(v.slice(0, k))) {
        out = `${out.slice(0, out.length - k)}[redacted]`;
        break;
      }
      if (cut === "start" && out.startsWith(v.slice(v.length - k))) {
        out = `[redacted]${out.slice(k)}`;
        break;
      }
    }
  }
  return out;
}
