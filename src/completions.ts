// Editor completions.
//
// `[[` already suggested agents in flows. Everything else — methods, auth
// headers, tool names, secrets, cron — you had to remember or copy from
// another file. That's the same failure as an undocumented directory layout:
// the platform knows the answer and doesn't offer it.
//
// This is pure logic: given a path, the text, and the cursor, say what could
// go here. No React, no fetch — so the rules are testable and one component
// renders them.

import { isEngineHook, type HookEvent } from "./hook-events.ts";
import { MAX_DELEGATES, refNames, STEP_NAME, STEP_RE } from "./refs.ts";
import { yamlScalar } from "./frontmatter-text.ts";
import { pathCompletion } from "./path-completions.ts";
import { TOOL_TITLES } from "./tool-titles.ts";
import { BUILTIN_TOOLS } from "./tool-names.ts";
import { PROVIDERS } from "./providers.ts";
import { READY_SIZES, readySizeText } from "./resources.ts";
import { FRONTMATTER, HOOK_ASK_EVENTS, JOBS, STEP_OPTIONS as STEP_OPTION_SCHEMA, fieldsOfJob, schemaKindOf, type FieldSpec, type SchemaKind } from "./frontmatter-fields.ts";

export interface Vocabulary {
  /** Private files overlay the shared lists only inside their agent. */
  agentLocal?: { agent: string; skills: { name: string; modelMayStart: boolean }[] }[];
  paths?: string[]; // project-relative names; folders end in /
  members?: string[]; // visible project approvers
  hookTools?: string[]; // callable names and MCP server matchers
  hooks?: { name: string; on: HookEvent }[];
  agents: string[];
  flows: string[];
  skills: string[];
  tools: string[];
  secrets: string[];
  /** Everything [[ ]] can point at besides agents and flows: knowledge and
   *  memory docs, and paths in the file store. One reference syntax for the
   *  whole workspace — the Obsidian instinct, honoured. */
  docs?: { name: string; hint: string }[];
  /** OKF `type:` values already used here. The index groups by exact string,
   *  so offering what exists is what keeps a bundle consistent. */
  types: string[];
  /** Every model the editor offers for `model:`: foldrun's catalogue
   *  (`provider/model`, price and who pays in the hint), or the gateway's
   *  when the workspace declares its own provider. Nothing else is offered. */
  models?: { id: string; hint: string }[];
}

export interface Completion {
  label: string;
  /** Text to insert in place of the query. Defaults to label. */
  insert?: string;
  hint?: string;
}

export interface CompletionContext {
  /** Character offset where the replacement starts. */
  from: number;
  /** End of an existing token being edited. Defaults to the cursor. */
  to?: number;
  query: string;
  items: Completion[];
  /** Shown above the list, e.g. "HTTP method". */
  title: string;
}

// Keep the label people search for while inserting its YAML string spelling.
function scalarItem(item: Completion): Completion {
  if (item.insert !== undefined) return item;
  const insert = yamlScalar(item.label);
  return insert === item.label ? item : { ...item, insert };
}

// No model is written here (owner, 16 Dec 2026: "no need to keep claude at
// the top … fully dynamic"): every `model:` choice is the platform's
// catalogue (`vocab.models`), each by its real name. Family names such as
// `haiku`, `sonnet`, `opus`, `fable` and `ergo` name the latest of each.

// Effort is the other knob, and the one people miss: it decides how long the
// model thinks, not which model thinks. `haiku` + `effort: max` is a real
// pairing — the cheap model, told to take its time.
const EFFORTS: Completion[] = [
  { label: "low", hint: "minimal thinking, fastest" },
  { label: "medium", hint: "moderate" },
  { label: "high", hint: "deep reasoning — the default" },
  { label: "xhigh", hint: "deeper than high, where the model has it" },
  { label: "max", hint: "think hardest — correctness over cost" },
];

// `tools:` grants what the runtime provides. Group aliases first — they
// survive vendor renames — then the exact SDK names, accepted so a Claude Code
// subagent runs here unchanged.
const TOOL_GROUPS: Completion[] = [
  // `files`, `bash` and `fetch` are retired (tool-names.ts) and not offered.
  // `web` is our gallery tool, offered here because it is the one way onto
  // the web.
  { label: "read", hint: "Read, Glob, Grep — may look, never write" },
  { label: "write", hint: "Read, Write, Edit, Glob, Grep" },
  { label: "code", hint: "Bash — runs anything in the sandbox" },
  { label: "web", hint: "search, fetch, browse, crawl, map, extract, answer, monitor — providers under web:" },
  { label: "docs", hint: "a library's current docs and code examples, pinned to a version (Context7) — gallery" },
  { label: "video", hint: "motion graphics and video from React code: new, compositions, still, render (Remotion) — gallery" },
  { label: "ask", hint: "ask_person — ask the person running the desk mid-run, and wait for the answer" },
  { label: "peers", hint: "peers_list + peers_message — the colleagues running beside it in its parallel group, and a message to one of them" },
  { label: "symbols", hint: "symbols — where a name is defined and every use of it, by a language server (TypeScript, Python, Go)" },
  { label: "generate", hint: "Create files in project storage from Markdown, a spec or files" },
  { label: "text", hint: "extract_text — an image, scanned PDF, office file, audio or video as text (Persian + English OCR, speech)" },
  { label: "install", hint: "install apt, pip or npm packages mid-run — every agent has it; disallowedTools: [install] removes it" },
  { label: "search", hint: "search_files — ranked full-text search over knowledge, memory, state and storage" },
  { label: "history", hint: "recall_runs + read_run — what this project's earlier runs concluded, and what each agent said" },
  { label: "desks", hint: "recall_desk_runs + read_desk_run — the same, for every other project in the organization" },
  { label: "debate", hint: "argue an idea with another provider's model — needs second_model:" },
  { label: "review", hint: "another provider's model reviews the code — needs second_model:" },
];

/** Every tool granted by name with nothing to install, in the editor's
 *  order: the dashboard's Tools page lists them under Built in. web, docs and
 *  video come from the platform's gallery, which the platform always has and
 *  the CLI lays down on a laptop; a bare core with no gallery lacks them. */
/** @deprecated every group is taken away by a denial now (tool-names.ts
 *  toolDenials); always empty. Kept so 5 Dec imports still resolve. */
export const UNDENIABLE: ReadonlySet<string> = new Set();

export const BUILT_IN_TOOLS: readonly string[] = TOOL_GROUPS.map((c) => c.label);

const SDK_TOOL_NAMES: Completion[] = [...BUILTIN_TOOLS].map((label) => ({ label, hint: "exact SDK name" }));

// matchesTool accepts the short name of a server tool as well as its full
// mcp__server__name. A grant like "history" runs recall_runs and read_run.
const hookTools = [...new Set(TOOL_TITLES.flatMap((row) => row.names)
  .filter((name) => name.startsWith("mcp__")).map((name) => name.split("__").at(-1)!))];
export function hookToolNames(vocab: Pick<Vocabulary, "hookTools">): string[] {
  return [...new Set([...(vocab.hookTools ?? []), ...BUILTIN_TOOLS, ...hookTools])];
}

const METHODS: Completion[] = ["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ label: m }));

const TRIGGERS: Completion[] = [
  { label: "manual", hint: "a person presses Run" },
  { label: "schedule", hint: "cron — needs schedule: and timezone:" },
  { label: "webhook", hint: "fires on POST to its hook URL" },
];

const OKF_TYPES: Completion[] = [
  { label: "Fact" },
  { label: "Decision" },
  { label: "Preference" },
  { label: "Reference" },
  { label: "Runbook" },
  { label: "Price List" },
  { label: "Policy" },
];


const CRON: Completion[] = [
  { label: "0 6 * * MON", hint: "Mondays at 6am" },
  { label: "0 * * * *", hint: "hourly" },
  { label: "0 9 * * *", hint: "daily at 9am" },
  { label: "*/15 * * * *", hint: "every 15 minutes" },
];

const TIMEZONES: Completion[] = [
  "Australia/Sydney",
  "Australia/Perth",
  "UTC",
  "Europe/London",
  "America/New_York",
].map((t) => ({ label: t }));

// Which frontmatter fields belong to which kind of file. Offering a field is
// the cheapest documentation there is: you learn the format by writing it.
const FIELDS: Record<string, Completion[]> = {
  agent: [
    { label: "name", insert: "name: ", hint: "required" },
    { label: "description", insert: "description: ", hint: "required — what it does, and when" },
    { label: "model", insert: "model: " },
    { label: "effort", insert: "effort: high", hint: "how hard it thinks" },
    { label: "tools", insert: "tools:\n  - write", hint: "what the runtime gives it" },
    { label: "secrets", insert: "secrets:\n  - ", hint: "credentials it may spend" },
    { label: "skills", insert: "skills:\n  - ", hint: "allowlist; omit to inherit all" },
    { label: "runtime", insert: "runtime:\n  python: \"3\"\n  packages: []" },
    { label: "mcpServers", insert: "mcpServers:\n  " },
    { label: "compute", insert: `compute: ${readySizeText(READY_SIZES[0])}`, hint: "its sandbox’s cores and memory" },
    { label: "ask", insert: "ask:\n  timeout: 30m", hint: "tools: [ask] — how long ask_person waits for a person (max 24h)" },
    { label: "permissionMode", insert: "permissionMode: plan", hint: "plan = read-only" },
    { label: "disallowedTools", insert: "disallowedTools:\n  - " },
    { label: "subagents", insert: "subagents:\n  - ", hint: "colleagues it may delegate a job to — own context, own tools, no wider than its own" },
    { label: "limits", insert: "limits:\n  web.search: 40\n  calls: 300", hint: "each time the agent runs: a call past a limit is refused, never run" },
    { label: "network", insert: "network:\n  - api.example.com", hint: "sites the sandbox may reach: open | trusted | none, or a list added to the trusted list" },
    {
      label: "provider",
      insert: "provider:\n  name: \n  token: ${PROVIDER_TOKEN}",
      hint: "an Anthropic-compatible endpoint — omit for Anthropic",
    },
    {
      label: "provider.models",
      insert: "provider:\n  base_url: https://\n  token: ${PROVIDER_TOKEN}\n  models:\n    haiku: \n    sonnet: \n    opus: ",
      hint: "what this gateway calls each tier",
    },
    {
      label: "provider.headers",
      insert: "provider:\n  base_url: https://\n  token: ${PROVIDER_TOKEN}\n  headers:\n    X-Title: foldrun",
      hint: "gateway-specific settings — ${SECRET} resolves server-side",
    },
  ],
  tool: [
    { label: "name", insert: "name: " },
    { label: "description", insert: "description: " },
    { label: "base", insert: "base: https://", hint: "http tools" },
    { label: "methods", insert: "methods: [GET]" },
    {
      label: "headers",
      insert: "headers:\n  Authorization: Bearer ${TOKEN_NAME}",
      hint: "bearer token — ${SECRET} resolves server-side",
    },
    {
      label: "headers (api key)",
      insert: "headers:\n  X-API-Key: ${API_KEY}",
      hint: "api key in a header",
    },
    {
      label: "headers (basic)",
      insert: "headers:\n  Authorization: Basic ${BASIC_CREDENTIALS}",
      hint: "store base64(user:pass) as the secret",
    },
    {
      label: "query (api key)",
      insert: "query:\n  api_key: ${API_KEY}",
      hint: "api key as a query parameter",
    },
    {
      label: "graphql",
      insert:
        "url: https://api.example.com/graphql\nmutations: false\nheaders:\n  Authorization: Bearer ${TOKEN_NAME}",
      hint: "a GraphQL API: named operations, or a read-only query tool and its schema (mutations: false)",
    },
    {
      label: "operations (graphql)",
      insert: "operations:\n  - queries.graphql",
      hint: "graphql: each named query or mutation becomes a tool",
    },
    { label: "mutations", insert: "mutations: true", hint: "graphql: the generic query tool may send mutations (false: read-only)" },
    { label: "persisted", insert: "persisted: apq", hint: "graphql: Automatic Persisted Queries" },
    {
      label: "websocket",
      insert: "url: wss://stream.example.com\nheaders:\n  Authorization: Bearer ${TOKEN_NAME}",
      hint: "a WebSocket: a send and a read tool on one socket while the agent runs",
    },
    { label: "protocols", insert: "protocols: [v1.json]", hint: "websocket: subprotocols to offer" },
    {
      label: "grpc",
      insert: "target: api.example.com:443\nproto: [service.proto]\nheaders:\n  authorization: Bearer ${TOKEN_NAME}",
      hint: "a gRPC service: each method in its .proto a tool",
    },
    { label: "target", insert: "target: api.example.com:443", hint: "grpc: the server's host:port" },
    { label: "proto", insert: "proto: [service.proto]", hint: "grpc: .proto files beside the tool file" },
    { label: "reflection", insert: "reflection: true", hint: "grpc: ask the server what it offers" },
    { label: "services", insert: "services: [Service]", hint: "grpc: only these services" },
    { label: "plaintext", insert: "plaintext: true", hint: "grpc: HTTP/2 without TLS" },
    { label: "max_messages", insert: "max_messages: 100", hint: "grpc: a server stream is read up to this many messages" },
    { label: "query", insert: "query:\n  key: ${API_KEY}" },
    { label: "run", insert: "run: run.py", hint: "your code: the program beside tool.md" },
    { label: "args", insert: "args:\n  name: what it is" },
    { label: "command", insert: "command: npx", hint: "mcp over stdio" },
    { label: "url", insert: "url: https://", hint: "alone: mcp over http; with operations: or mutations: a graphql endpoint; wss://: a websocket" },
  ],
  flow: [
    { label: "name", insert: "name: " },
    { label: "trigger", insert: "trigger: manual" },
    { label: "schedule", insert: "schedule: \"0 6 * * MON\"" },
    { label: "timezone", insert: "timezone: Australia/Sydney" },
    { label: "model", insert: "model: ", hint: "for agents that leave this unset" },
    { label: "effort", insert: "effort: high", hint: "for agents that leave this unset" },
  ],
  evalFile: [
    { label: "name", insert: "name: " },
    { label: "agent", insert: "agent: " },
    { label: "flow", insert: "flow: ", hint: "instead of agent:" },
    { label: "model", insert: "model: ", hint: "the judge's model" },
    { label: "effort", insert: "effort: low", hint: "the judge's effort" },
  ],
  // memory/ and knowledge/ are OKF bundles — `type` is the spec's one
  // required field, the rest are its v0.2 provenance and lifecycle signals.
  // A hook's hook.md: every field comes from the schema (fieldsFor), templates only add an insert.
  hook: [
    { label: "on", insert: "on: " },
  ],
  note: [
    { label: "type", insert: "type: Fact", hint: "required by OKF" },
    // `title`, not `name`: a bundle carries the format's fields and no
    // dialect of ours. `name` is still read from older files, never written.
    { label: "title", insert: "title: ", hint: "the human-readable label" },
    { label: "description", insert: "description: " },
    { label: "resource", insert: "resource: ", hint: "URI of the thing this describes" },
    { label: "status", insert: "status: stable", hint: "draft | stable | deprecated" },
    { label: "stale_after", insert: "stale_after: ", hint: "YYYY-MM-DD — stale on or after" },
    { label: "tags", insert: "tags: []" },
    {
      label: "verified",
      insert: "verified:\n  - by: human:\n    at: ",
      hint: "human: makes it human-reviewed",
    },
    { label: "sources", insert: "sources:\n  - resource: ", hint: "resource: is required in an entry" },
    {
      label: "usage_window",
      insert: "usage_window:\n  from: \n  to: ",
      hint: "frames every usage_count in sources",
    },
    { label: "generated", insert: "generated:\n  by: human:\n  at: " },
  ],
  skill: [
    { label: "name", insert: "name: " },
    { label: "description", insert: "description: " },
    { label: "when", insert: "when:\n  - ", hint: "tags — load only on matching runs" },
  ],
};

export type FileKind = keyof typeof FIELDS;

/** AGENTS.md takes its own fields, not an agent's: by the schema's path
 *  when it knows the file (flows/AGENTS.md is a flow), else by the name. */
function isAgentsMd(path: string): boolean {
  const schema = schemaKindOf(path);
  return schema ? schema === "agents-md" : /(^|\/)AGENTS\.md$/.test(path) || path === "project.md";
}

export function fileKind(path: string): FileKind {
  // A file the schema knows (library/ copies included) is read as that kind,
  // before any guess from its file name: library/flows/agent.md is a flow.
  const schema = schemaKindOf(path);
  if (schema) return ({ agent: "agent", "agents-md": "agent", flow: "flow", tool: "tool", skill: "skill", eval: "evalFile", hook: "hook" } as const)[schema];
  // AGENTS.md configures the whole workspace, so it takes the agent fields.
  if (/(^|\/)AGENTS\.md$/.test(path) || path === "project.md") return "agent";
  if (/(^|\/)agent\.md$/.test(path)) return "agent";
  if (/(^|\/)SKILL\.md$/.test(path) || /^skills\//.test(path)) return "skill";
  if (/(^|\/)tools\//.test(path)) return "tool";
  if (/^flows\//.test(path)) return "flow";
  if (/^evals\//.test(path)) return "evalFile";
  return "note";
}

/** Which frontmatter schema a completion kind offers. */
const SCHEMA_OF: Partial<Record<FileKind, SchemaKind>> = { agent: "agent", flow: "flow", tool: "tool", skill: "skill", evalFile: "eval", hook: "hook" };

/**
 * The fields to offer at the start of a frontmatter line: the hand-written
 * snippets above where a field has one, then every other field the schema
 * says this kind of file takes — so a field added to frontmatter-fields.ts is
 * offered here with no second edit, and a snippet for a field the runtime no
 * longer reads is dropped. AGENTS.md takes its own set, not an agent's.
 */
function fieldsFor(path: string, kind: FileKind): Completion[] {
  const agentsMd = isAgentsMd(path);
  const schema = agentsMd ? FRONTMATTER["agents-md"] : SCHEMA_OF[kind] ? FRONTMATTER[SCHEMA_OF[kind]!] : null;
  if (!schema) return FIELDS[kind];
  const offered = schema.filter((f) => !f.legacy);
  const keys = new Set(offered.map((f) => f.key));
  const curated = FIELDS[kind].filter((c) => keys.has(c.label.split(".")[0]!));
  const have = new Set(curated.map((c) => c.label.split(".")[0]));
  return [...curated, ...offered.filter((f) => !have.has(f.key)).map((f) => ({ label: f.key, insert: `${f.key}: `, hint: f.help }))];
}

/**
 * Does [[ ]] in this file get expanded into a path, or stay literal?
 *
 * The rule is not "which directory" but "does this text become a prompt".
 * An agent's body, a flow step's instruction and an eval's task all end up
 * in front of a model, which cannot open `[[house-style]]` but can open
 * `../../knowledge/house-style.md`. A knowledge or tool document is read as
 * a file, and its links are for the person reading it.
 *
 * Exported so the editor can say which case a file is in, rather than
 * offering the same word for two different behaviours.
 */
export function resolvesLinks(path: string): boolean {
  const kind = fileKind(path);
  return kind === "agent" || kind === "flow" || kind === "evalFile";
}

/** Assertion keywords for eval case bodies. */
const ASSERTIONS: Completion[] = [
  { label: "contains", hint: "text must appear" },
  { label: "not-contains", hint: "text must not appear" },
  { label: "matches", hint: "regular expression" },
  { label: "file", hint: "path exists and is non-empty" },
  { label: "run", hint: "shell command exits 0" },
  { label: "judge", hint: "a model grades against this sentence" },
];

/** Insert templates for the common step options; the schema adds the rest (STEP_OPTIONS below). */
const STEP_OPTION_TEMPLATES: Completion[] = [
  { label: "when", insert: "when: ", hint: "skip unless prior results mention it" },
  { label: "retry", insert: "retry: 1", hint: "or retry: {times: 2, model: [sonnet, opus], effort: high}" },
  { label: "timeout", insert: "timeout: 300", hint: "seconds" },
  { label: "verify", insert: "verify: ", hint: "shell command, or contains:/matches:/file:/judge:" },
  { label: "run", insert: "run: ", hint: "run this shell command in the agent's sandbox, no model" },
  { label: "output", insert: "output: json", hint: "the agent returns a JSON value" },
  { label: "each", insert: "each: items", hint: "fan out: lines | items | rows of <csv>" },
  { label: "approve", insert: "approve: true", hint: "pause for a human" },
];

/** `can: [ask]` is offered on the events the schema allows it on. */
const mayAskOn = (event: string): boolean => (HOOK_ASK_EVENTS as readonly string[]).includes(event);

/** Every step option the schema has (frontmatter-fields.ts), never a hand
 *  list that falls behind: a template where one is written, else the bare
 *  key with the schema's help. */
const STEP_OPTIONS: Completion[] = (() => {
  const offered = STEP_OPTION_SCHEMA.filter((o) => !o.legacy);
  const keys = new Set(offered.map((o) => o.key));
  const curated = STEP_OPTION_TEMPLATES.filter((c) => keys.has(c.label));
  const have = new Set(curated.map((c) => c.label));
  return [...curated, ...offered.filter((o) => !have.has(o.key)).map((o) => ({ label: o.key, insert: `${o.key}: `, hint: o.help }))];
})();

// Header and query-parameter names, for the indented lines under `headers:`
// and `query:`. Each inserts a working pair, because a bare key teaches
// nothing about where the credential goes.
const HEADER_NAMES: Completion[] = [
  { label: "Authorization", insert: "Authorization: Bearer ${TOKEN_NAME}", hint: "bearer token" },
  { label: "X-API-Key", insert: "X-API-Key: ${API_KEY}", hint: "api key header" },
  { label: "X-Auth-Token", insert: "X-Auth-Token: ${TOKEN_NAME}" },
  { label: "api-key", insert: "api-key: ${API_KEY}", hint: "Azure, Anthropic" },
  { label: "x-api-key", insert: "x-api-key: ${API_KEY}", hint: "Anthropic, AWS API Gateway" },
  { label: "Content-Type", insert: "Content-Type: application/json" },
  { label: "Accept", insert: "Accept: application/json" },
  { label: "Accept-Language", insert: "Accept-Language: en-AU" },
  { label: "User-Agent", insert: "User-Agent: foldrun" },
  { label: "X-Api-Version", insert: "X-Api-Version: " },
  { label: "anthropic-version", insert: "anthropic-version: 2023-06-01" },
  { label: "developer-token", insert: "developer-token: ${DEVELOPER_TOKEN}", hint: "Google Ads" },
  { label: "login-customer-id", insert: "login-customer-id: ${ADS_CUSTOMER_ID}", hint: "Google Ads" },
  { label: "X-Request-Id", insert: "X-Request-Id: " },
  { label: "X-Correlation-Id", insert: "X-Correlation-Id: " },
  { label: "Idempotency-Key", insert: "Idempotency-Key: ", hint: "Stripe and similar" },
  { label: "Stripe-Version", insert: "Stripe-Version: " },
  { label: "OpenAI-Organization", insert: "OpenAI-Organization: ${OPENAI_ORG}" },
  { label: "X-GitHub-Api-Version", insert: "X-GitHub-Api-Version: 2022-11-28" },
  { label: "Cookie", insert: "Cookie: ${SESSION_COOKIE}" },
];

const QUERY_NAMES: Completion[] = [
  { label: "api_key", insert: "api_key: ${API_KEY}" },
  { label: "key", insert: "key: ${API_KEY}" },
  { label: "token", insert: "token: ${TOKEN_NAME}" },
];

// Prefix matches first, then anything containing the query — so "key" finds
// `X-API-Key` and "auth" finds `Authorization`, without burying exact starts.
// The box scrolls (smart-textarea.tsx, max-h-64): 16 cut a project's own
// tools off once the built-in groups alone were 16 (4 Dec 2026).
const listIdentity = (key: string, name: string) => key === "methods" ? name.toUpperCase() : name;
const MAX_ITEMS = 40;
const filter = (items: Completion[], query: string, limit = MAX_ITEMS) => {
  if (!query) return items.slice(0, limit);
  const q = query.toLowerCase();
  const starts = items.filter((i) => i.label.toLowerCase().startsWith(q));
  const contains = items.filter(
    (i) => !i.label.toLowerCase().startsWith(q) && i.label.toLowerCase().includes(q),
  );
  return [...starts, ...contains].slice(0, limit);
};

// Walk up the YAML indentation to find the mapping that owns this value.
function mappingPath(indent: number, prior: string): string {
  const parents: string[] = [];
  for (const line of prior.split("\n").reverse()) {
    if (!indent) break;
    const body = line.replace(/\s+#.*$/, "").trimEnd();
    if (!body.trim() || body.trimStart().startsWith("#")) continue;
    const margin = body.length - body.trimStart().length;
    if (margin >= indent) continue;
    const header = /^([\w-]+):$/.exec(body.trimStart());
    if (!header) return "";
    parents.unshift(header[1]);
    indent = margin;
  }
  return parents.join(".");
}

// parseFlow reads indented options after a numbered step, except inside
// the deeper-indented YAML document owned by a schema: option.
function inFlowStep(prior: string, margin: number): boolean {
  for (const line of prior.split(/\r?\n/).reverse()) {
    if (!line.trim()) continue;
    if (STEP_RE.test(line)) return true;
    const indent = line.length - line.trimStart().length;
    if (indent > 0 && indent < margin && line.trim() === "schema:") return false;
    margin = Math.min(margin, indent);
  }
  return false;
}

// Length of a one-line scalar, including its quotes and any space before
// the value. Leave the comment, trailing whitespace and next name in place.
function scalarLength(rest: string, delimiter?: RegExp): number {
  const value = rest.trimStart();
  if (!value || /^[#\[{|>]/.test(value)) return 0;
  const quoted = /^(?:"(?:\\.|[^"\\])*"?|'(?:''|[^'])*'?)/.exec(value);
  const plain = value.split(/\s#/, 1)[0];
  const scalar = quoted?.[0] ?? (delimiter ? plain.split(delimiter, 1)[0] : plain).trimEnd();
  return rest.length - value.length + scalar.length;
}

// Consume quoted YAML scalars whole so their commas and brackets stay in the value.
const quotedYamlScalar = String.raw`"(?:\\.|[^"\\])*"|'(?:''|[^'])*'`;
const retryMappingPrefix = String.raw`^\s+retry:\s*\{(?:${quotedYamlScalar}|[^"'{}])*?\b(model|effort):\s*`;
const retryListPrefix = String.raw`(?:\[(?:(?:\s*(?:${quotedYamlScalar})\s*|[^"',{}\[\]]*),)*\s*)?`;
const retryPartialScalar = String.raw`("(?:\\.|[^"\\])*"?|'(?:''|[^'])*'?|[^"',{}\[\]]*)$`;
const RETRY_VALUE = new RegExp(retryMappingPrefix + retryListPrefix + retryPartialScalar);

/**
 * What can go at the cursor?
 * @returns null when nothing sensible can be suggested.
 */
export function completionsAt(
  path: string,
  text: string,
  cursor: number,
  vocab: Vocabulary,
): CompletionContext | null {
  const before = text.slice(0, cursor);
  const lineStart = before.lastIndexOf("\n") + 1;
  const line = before.slice(lineStart);
  const kind = fileKind(path);
  const after = text.slice(cursor);
  const tokenEnd = cursor + (/^[\p{L}\p{M}\p{N}_.@/-]+/u.exec(after)?.[0].length ?? 0);

  const hasFront = /^\uFEFF?---(?!-)/.test(text);
  const close = hasFront ? text.indexOf("\n---", 3) : -1;
  const inFront = hasFront && (close === -1 || cursor <= close);
  const schemaKind = inFront ? schemaKindOf(path) : null;
  const prior = before.slice(0, lineStart);
  const indent = line.length - line.trimStart().length;
  const step = kind === "flow" && !inFront && indent > 0
    && inFlowStep(prior.slice(close >= 0 ? close + 4 : 0), indent);
  const option = step && /^\s+([\w-]+):[ \t]*(.*)$/.exec(line);
  const optionSpec = option ? STEP_OPTION_SCHEMA.find(f => f.key === option[1]) : undefined;
  const mode = optionSpec?.pathValue;
  if (vocab.paths?.length && (mode || !inFront && (kind === "agent" || kind === "flow" && !optionSpec))) {
    const found = pathCompletion(mode && option ? option[2] : line, after, cursor, vocab.paths, mode);
    if (found) {
      if (mode === "project-list" && option && !option[2].replace(/^["']/, "").trim()
          && !after.split(/[\r\n]/, 1)[0].includes(",")) {
        found.items.unshift({
          label: "none",
          ...(/^["']/.test(option[2]) && !after.startsWith(option[2][0]) ? { insert: "none" + option[2][0] } : {}),
        });
      }
      return found;
    }
  }
  const headerText = text.slice(0, close < 0 ? undefined : close);
  const scalar = (key: string) => headerText.match(new RegExp(`^${key}:[ \\t]*["']?([\\w.-]+)`, "m"))?.[1];
  const webhook = schemaKind === "flow" && scalar("trigger") === "webhook";
  const event = schemaKind === "hook" ? scalar("on") : undefined;
  const hooks = (vocab.hooks ?? []).filter(({ on }) => {
    if (schemaKind === "flow") return isEngineHook(on) && !on.startsWith("deploy.") && (on !== "webhook.before" || webhook);
    if (schemaKind === "agents-md") return on !== "webhook.before";
    return schemaKind === "agent" && on !== "webhook.before" && !on.startsWith("deploy.");
  }).map(({ name, on }) => ({ label: name, hint: on }));
  const owner = /^agents\/([^/]+)\//.exec(path)?.[1] ?? /^\.(?:agents|claude)\/agents\/([^/]+)\.md$/.exec(path)?.[1];
  const local = vocab.agentLocal?.find((scope) => scope.agent === owner);
  const skills = new Set(vocab.skills);
  for (const skill of local?.skills ?? []) {
    if (skill.modelMayStart) skills.add(skill.name);
    else skills.delete(skill.name);
  }
  const skillItems = (local ? [...skills].sort() : vocab.skills).map((label) => ({ label, hint: "skill" }));
  const flows = vocab.flows.map((label) => ({ label, hint: "flow" }));
  const agents = vocab.agents.map((label) => ({ label, hint: "agent" }));
  const models = (vocab.models ?? []).map(({ id, hint }) => ({ label: id, hint }));
  const field = (key: string) => (step ? STEP_OPTION_SCHEMA : schemaKind ? FRONTMATTER[schemaKind] : []).find((f) => f.key === key && !f.legacy);
  // The keys the schema lists inside a mapping (`web:` → `browse:` → …).
  const nestedFields = (margin: number, prior: string): readonly FieldSpec[] | null => {
    if (!margin || !schemaKind) return null;
    const path = mappingPath(margin, prior).split(".").filter(Boolean);
    let fields: readonly FieldSpec[] | undefined = FRONTMATTER[schemaKind];
    for (let i = 0; i < path.length; i++) {
      const spec: FieldSpec | undefined = fields?.find((f) => f.key === path[i]);
      if (spec?.entries && i + 1 < path.length) { i++; fields = spec.entries; } else fields = spec?.fields;
    }
    return path.length && fields ? fields : null;
  };
  const ownedField = (key: string, indent: string, prior: string) => {
    const spec = field(key);
    if (!indent || step) return spec;
    const inside = nestedFields(indent.length, prior);
    if (inside) return inside.find((f) => f.key === key);
    return spec?.job && mappingPath(indent.length, prior) === spec.job ? spec : undefined;
  };
  const listOptions = (key: string, indent: string, prior: string, inline: boolean): Completion[] | undefined => {
    const spec = ownedField(key, indent, prior);
    if ((kind === "flow" || field(key)) && (!spec || ![spec.type].flat().includes("list"))) return undefined;
    if (step && !inline) return undefined;
    switch (key) {
      case "hooks": return hooks;
      case "methods": return METHODS;
      case "tools": return [...TOOL_GROUPS, ...vocab.tools.map((label) => ({ label, hint: "your tool" })), ...SDK_TOOL_NAMES];
      case "disallowedTools": return [...TOOL_GROUPS, { label: "Bash" }, { label: "Write" }];
      case "skills": return skillItems;
      case "approvers": return [...(spec?.examples ?? []), ...(vocab.members ?? [])].map(label => ({ label }));
      case "secrets": return vocab.secrets.map((label) => ({ label, hint: "secret" }));
      case "agents": case "delegate": case "subagents": return agents;
      case "after": return spec && schemaKind === "flow" ? flows : undefined;
      case "when": return [{ label: "schema" }, { label: "urgent" }];
      case "expect": return ASSERTIONS.map((a) => ({ ...a, insert: `${a.label}: ` }));
      case "can": if (event && !mayAskOn(event)) return []; break;
    }
    return spec?.values?.map((label) => ({ label }));
  };

  const blockList = (itemIndent: string) => {
    const chosen: string[] = [];
    let end = lineStart;
    while (end > 0) {
      const start = end > 1 ? before.lastIndexOf("\n", end - 2) + 1 : 0;
      const previous = before.slice(start, end - 1).replace(/\r$/, "").replace(/\s+#.*$/, "");
      end = start;
      if (!previous.trim() || previous.trimStart().startsWith("#")) continue;
      const entry = /^(\s*)-\s+(.*)$/.exec(previous);
      if (entry && entry[1] === itemIndent) {
        chosen.push(entry[2].trim());
        continue;
      }
      const header = /^(\s*)([\w-]+):\s*$/.exec(previous);
      if (header && header[1].length <= itemIndent.length) {
        return { owner: header[2], indent: header[1], chosen, prior: before.slice(0, start) };
      }
      break;
    }
    return null;
  };

  // Fix a missing mapping separator even when the caret is several list
  // entries past the colon. Keep the already written entries verbatim.
  const separateValue = (menu: CompletionContext): CompletionContext => {
    const colon = /^\s*[\w-]+:(?!\s)/.exec(line);
    if (!colon) return menu;
    const from = lineStart + colon[0].length;
    const prefix = " " + text.slice(from, menu.from);
    return { ...menu, from, items: menu.items.map((i) => ({ ...i, insert: prefix + (i.insert ?? i.label) })) };
  };

  // A comma-separated scalar can mix bare and linked names. An opening
  // single bracket belongs to the inline YAML list below.
  const commaList = /^\s*(hooks|delegate):\s*(\S.*,)\s*([^,]*)$/.exec(line);
  const commaField = commaList && !/^\[(?!\[)/.test(commaList[2]) ? commaList[1] : null;
  const chosenNames = commaList && commaField ? refNames(commaList[2]) : [];
  if (step && commaField === "delegate" && chosenNames.length >= MAX_DELEGATES) return null;

  // 1. [[wikilink]] — agents and flows, anywhere.
  const open = before.lastIndexOf("[[");
  if (open !== -1 && !before.slice(open).includes("]]") && !before.slice(open).includes("\n")) {
    const query = before.slice(open + 2);
    // A partially written link may already have one or both closing brackets.
    // Inside an inline YAML list its own closing bracket belongs to the list.
    const listOpen = /^\s*[\w-]+:\s*\[(?!\[)/.test(before.slice(lineStart, open));
    const restOfLink = (listOpen ? /^[^,\[\]\r\n]*(?=\])/ : /^[^\[\]\r\n]*(?=\])/).exec(after);
    const to = restOfLink ? cursor + restOfLink[0].length : tokenEnd;
    const closing = /^\]{0,3}/.exec(text.slice(to, to + 3))![0].length;
    const listContinues = listOpen && /^\s*[,\]]/.test(text.slice(to + closing));
    const listCloser = listOpen && !listContinues && closing > 0;
    const suffix = "]]".slice(closing - Number(listCloser));

    // Inside a frontmatter list that names files — `tools: [read, [[` or
    // `  - [[` under `skills:` — the bracket means "one of mine", so offer
    // that field's files and nothing else. `[[search]]` in tools: is how a
    // tool named after a runtime group gets granted; offering the group
    // here would defeat the point of the brackets.
    const inlineOwner = line.match(/^\s*([a-zA-Z_][a-zA-Z0-9_-]*):\s*(?:\[.*)?\[\[[^\]]*$/)?.[1];
    const bullet = /^(\s*)-\s*\[\[/.exec(line);
    const block = bullet && blockList(bullet[1]);
    const owner = commaField ?? inlineOwner ?? block?.owner;
    const bareDash = !!block && before[open - 1] === "-";
    const closeLink = (item: Completion) => ({
      ...item,
      insert: (bareDash ? " [[" : "") + (inFront && owner && !commaField ? yamlScalar(item.label, true) : item.label) + suffix,
    });
    if (owner === "after" && (block?.chosen.length || before.slice(lineStart, open).includes(","))) return null;
    const byField: Record<string, Completion[]> = {
      tools: vocab.tools.map((t) => ({ label: t, hint: "your tool" })),
      skills: skillItems,
      hooks,
      agents: vocab.agents.map((a) => ({ label: a, hint: "agent" })),
      "on-fail": agents,
      subagents: agents,
      delegate: agents,
      after: vocab.flows.map((f) => ({ label: `flow:${f}`, hint: "flow" })),
    };
    const fieldContext = kind !== "flow" || inFront || step;
    if (owner && kind === "flow" && fieldContext) {
      const spec = ownedField(owner, block?.indent ?? line.slice(0, indent), block?.prior ?? prior);
      if (!spec || spec.values) return null;
    }
    if (fieldContext && owner && Object.hasOwn(byField, owner)) {
      return separateValue({
        from: bareDash ? open : open + 2,
        to,
        query,
        items: filter(byField[owner].filter((i) => !chosenNames.includes(i.label)), query).map(closeLink),
        title: `${owner} — a link names one of your files; a bare name may be a built-in`,
      });
    }

    const stepTarget = kind === "flow" && !inFront && /^\s*\d+[?!]?\.?\s+$/.test(before.slice(lineStart, open));
    const items: Completion[] = [
      ...agents,
      ...vocab.flows.filter((f) => !stepTarget || STEP_NAME.test(f)).map((f) => ({ label: `flow:${f}`, hint: "flow" })),
      // Knowledge, memory and files join the same bracket: in a flow the
      // first link on a step line stays structural (the parser only reads
      // that one), and everywhere else the runner resolves these to the
      // real relative path before the model sees the prompt.
      ...(stepTarget ? [] : vocab.docs ?? []).map((d) => ({ label: d.name, hint: d.hint })),
    ];
    // The bracket is offered everywhere, because a link between documents is
    // worth writing whether or not a model ever expands it. But only text
    // that BECOMES A PROMPT is expanded — an agent's body, a step's
    // instruction, an eval's task, and what a person types at a gate. In a
    // knowledge or tool document the link stays literal, which is the right
    // behaviour and the wrong thing to leave unsaid: the list used to say
    // "Link" in both cases and let people infer the difference.
    const menu = {
      from: bareDash ? open : open + 2,
      to,
      query,
      items: filter(items, query).map(closeLink),
      title: resolvesLinks(path)
        ? "Link — expanded to a real path before the model sees it"
        : "Link — literal here; expanded only where text becomes a prompt",
    };
    return inFront && owner ? separateValue(menu) : menu;
  }

  // 2. ${SECRET} — inside a header, env or query value.
  const dollar = before.lastIndexOf("${");
  if (dollar !== -1 && !before.slice(dollar).includes("}") && !before.slice(dollar).includes("\n")) {
    const query = before.slice(dollar + 2);
    return {
      from: dollar + 2,
      to: cursor + /^\w*\}?/.exec(after)![0].length,
      query,
      items: filter(
        vocab.secrets.map((s) => ({ label: s, insert: `${s}}`, hint: "secret" })),
        query,
      ),
      title: "Secret — resolved server-side, never shown to the model",
    };
  }

  // Retry models are positional. A later retry can repeat an earlier model.
  const retryValue = step && RETRY_VALUE.exec(line);
  if (retryValue) {
    const [, key, typed] = retryValue;
    const query = typed.trimStart().replace(/^["']/, "");
    const from = cursor - typed.trimStart().length;
    const to = from + scalarLength(text.slice(from).split(/[\r\n]/, 1)[0], /[,\]}]/);
    const items = filter(key === "model" ? models : EFFORTS, query).map(m => ({ ...m, insert: yamlScalar(m.label, true) }));
    return items.length && to >= cursor ? { from, to, query, title: `retry.${key}`, items } : null;
  }

  // 3. Inside an unclosed inline list — `methods: [GET, ` — offer what hasn't
  //    been chosen yet, one at a time. Fixed combinations were the wrong
  //    model: nobody wants a menu of every permutation, they want to add the
  //    next verb.
  const inlineList = line.match(/^(\s*)([a-zA-Z_][a-zA-Z0-9_-]*):\s*\[([^\]]*)$/);
  if (inlineList) {
    const [, , key, inside] = inlineList;
    // The inline and block forms of a list are the same field — `tools: [a, b]`
    // and `tools:\n  - a` must complete identically, or the shorthand people
    // actually write is the one the editor abandons.
    const all = listOptions(key, inlineList[1], before.slice(0, lineStart), true);
    if (all) {
      const lastComma = inside.lastIndexOf(",");
      const typed = inside.slice(lastComma + 1).trimStart();
      const partial = typed.replace(/^["']/, "");
      const chosen = inside
        .slice(0, lastComma + 1)
        .split(",")
        .map((s) => listIdentity(key, s.trim()))
        .filter(Boolean);
      if (key === "after" && chosen.length) return null;
      const remaining = all.filter((m) => !chosen.includes(listIdentity(key, m.label)));
      const from = cursor - typed.length;
      const value = text.slice(from).split(/[\r\n]/, 1)[0];
      const to = from + scalarLength(value, /[,\]]/);
      if (to < cursor) return null;
      const closeList = (key === "after" || remaining.length === 1) && !/^\s*[,\]]/.test(text.slice(to));
      const items = filter(remaining, partial).map((m) => ({
        ...m,
        // Close the list when it's the last one left, so the common case is
        // one keystroke rather than two.
        insert: (m.insert ?? yamlScalar(m.label, true)) + (closeList ? "]" : ""),
      }));
      if (items.length) {
        return separateValue({
          from, to,
          query: partial,
          items,
          title: key === "after" ? key : chosen.length
            ? `${key} — ${chosen.join(", ")} chosen; add another or type ]`
            : `${key} — pick one, then comma for the next`,
        });
      }
    }
  }

  if (commaField && commaList) {
    const partial = commaList[3];
    const items = commaField === "hooks" ? hooks : step ? agents : [];
    if (kind === "flow" && !ownedField(commaField, line.slice(0, indent), prior)) return null;
    return separateValue({
      from: cursor - partial.length, to: tokenEnd, query: partial, title: commaField,
      items: filter(items.filter((i) => !chosenNames.includes(i.label)), partial),
    });
  }

  // 4. `key: value` — the value side of a known field.
  const kv = line.match(/^(\s*)([a-zA-Z_][a-zA-Z0-9_-]*):[ \t]*(.*)$/);
  if (kv) {
    const [, margin, key, typed] = kv;
    const from = cursor - typed.length;
    const spec = ownedField(key, margin, prior);
    if (kind === "flow" && !spec) return null;
    if (["name", "format", "auth", "params"].includes(key)) {
      const parent = mappingPath(margin.length, prior);
      if (!field("provider") || (parent !== "provider" && parent !== "provider.fallback")) return null;
    }
    const lineValue = text.slice(from).split(/[\r\n]/, 1)[0];
    const length = scalarLength(lineValue, key === "hooks" || key === "delegate" ? /,/ : undefined);
    if (/^[ \t]*[\[{|>]/.test(lineValue)) return null;
    if (spec?.key === "approvers") {
      const quote = /^["']/.exec(lineValue)?.[0];
      const valueStart = quote ? 1 : 0;
      const valueEnd = quote
        ? (lineValue[length - 1] === quote && length > 1 ? length - 1 : length)
        : lineValue.split(/(?:^|\s)#/, 1)[0].length;
      if (typed.length < valueStart || typed.length > valueEnd) return null;
      const value = lineValue.slice(valueStart, valueEnd);
      const offset = Math.max(0, typed.length - valueStart);
      const start = offset > 0 ? value.lastIndexOf(",", offset - 1) + 1 : 0;
      const next = value.indexOf(",", offset);
      const end = next < 0 ? value.length : next;
      const entry = value.slice(start, end);
      const padding = entry.length - entry.trimStart().length;
      const partial = value.slice(start + padding, offset);
      const chosen = (value.slice(0, start) + value.slice(end)).split(",").map(name => name.trim().toLowerCase());
      const matches = filter((listOptions(key, margin, prior, true) ?? []).filter(item => !chosen.includes(item.label.toLowerCase())), partial);
      const closeQuote = quote && valueEnd === length && next < 0;
      const items = closeQuote ? matches.map(item => ({ ...item, insert: (item.insert ?? item.label) + quote })) : matches;
      return separateValue({
        from: from + valueStart + Math.min(offset, start + padding),
        to: from + valueStart + start + Math.max(offset - start, entry.trimEnd().length),
        query: partial, items, title: key,
      });
    }
    if (typed.length > length) return null;
    const partial = typed.replace(/^["']/, "").replace(/["']$/, "");
    const byKey: Record<string, Completion[]> = {
      model: models,
      ...(spec?.key === "owner" ? { owner: (vocab.members ?? []).map(label => ({ label })) } : {}),
      ...(schemaKind === "flow" && spec?.key === "after" ? { after: flows } : {}),
      ...(schemaKind === "hook" && (!event || event === "tool.before" || event === "tool.after") ? { tool: hookToolNames(vocab).map((label) => ({ label })) } : {}),
      ...(hooks.length ? { hooks } : {}),
      ...(step ? { delegate: agents, "on-fail": agents.map((a) => ({ ...a, insert: `[[${a.label}]]` })) } : {}),
      effort: EFFORTS,
      // `type:` is OKF's field and only OKF's — an open vocabulary describing
      // what a piece of knowledge is about, on knowledge and memory files.
      // Nothing else declares what it is: an agent or a flow is identified by
      // the directory it sits in. A tool's fields say what it calls
      // (tool-sort.ts), which is a different question again.
      //
      // Types already in this workspace first — they're the ones that keep the
      // index from splitting into near-duplicate headings — then our defaults.
      type: [
        ...vocab.types.map((x) => ({ label: x, hint: "used here" })),
        ...OKF_TYPES.filter((d) => !vocab.types.includes(d.label)),
      ],
      trigger: TRIGGERS,
      schedule: CRON,
      timezone: TIMEZONES,
      agent: vocab.agents.map((a) => ({ label: a })),
      flow: vocab.flows.map((f) => ({ label: f })),
      // Before the bracket is open: a starting point. Once it's open, rule 3
      // takes over and adds verbs one at a time.
      methods: [
        { label: "[GET]", hint: "read-only — the default" },
        { label: "[GET, POST]" },
        { label: "[POST]", hint: "GraphQL and RPC-style APIs" },
        { label: "[GET, POST, PUT, PATCH, DELETE]", hint: "full CRUD" },
      ],
      status: [
        { label: "stable", hint: "the default" },
        { label: "draft", hint: "not ready to rely on" },
        { label: "deprecated", hint: "kept for history" },
      ],
      verify: [
        { label: "test -s outputs/report.md", hint: "a file was produced" },
        { label: "npm run build" },
        { label: "contains: done", hint: "the reply must mention this" },
        { label: "not-contains: error", hint: "the reply must not mention this" },
        { label: "matches: ^OK", hint: "regular expression over the reply" },
        { label: "file: outputs/report.md", hint: "exists and is non-empty" },
        { label: "judge: the reply cites a source", hint: "a fast model grades the reply against this sentence" },
      ],
      output: [{ label: "json", hint: "the reply ends with one ```json block" }],
      name: PROVIDERS.map((p) => ({ label: p.name, hint: `${p.title} — ${p.format}${p.baseUrl ? "" : ", needs base_url"}` })),
      format: [
        { label: "anthropic", hint: "spoken to directly (the default)" },
        { label: "openai", hint: "Chat Completions — through the runtime's translator" },
        { label: "responses", hint: "OpenAI Responses — the translator's second shape; PDFs cross" },
      ],
      auth: [
        { label: "bearer", hint: "authorization: Bearer (the default)" },
        { label: "x-api-key", hint: "Anthropic, DeepSeek, Ollama, Cloudflare" },
      ],
      params: [
        { label: "temperature", insert: "temperature: 0.2" },
        { label: "seed", insert: "seed: 7", hint: "repeatable sampling, where supported" },
        { label: "top_p", insert: "top_p: null", hint: "null removes it from the request" },
        { label: "response_format", insert: "response_format:\n    type: json_object" },
      ],
      each: [
        { label: "lines", hint: "one instance per line of the previous result" },
        { label: "items", hint: "one per element of the previous output: json array" },
        { label: "rows of project/storage/x.csv", hint: "one per CSV row" },
      ],
    };
    // A field whose values are a closed set in the schema offers all of them:
    // the hand-written ones (with their hints) that the schema allows here,
    // then every other allowed value, so a value added to frontmatter-fields.ts
    // is offered with no second edit (and eval's trigger: is not a flow's).
    // The file's kind as the checker reads it (library/<kind>/…, .claude/agents/…
    // included). A nested key counts only inside the job block that owns it
    // (guardrail:\n  sandbox: ), never inside some other mapping.
    // Only in the frontmatter: a `size: ` in the prose is not a field.
    // The key's parent is the nearest line above that is less indented
    // (comments and blank lines skipped); only a top-level job block counts.
    const allowed = spec?.values ?? spec?.examples
      ?? (spec?.type === "boolean" ? ["true", "false"] : undefined);
    if (key === "can" && event && !mayAskOn(event)) return null;
    // An object already written as a block under its key: a one-line value above it would not be YAML.
    if (spec?.type === "object") {
      const next = /^[^\n]*\n(?:[ \t]*(?:#[^\n]*)?\r?\n)*([ \t]*)[^\s#]/.exec(after);
      if (next && next[1].length > /^\s*/.exec(line)![0].length) return null;
    }
    const items = allowed
      ? [...(byKey[key] ?? []).filter((c) => allowed.includes(c.label)), ...allowed.filter((v) => !(byKey[key] ?? []).some((c) => c.label === v)).map((v) => ({ label: v }))]
      : Object.hasOwn(byKey, key) ? byKey[key] : undefined;
    if (items?.length) {
      const choices = filter(items, partial);
      const scalarValue = spec && [spec.type].flat().includes("string") && key !== "methods";
      const values = scalarValue ? choices.map(scalarItem) : choices;
      const to = from + length;
      const separated = text[to] === "#" ? values.map((i) => ({ ...i, insert: (i.insert ?? i.label) + " " })) : values;
      return separateValue({ from, to, query: partial, items: separated, title: key });
    }
  }

  // 4. `- item` under a list field — look upward for the field name.
  const listItem = line.match(/^(\s*)-\s*(\S*)$/);
  if (listItem) {
    const partial = listItem[2];
    const from = cursor - partial.length;
    const block = blockList(listItem[1]);
    if (!block) return null;
    const { owner, chosen, indent, prior } = block;
    if (owner === "after" && chosen.length) return null;
    const items = listOptions(owner, indent, prior, false);
    if (items) {
      const titles: Record<string, string> = {
        tools: "tools — built-ins and your own; anything here is granted",
        secrets: "secrets — resolved server-side, never shown to the model",
        skills: "skills — omit the list entirely to inherit all of them",
      };
      const used = new Set(chosen.map((c) => listIdentity(owner, c)));
      return {
        from,
        to: tokenEnd,
        query: partial,
        items: filter(items.filter((i) => !used.has(listIdentity(owner, i.label))), partial).map((choice) => {
          const item = scalarItem(choice);
          return before[from - 1] === "-" ? { ...item, insert: " " + (item.insert ?? item.label) } : item;
        }),
        title: titles[owner] ?? owner,
      };
    }
  }

  // When the field already has a value, replace only the key. A field
  // snippet (such as "retry: 1") is for a line still being written.
  const keyMenu = (query: string, items: Completion[], title: string): CompletionContext => {
    const to = query.length || /^[a-z_]/i.test(after) ? tokenEnd : cursor;
    if (text[to] === ":") {
      items = items.map((item) => ({ ...item, insert: (item.insert ?? item.label).split(":", 1)[0] }));
    }
    return { from: cursor - query.length, to, query, items, title };
  };

  // 5. An indented mapping line under headers:, query: or env: — the credential
  //    goes in the value, so suggest the whole pair rather than the key alone.
  const mapping = line.match(/^(\s+)([A-Za-z][A-Za-z0-9-]*)?$/);
  if (mapping && kind !== "flow") {
    const partial = mapping[2] ?? "";
    const priorLines = before.slice(0, lineStart).split("\n").reverse();
    const owner = priorLines
      .find((l) => /^\s*[a-zA-Z_][a-zA-Z0-9_-]*:\s*$/.test(l))
      ?.trim()
      .replace(":", "");
    const byOwner: Record<string, Completion[]> = {
      headers: HEADER_NAMES,
      query: QUERY_NAMES,
      env: QUERY_NAMES,
    };
    const items = owner ? byOwner[owner] : undefined;
    if (items) {
      const matched = filter(items, partial);
      // A header we don't know is still a header. Offer the pair shape for
      // whatever was typed, so an unrecognised name never means no help.
      const custom: Completion[] =
        partial.length >= 2 && !matched.some((m) => m.label.toLowerCase() === partial.toLowerCase())
          ? [
              {
                label: partial,
                insert: `${partial}: \${SECRET_NAME}`,
                hint: "custom — value takes a ${SECRET}",
              },
            ]
          : [];
      return keyMenu(partial, [...matched, ...custom], `${owner} — the value is where the credential goes`);
    }
  }

  // 5b. An indented line inside one of the four job blocks (governance,
  //     guardrail, observability, evaluation): that job's fields for this
  //     kind of file — the block takes nothing else.
  const nested = line.match(/^(\s+)([a-zA-Z_][a-zA-Z0-9_-]*|)$/);
  if (inFront && nested) {
    const header = before.slice(0, lineStart).split("\n").reverse().find((l) => /^\S/.test(l));
    const job = JOBS.find((j) => new RegExp(`^${j.name}\\s*:\\s*$`).test(header ?? ""));
    if (job) {
      const schemaKind = isAgentsMd(path) ? "agents-md" : SCHEMA_OF[kind];
      const keys = new Set(schemaKind ? fieldsOfJob(schemaKind, job.name) : []);
      const partial = nested[2] ?? "";
      const choices = fieldsFor(path, kind).filter((c) => keys.has(c.label.split(".")[0]!));
      return keyMenu(partial, filter(choices, partial, Infinity), `${job.title} — ${job.what}`);
    }
  }

  // 5c. A key inside a mapping whose keys the schema lists (web.browse:).
  if (inFront && nested) {
    const inside = nestedFields(nested[1].length, prior);
    if (inside) {
      const partial = nested[2] ?? "";
      const parent = mappingPath(nested[1].length, prior);
      return keyMenu(partial, filter(inside.map((f) => ({ label: f.key, insert: `${f.key}:${f.type === "object" ? "" : " "}`, hint: f.help })), partial, Infinity), `${parent} settings`);
    }
  }

  // 6. An indented option under a flow step — the body's steps, never a
  //    line inside the frontmatter.
  if (step && /^\s+(?:[a-z][a-z_-]*)?$/.test(line)) {
    const partial = line.trim();
    return keyMenu(partial, filter(STEP_OPTIONS, partial, Infinity), "Flow option");
  }

  // 7. A bare word at the start of a frontmatter line — offer the fields for
  //    this kind of file. This is where you learn the format by writing it.
  if (inFront && /^[a-zA-Z_][a-zA-Z0-9_-]*$|^$/.test(line)) {
    return keyMenu(line, filter(fieldsFor(path, kind), line, Infinity), `${kind} fields`);
  }

  return null;
}

/** Forms use the same choices as the editor at an empty field value. */
export function fieldCompletions(path: string, key: string, vocab: Vocabulary, options: { list?: boolean } = {}): Completion[] {
  const text = `---\n${key}: ${options.list ? "[" : ""}`;
  return completionsAt(path, text, text.length, vocab)?.items ?? [];
}

/** Path choices for a flow-step form, with offsets into the field itself. */
export function flowOptionCompletionsAt(key: string, value: string, cursor: number, vocab: Vocabulary, prefix = ""): CompletionContext | null {
  if (key === "schema" && /^\s*[\[{]/.test(value)) return null;
  const head = `1. [[agent]] — Work\n   ${key}: ${prefix}`;
  const found = completionsAt("flows/edit.md", head + value, head.length + cursor, vocab);
  if (!found || !["Project path", "Storage path"].includes(found.title) || found.from < head.length) return null;
  return { ...found, from: found.from - head.length, to: (found.to ?? head.length + cursor) - head.length };
}

/** Preserve the preceding command arguments or list entries on selection. */
export function flowStepPathSource(vocab: Vocabulary, key: string, prefix = "") {
  return (value: string): Completion[] => {
    const found = flowOptionCompletionsAt(key, value, value.length, vocab, prefix);
    return found?.items.map(item => ({
      ...item,
      insert: value.slice(0, found.from) + (item.insert ?? item.label),
    })) ?? [];
  };
}
