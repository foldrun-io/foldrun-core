// What any loop behind executeStep reads the same way (engine-loop.ts
// today): the SDK's options, what it refuses before a model call is paid
// for, the permission order every tool call goes through, and token usage.
// One copy, so a second loop (a bake-off, FOL-213) cannot hold a hook,
// limit or confinement check differently. Internal: not part of
// @foldrun/core's public API.

import { engineToolsWithCompanions } from "./tool-search.ts";
import path from "node:path";
import { ENGINE_TOOLS, bashWith, type EngineTool, type ToolOutcome } from "./engine-tools.ts";
import { checkMcpSpecs, grantedServer, toolGrants, type McpSpec } from "./mcp-specs.ts";
import { COMPACTION_DEFAULTS, MIN_CONTEXT_WINDOW, compactionFor } from "./engine-compact.ts";
import { resolveModel, familyRemap } from "./model-names.ts";

export const DEFAULT_MAX_TOKENS = 16_000;

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

export const emptyUsage = (): Usage => ({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });

export function addUsage(into: Usage, u: Partial<Record<keyof Usage, unknown>> | undefined): void {
  if (!u) return;
  // The closing delta repeats the counts it knows; one that leaves the input
  // side at zero is not saying the input was free.
  for (const k of Object.keys(into) as (keyof Usage)[]) {
    const v = u[k];
    if (typeof v === "number" && (v > 0 || k === "output_tokens")) into[k] = v;
  }
}

/** Each Claude family's latest, where the environment names no model for
 *  it (ANTHROPIC_DEFAULT_<FAMILY>_MODEL). The SDK's binary resolves these
 *  itself; here it is said. */
export const TIER_DEFAULTS: Record<string, string> = {
  fable: "claude-fable-5-2",
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
};

export function engineModel(written: string, env: Record<string, string | undefined>): string {
  const model = resolveModel(written);
  return familyRemap(model, env) ?? (Object.hasOwn(TIER_DEFAULTS, model) ? TIER_DEFAULTS[model] : undefined) ?? model;
}

export type Json = Record<string, unknown>;
export type Block = Json & { type: string };
export type HookFn = (input: Json, toolUseId?: string, extra?: { signal: AbortSignal }) => Promise<Json | undefined> | Json | undefined;
export type CanUseTool = (name: string, input: Json, extra: { signal: AbortSignal; toolUseID: string }) =>
  Promise<{ behavior: "allow"; updatedInput?: Json } | { behavior: "deny"; message: string }>;

/** What the loop needs of a local sandbox — LocalSandbox has it. */
export interface SandboxWalls {
  /** How to run `command` inside, with `env` as its environment: LAUNCHER
   *  -c line, started with exactly the env given back. */
  launch(command: string, env: Record<string, string | undefined>): Promise<{ line: string; env: Record<string, string>; token?: string }>;
  /** Whether a long-lived process launched with `token` still runs under
   *  the walls as they are now (false: stop it). */
  fresh?(token: string): boolean;
  /** Call `listener` with the new token whenever a launch finds the
   *  protections changed; returns how to stop listening. */
  onChange?(listener: (token: string) => void | Promise<void>): () => void;
  canRead(file: string): boolean;
  canWrite(file: string): boolean;
  /** The id the refusals of the command launched as `line` are filed under (FOL-620). */
  idOf?(line: string): string | undefined;
  /** What the walls refused the command launched as `id`, from the sandbox's
   *  own record, waiting up to `settleMs` for it (FOL-620): the Bash result
   *  names it instead of a bare "Operation not permitted". */
  refusalsOf?(id: string, settleMs?: number): Promise<Array<{ kind: "write" | "read" | "site"; target: string; why: string }>>;
  /** A fetch through the walls' site proxy: a remote MCP server is reached
   *  only this way inside the walls; without it such a server is refused. */
  fetch?: typeof fetch;
}

export interface LoopOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  /** What the tools (Bash) get; `env` when not given. foldrun code passes
   *  the person's own environment here, so the model key stays with the loop. */
  shellEnv: Record<string, string | undefined>;
  /** The walls on a person's own machine (local-sandbox.ts): every command
   *  runs through `wrap`, the file tools ask canRead / canWrite. */
  localSandbox: SandboxWalls | null;
  /** Programs run unasked here: the local walls are up, or the step is in a container (its own boundary). */
  programs?: boolean;
  /** Where Symbols installs language servers, and the client's own read rule (FOL-297; ToolContext). */
  toolsDir?: string;
  /** Server tools the gateway runs itself (FOL-304). Both web_browse_20251125 and
   *  foldrun_web_browse_20251125 use the name web_browse. */
  serverTools?: { type: string; name: string; [k: string]: unknown }[];
  readable?: (file: string) => boolean;
  /** Trusted boundary for links followed by Glob. */
  workspaceRoot?: string;
  /** The caller's own rule, asked about a file as it was opened, before its bytes are used; false refuses it
   *  (FOL-504; ToolContext.canReadOpened). Absent: nothing more is asked. */
  canReadOpened?: (file: string, st: import("./engine-tools.ts").OpenedIdentity, pass: object) => boolean;
  /** The caller's own list for Bash's background jobs (FOL-343): it sees them as they run — foldrun code draws
   *  a row for each under the working line. Absent: the step keeps its own. */
  jobs?: Map<string, import("./engine-tools.ts").BgJob>;
  /** What a foreground command prints, as it prints it, by the call's id (FOL-625): the host shows its last line
   *  while it runs. Never the result: the model gets the output as before. */
  onToolOutput?: (toolUseId: string, text: string) => void;
  /** Each command's limits (command-limits.ts): the longest one may run, and whether Bash may start one in the
   *  background. The caller's own choice, as an option — never read from env. Absent: the tool's defaults. */
  commandLimits?: import("./command-limits.ts").CommandLimits;
  /** An absolute folder of the host's own, outside the working folder, where a command's long output is kept whole
   *  (output-spool.ts; a private folder per step is made inside it), for a step granted Read. The caller must let
   *  Read and Grep reach it (its `readable` / tool policy), as koder does for its temp folder: the result then points
   *  there instead of showing the old head and tail. Absent, or inside the working folder: the old head and tail. */
  keepOutputDir?: string;
  /** The User-Agent the model calls carry: the caller's own name
   *  (`userAgent`, e.g. foldrun-cli/27.8.0), else foldrun-engine. An option,
   *  never an environment name — a step's env holds the tenant's secrets
   *  under names it chose. Never another product's name (claude-…).
   *  Printable ASCII, spaces allowed (a product and its comment, FOL-415). */
  userAgent: string;
  /** The name this engine gives itself to MCP servers (clientInfo, FOL-415): the caller's product, e.g.
   *  { name: "koder", title: "koder from foldrun.io" }; else foldrun-engine. Never another product's name. */
  mcpClient?: { name: string; version: string; title?: string };
  model: string;
  systemPrompt: string;
  /** Text sent after the system prompt's cache point: what changes from one session to the next (a session's own id),
   *  so the tools and the system prompt before it stay one cached prefix every session shares (4 Dec 2026). */
  systemTail?: string;
  tools: EngineTool[];
  maxTurns: number | null;
  partial: boolean;
  pre: HookFn[];
  post: HookFn[];
  /** PostToolBatch: once a turn's tool results are in, before the next model
   *  call — what they add goes with the results; `continue: false` ends the
   *  loop (the SDK's event and shape). */
  batch: HookFn[];
  /** PreCompact: before a summary is asked for. `customInstructions` in an
   *  answer is added to the summary request (foldrun's own field). */
  preCompact: HookFn[];
  canUseTool: CanUseTool | null;
  outer: AbortSignal | null;
  /** The conversation so far, before this prompt: earlier user turns, the
   *  model's replies and tool results, as the loop yielded them. */
  history: { role: string; content: Block[] }[];
  /** Images the person sent with the prompt, as they are (FOL-268): after its text, in the same turn. */
  images?: { data: string; mediaType: string }[];
  /** The step's MCP servers (engine-mcp.ts), connected when the loop starts. */
  mcpServers: Record<string, McpSpec>;
  mcpAllowed: (name: string, owner?: string) => boolean;
  /** MCP tools the step was granted by name, with the server each names:
   *  each must be offered by that server once connected, or the step is refused. */
  mcpGranted: { name: string; server: string }[];
  /** Context available before subtracting the conversation, even with compaction off. */
  readBudgetTokens: number;
  /** Compaction (engine-compact.ts): the model's context window, and false
   *  when the caller turned it off (`compaction: false`). */
  compaction: { contextWindow: number; reserveTokens: number; keepRecentTokens: number } | false;
  /** Steering (FOL-213): what a person sent while the turn runs, taken
   *  (and so removed) each time it is called. The model reads it after the
   *  calls it is making, or, about to finish, reads it and goes on. */
  steer: (() => unknown[]) | null;
  /** "summarized": ask the model for a readable summary of its thinking
   *  (`thinking.display`), on the models that take it (showsThinking).
   *  Thinking happens and is billed the same either way; null leaves the
   *  request as it was. The caller sets it only for an endpoint that takes
   *  the field for these model names — Anthropic's, or foldrun's gateway,
   *  which shapes `thinking` per provider (model-supply.ts); an endpoint
   *  that serves another model under a Claude name is not known from here. */
  thinkingDisplay?: "summarized" | null;
  /** How hard the model works, the agent's `effort:` (low … max): sent as
   *  `output_config.effort`, the field a cloud step's runtime sends, on a
   *  model that takes one (takesEffort). Null leaves the request as it was
   *  and the model at its own default. */
  effort?: string | null;
}

/** `commandLimits`, checked: a whole number of ms of at least a second, and background only as false. Anything
 *  else is refused, so a limit written wrong never runs as no limit. */
function commandLimitsOf(v: unknown): { commandLimits?: import("./command-limits.ts").CommandLimits } {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new Error("commandLimits: an object, { maxMs?, background? }");
  const o = v as Record<string, unknown>;
  const out: import("./command-limits.ts").CommandLimits = {};
  for (const k of Object.keys(o)) if (k !== "maxMs" && k !== "background") throw new Error(`commandLimits: no field ${k} (maxMs, background)`);
  if (o.maxMs !== undefined) {
    if (!Number.isInteger(o.maxMs) || (o.maxMs as number) < 1000 || (o.maxMs as number) > 2_147_483_647) throw new Error("commandLimits.maxMs: whole milliseconds, from 1000 to 2147483647 (a Node timer's longest)");
    out.maxMs = o.maxMs as number;
  }
  if (o.background !== undefined) {
    if (o.background !== false && o.background !== true) throw new Error("commandLimits.background: true or false");
    if (o.background === false) out.background = false;
  }
  return Object.keys(out).length ? { commandLimits: out } : {};
}

/** foldrun's effort words (frontmatter-fields EFFORT_LEVELS), low to high. */
const EFFORT_WORDS = ["low", "medium", "high", "xhigh", "max"];

/**
 * The effort a model is sent for a foldrun word, or null to send none.
 * The Claude 5 models take all five words. Of the Claude 4 models (Claude
 * API docs, 24 Nov 2026): `max` is supported on Opus 4.6 and later and
 * Sonnet 4.6, `xhigh` is new on Opus 4.7, Opus 4.5 takes low to high; a
 * word a model lacks runs as the nearest below it has. An older Claude
 * (Sonnet 4.5, Haiku 4.5: no `effort` parameter) is sent none. Another provider's
 * model, or a family the gateway resolves, is sent the word: foldrun's
 * gateway fits it to what that provider runs (model-supply.ts
 * shapeRequest), and a provider's own endpoint is fitted by the caller
 * (fitEffortFor in engine-loop.ts).
 */
export function effortFor(model: string, word: string | null | undefined): string | null {
  if (!word || !EFFORT_WORDS.includes(word)) return null;
  const id = String(model).split("/").pop() ?? "";
  if (!/^claude-/.test(id) || showsThinking(id)) return word;
  const four = /^claude-(opus|sonnet)-4-(\d+)(?:-|$)/.exec(id);
  if (!four) return null;
  const minor = Number(four[2]);
  const has = four[1] === "opus"
    ? minor >= 7 ? EFFORT_WORDS : minor === 6 ? ["low", "medium", "high", "max"] : minor === 5 ? ["low", "medium", "high"] : []
    : minor >= 6 ? ["low", "medium", "high", "max"] : [];
  for (let i = EFFORT_WORDS.indexOf(word); i >= 0; i--) if (has.includes(EFFORT_WORDS[i]!)) return EFFORT_WORDS[i]!;
  return null;
}

/** Whether a model is sent an effort at all (effortFor). */
export function takesEffort(model: string): boolean {
  return effortFor(model, "low") !== null;
}

/**
 * Whether a model returns a summary of its thinking when asked
 * (`thinking: {type: "adaptive", display: "summarized"}`): the Claude models
 * that think by default. Others are sent nothing — an older Claude would
 * refuse the field or start thinking where it did not, and another
 * provider's endpoint has no such field.
 */
export function showsThinking(model: string): boolean {
  // A dated id (`claude-fable-5-2-20261101`, what a pinned version may
  // resolve to) is the same model.
  return /^claude-(fable|mythos|opus|sonnet)-5(-\d+)?(-\d{8})?$|^claude-haiku-5-5(-\d{8})?$/.test(model);
}

export function hookFns(hooks: unknown, event: string): HookFn[] {
  const groups = (hooks as Record<string, { hooks?: HookFn[] }[] | undefined> | undefined)?.[event];
  return (groups ?? []).flatMap((g) => g.hooks ?? []);
}

/** The SDK's options, as this engine reads them. What it cannot honour it
 *  refuses here, before a model call is paid for. */
/** `engine` names the loop in what it refuses. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Base64 of 3.75 MB, the most one image may be; 20 MB of base64 for all (FOL-268, Codex). */
const IMAGE_B64_MAX = Math.ceil((3.75 * 1024 * 1024) / 3) * 4;
const IMAGES_B64_TOTAL = 20 * 1024 * 1024;

/** Only well-formed images, at most 20, each and all within what a request takes — else refused whole. */
function readImages(v: unknown): { data: string; mediaType: string }[] {
  if (!Array.isArray(v)) return [];
  const out = v
    .filter((x): x is { data: string; mediaType: string } => !!x && typeof x === "object" && typeof (x as Json).data === "string" && IMAGE_TYPES.has(String((x as Json).mediaType)))
    .map((x) => ({ data: x.data, mediaType: x.mediaType }));
  if (out.length > 20) throw new Error("at most 20 images go with one prompt");
  let total = 0;
  for (const i of out) {
    if (!i.data || i.data.length > IMAGE_B64_MAX || i.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(i.data)) throw new Error("an image sent with the prompt is not base64 of at most 3.75 MB");
    total += i.data.length;
  }
  if (total > IMAGES_B64_TOTAL) throw new Error("the images sent with the prompt are more than 20 MB together");
  return out;
}

export function readOptions(options: Json, engine = "foldrun"): LoopOptions {
  const env = (options.env as Record<string, string | undefined> | undefined) ?? process.env;
  const listed = Array.isArray(options.tools) ? (options.tools as unknown[]).map(String) : [];
  // A granted MCP tool (`mcp__<server>__<tool>`, what the runner lists for
  // web, apis, scripts, a2a, ask…) comes from its server, connected when the
  // loop starts; its server must be one of the step's.
  const mcpGranted = listed.filter((n) => n.startsWith("mcp__"));
  const names = engineToolsWithCompanions(listed.filter((n) => !n.startsWith("mcp__")), Array.isArray(options.disallowedTools) ? options.disallowedTools.map(String) : []);
  const unsupported = names.filter((n) => !ENGINE_TOOLS[n]);
  if (unsupported.length) {
    throw new Error(`the ${engine} engine has no tool named ${unsupported.join(", ")} yet — it has ${Object.keys(ENGINE_TOOLS).join(", ")}. Run this agent on the default engine.`);
  }
  // MCP servers: checked here, connected when the loop starts (engine-mcp.ts).
  const mcpServers = checkMcpSpecs((options.mcpServers as Json | undefined) ?? {}, engine);
  // A whole server granted (`mcp__crm`, `mcp__crm__*`) needs only the
  // server; a tool granted by name must be offered by it once connected.
  const mcpTools: { name: string; server: string }[] = [];
  // Direct hosts can supply servers without listing any MCP grants. A step
  // always supplies mcpNames, even when it grants no whole servers.
  const servers = Object.keys(mcpServers);
  const grants = toolGrants(servers, {
    allowed: mcpGranted,
    mcpNames: Array.isArray(options.mcpNames) ? options.mcpNames : mcpGranted.length ? [] : servers,
    disallowedTools: Array.isArray(options.disallowedTools) ? options.disallowedTools : [],
  });
  for (const n of mcpGranted) {
    const g = grantedServer(n, servers);
    if (!g) throw new Error(`the tool ${n} was granted, but the agent has no MCP server for it`);
    if (g.tool && grants.allows(n, g.server)) mcpTools.push({ name: g.tool, server: g.server });
  }
  if (options.agents && Object.keys(options.agents as Json).length) {
    throw new Error(`the ${engine} engine does not run sub-agents yet — run this agent on the default engine.`);
  }
  const sandbox = options.sandbox as { enabled?: boolean } | undefined;
  const walls = options.localSandbox as Partial<SandboxWalls> | undefined;
  const localSandbox =
    walls && typeof walls.launch === "function" && typeof walls.canRead === "function" && typeof walls.canWrite === "function"
      ? (walls as SandboxWalls)
      : null;
  if (walls && !localSandbox) throw new Error("localSandbox: needs launch, canRead and canWrite");
  // Inside the walls the tools' environment is said outright: falling back
  // to `env` would hand every command the model's key.
  if (localSandbox && !(options.shellEnv && typeof options.shellEnv === "object")) throw new Error("localSandbox: give shellEnv, the environment commands run with");
  // Never read from `env`: that is where a tenant's secrets live.
  if ((names.includes("Bash") || names.includes("BashJob")) && !localSandbox && sandbox?.enabled !== false && options.engineHostShell !== true) {
    throw new Error(`the ${engine} engine has no OS sandbox for the shell on this host — run the agent in a container.`);
  }
  const written = String(options.model ?? "").trim();
  if (!written) throw new Error(`the ${engine} engine needs a model`);
  // The same model words a step takes (FOL-753): a retired tier word runs
  // on its family (resolveModel), a pinned family (`opus-5.5`) is its full id.
  const model = engineModel(written, env);
  const limits = commandLimitsOf(options.commandLimits);
  // Tools the host brings, as EngineTool objects: they sit beside the
  // built-in ones and go through canUseTool and the hooks like them.
  // foldrun code's cloud_agents is one. A name may not shadow a built-in.
  const extra: EngineTool[] = [];
  for (const t of Array.isArray(options.extraTools) ? (options.extraTools as unknown[]) : []) {
    const tool = t as Partial<EngineTool> | null;
    if (!tool || typeof tool.name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) || typeof tool.run !== "function" || typeof tool.input_schema !== "object") {
      throw new Error("extraTools: each needs a name (letters, digits, _ and -), an input_schema and a run function");
    }
    // The host grants these directly, but explicit MCP denials still win.
    if (tool.name.startsWith("mcp__") && grants.denies(tool.name)) continue;
    if (ENGINE_TOOLS[tool.name] || extra.some((x) => x.name === tool.name)) throw new Error(`extraTools: ${tool.name} is already a tool`);
    extra.push({ name: tool.name, description: String(tool.description ?? ""), input_schema: tool.input_schema as Record<string, unknown>, readOnly: tool.readOnly === true, ...(tool.sideBySide === true ? { sideBySide: true } : {}), run: tool.run });
  }
  const window = compactionFor(
    typeof options.contextWindow === "number" && Number.isFinite(options.contextWindow) && options.contextWindow >= MIN_CONTEXT_WINDOW ? Math.floor(options.contextWindow) : COMPACTION_DEFAULTS.contextWindow,
  );
  return {
    cwd: String(options.cwd ?? process.cwd()),
    ...(typeof options.workspaceRoot === "string" ? { workspaceRoot: options.workspaceRoot } : {}),
    env,
    shellEnv: options.shellEnv && typeof options.shellEnv === "object" ? (options.shellEnv as Record<string, string | undefined>) : env,
    localSandbox,
    // The same test as the shell's above: walls, or a container that said it needs no OS sandbox — not a person's
    // machine without walls (engineHostShell), where each command is asked.
    programs: localSandbox !== null || (sandbox?.enabled === false && options.engineHostShell !== true),
    ...(typeof options.toolsDir === "string" && path.isAbsolute(options.toolsDir) ? { toolsDir: options.toolsDir } : {}),
    ...(Array.isArray(options.serverTools) ? { serverTools: serverToolsOf(options.serverTools) } : {}),
    ...(typeof options.readable === "function" ? { readable: options.readable as (file: string) => boolean } : {}),
    // The caller's own rule for what was opened (FOL-504): dropped here, every tool call would run without it.
    ...(typeof options.canReadOpened === "function" ? { canReadOpened: options.canReadOpened as NonNullable<LoopOptions["canReadOpened"]> } : {}),
    ...(options.jobs instanceof Map ? { jobs: options.jobs as Map<string, import("./engine-tools.ts").BgJob> } : {}),
    ...(typeof options.onToolOutput === "function" ? { onToolOutput: options.onToolOutput as NonNullable<LoopOptions["onToolOutput"]> } : {}),
    ...limits,
    // Only for a step that can Read the files back (Grep shows 500 characters of a line): else the inline head and tail.
    ...(typeof options.keepOutputDir === "string" && path.isAbsolute(options.keepOutputDir) && listed.includes("Read") ? { keepOutputDir: options.keepOutputDir } : {}),
    userAgent: typeof options.userAgent === "string" && /^[!-~][ -~]{0,199}$/.test(options.userAgent) && !/claude|anthropic/i.test(options.userAgent) ? options.userAgent : "foldrun-engine",
    ...mcpClientOf(options.mcpClient),
    // Only a bare family is remapped, as admission reads it (wireModelOf).
    // A set remap wins even when it names the family itself; the
    // runtime's default only when it is unset.
    model,
    systemPrompt: typeof options.systemPrompt === "string" ? options.systemPrompt : "",
    ...(typeof options.systemTail === "string" && options.systemTail ? { systemTail: options.systemTail } : {}),
    // Bash says the limits it keeps here (Codex): the model plans its commands from the description.
    tools: [...names.map((n) => (n === "Bash" && limits.commandLimits ? bashWith(limits.commandLimits) : ENGINE_TOOLS[n])), ...extra],
    maxTurns: typeof options.maxTurns === "number" && options.maxTurns > 0 ? options.maxTurns : null,
    partial: options.includePartialMessages === true,
    pre: hookFns(options.hooks, "PreToolUse"),
    post: hookFns(options.hooks, "PostToolUse"),
    batch: hookFns(options.hooks, "PostToolBatch"),
    preCompact: hookFns(options.hooks, "PreCompact"),
    canUseTool: typeof options.canUseTool === "function" ? (options.canUseTool as CanUseTool) : null,
    outer: (options.abortController as AbortController | undefined)?.signal ?? null,
    history: readHistory(options.history),
    ...(readImages(options.images).length ? { images: readImages(options.images) } : {}),
    mcpServers,
    mcpAllowed: grants.allows,
    mcpGranted: mcpTools,
    steer: typeof options.steer === "function" ? (options.steer as () => unknown[]) : null,
    thinkingDisplay: options.thinkingDisplay === "summarized" ? "summarized" : null,
    effort: typeof options.effort === "string" && EFFORT_WORDS.includes(options.effort) ? options.effort : null,
    readBudgetTokens: window.contextWindow - window.reserveTokens,
    compaction: options.compaction === false ? false : window,
  };
}

/** An earlier conversation, checked: user and assistant turns that
 *  alternate, starting with the user's, each a list of content blocks. A
 *  turn that is not one is refused, not sent half-right to the model. */
export function readHistory(raw: unknown): { role: string; content: Block[] }[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error("history must be a list of turns");
  return raw.map((t, i) => {
    const role = (t as Json)?.role;
    const content = (t as Json)?.content;
    if (role !== (i % 2 === 0 ? "user" : "assistant")) throw new Error(`history turn ${i + 1} must be the ${i % 2 === 0 ? "user's" : "model's"}`);
    if (!Array.isArray(content) || !content.every((b) => b && typeof (b as Json).type === "string")) throw new Error(`history turn ${i + 1} has no content blocks`);
    return { role: String(role), content: content as Block[] };
  });
}

export interface Decision {
  input: Json;
  refusal: string | null;
}

/** May this call run, and with what input? The order the SDK kept, which
 *  step-exec's checks are written against: every PreToolUse hook first — a
 *  deny ends it, an allow carries the input the hook settled on and skips
 *  the question below — then canUseTool, where confinement lives. */
export async function decide(o: LoopOptions, name: string, id: string, input: Json, sessionId: string, signal: AbortSignal): Promise<Decision> {
  let current = input;
  let allowed = false;
  for (const hook of o.pre) {
    const out = await hook({ hook_event_name: "PreToolUse", session_id: sessionId, cwd: o.cwd, tool_name: name, tool_input: current, tool_use_id: id }, id, { signal });
    const d = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Json } } | undefined)?.hookSpecificOutput;
    if (!d) continue;
    if (d.permissionDecision === "deny") return { input: current, refusal: d.permissionDecisionReason || `${name} was refused` };
    if (d.updatedInput) current = d.updatedInput;
    if (d.permissionDecision === "allow") allowed = true;
  }
  if (!allowed && o.canUseTool) {
    const r = await o.canUseTool(name, current, { signal, toolUseID: id });
    if (r.behavior === "deny") return { input: current, refusal: r.message || `${name} was refused` };
    if (r.updatedInput) current = r.updatedInput;
  }
  return { input: current, refusal: null };
}

/** After a call: tell the PostToolUse hooks, and collect what they add. */
export async function after(o: LoopOptions, name: string, id: string, input: Json, outcome: ToolOutcome, sessionId: string, signal: AbortSignal): Promise<string[]> {
  const added: string[] = [];
  for (const hook of o.post) {
    const out = await hook({ hook_event_name: "PostToolUse", session_id: sessionId, cwd: o.cwd, tool_name: name, tool_input: input, tool_response: outcome.text, tool_use_id: id }, id, { signal });
    const context = (out as { hookSpecificOutput?: { additionalContext?: string } } | undefined)?.hookSpecificOutput?.additionalContext;
    if (context) added.push(context);
  }
  return added;
}


/** The server tools a caller may ask for, each a known dated type and its one name (any `foldrun_<name>_<date>`
 *  as `foldrun_<name>`, and any `<area>_<verb>_<date>` as `<area>_<verb>` — the names new platform tools take, owner
 *  30 Nov 2026 — type and name, and the caller's `max_uses`/`max_content_tokens` as written); anything else
 *  dropped.
 *  foldrun_debate and foldrun_review (FOL-418) are sent only with a `model:` (the second model the person
 *  picked), rebuilt from their known fields so nothing else rides along. */
/** A platform tool's name without a product name (owner, 30 Nov 2026): `<area>_<verb>`, as docs_read. */
const AREA_VERB = /^[a-z]{2,20}_[a-z]{2,20}$/;
/** Names that are never a generic platform tool: browse goes through its own door, and Anthropic's own families —
 *  any `<x>_toolset` too (browser_toolset, computer_toolset, mcp_toolset; Codex review), which the gateway refuses. */
const NOT_GENERIC = new Set(["foldrun_web_browse", "web_browse", "web_search", "web_fetch", "text_editor", "code_execution", "tool_search", "computer_use"]);
const notGeneric = (name: string) => NOT_GENERIC.has(name) || name.endsWith("_toolset");
export function serverToolsOf(raw: unknown[]): { type: string; name: string; [k: string]: unknown }[] {
  // Both browse declarations are called web_browse. Only the shipped date has a new spelling.
  const ok: Record<string, RegExp> = { web_search: /^web_search_\d{8}$/, web_fetch: /^web_fetch_\d{8}$/, web_browse: /^(?:web_browse_20251125|foldrun_web_browse_\d{8})$/ };
  const second: Record<string, RegExp> = { foldrun_debate: /^foldrun_debate_\d{8}$/, foldrun_review: /^foldrun_review_\d{8}$/ };
  const out: { type: string; name: string; [k: string]: unknown }[] = [];
  for (const t of raw) {
    if (!t || typeof t !== "object") continue;
    const x = t as { type?: unknown; name?: unknown; model?: unknown; max_tokens?: unknown; max_uses?: unknown };
    if (typeof x.name !== "string" || typeof x.type !== "string") continue;
    if (ok[x.name]?.test(x.type)) out.push(t as { type: string; name: string });
    else if (!second[x.name] && !notGeneric(x.name) && (/^foldrun_[a-z][a-z_]{0,40}$/.test(x.name) || AREA_VERB.test(x.name)) && new RegExp(`^${x.name}_\\d{8}$`).test(x.type)) {
      // Every other tool the platform runs (FOL-412, FOL-519: foldrun_extract; FOL-303: docs_read, then generate…):
      // sent as its type and name alone, so a new one needs no engine change; nothing else rides along. The gateway
      // refuses a type it does not run. A caller's own ceilings ride along whenever given, as written, for the
      // gateway to check and refuse when wrong (Codex review: a dropped max_uses let the default bill more uses).
      // docs_read's allowed_libraries (FOL-628: a plan turn's foldrun-only read) rides along as written too: dropped, it
      // would widen what the model may read; the gateway refuses it when malformed (Codex review).
      const y = x as { max_content_tokens?: unknown; allowed_libraries?: unknown };
      out.push({ type: x.type, name: x.name, ...(x.max_uses !== undefined ? { max_uses: x.max_uses } : {}), ...(y.max_content_tokens !== undefined ? { max_content_tokens: y.max_content_tokens } : {}), ...(x.name === "docs_read" && y.allowed_libraries !== undefined ? { allowed_libraries: y.allowed_libraries } : {}) });
    } else if (second[x.name]?.test(x.type) && typeof x.model === "string" && x.model.includes("/")) {
      out.push({ type: x.type, name: x.name, model: x.model, ...(typeof x.max_tokens === "number" ? { max_tokens: x.max_tokens } : {}), ...(typeof x.max_uses === "number" ? { max_uses: x.max_uses } : {}) });
    }
  }
  return out;
}

/** A caller's MCP client name, checked: short printable names, never another product's (FOL-415). */
export function mcpClientOf(v: unknown): { mcpClient?: { name: string; version: string; title?: string } } {
  if (!v || typeof v !== "object") return {};
  const o = v as Record<string, unknown>;
  const ok = (s: unknown, max: number) => typeof s === "string" && new RegExp(`^[!-~][ -~]{0,${max - 1}}$`).test(s) && !/claude|anthropic/i.test(s);
  if (!ok(o.name, 64) || !ok(o.version, 32)) return {};
  return { mcpClient: { name: o.name as string, version: o.version as string, ...(ok(o.title, 100) ? { title: o.title as string } : {}) } };
}
