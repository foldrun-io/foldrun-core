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

import { PROVIDERS } from "./providers.ts";
import { FRONTMATTER, JOBS, STEP_OPTIONS as STEP_OPTION_SCHEMA, fieldsOfJob, schemaKindOf, type Job, type SchemaKind } from "./frontmatter-fields.ts";

export interface Vocabulary {
  agents: string[];
  flows: string[];
  skills: string[];
  tools: string[];
  secrets: string[];
  scripts: string[]; // already prefixed: workspace/scripts/x.py
  /** Everything [[ ]] can point at besides agents and flows: knowledge and
   *  memory docs, and paths in the file store. One reference syntax for the
   *  whole workspace — the Obsidian instinct, honoured. */
  docs?: { name: string; hint: string }[];
  /** OKF `type:` values already used here. The index groups by exact string,
   *  so offering what exists is what keeps a bundle consistent. */
  types: string[];
  /** The gateway's catalogue, when this workspace declares a provider —
   *  full ids with price and capability in the hint. Tiers stay first:
   *  they are the portable answer, the catalogue is the informed one. */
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
  query: string;
  items: Completion[];
  /** Shown above the list, e.g. "HTTP method". */
  title: string;
}

// Each family's latest (FOL-753); a pinned version or another provider's
// model comes from the vocabulary below.
const MODELS: Completion[] = [
  { label: "haiku", hint: "the latest Haiku — cheap, for checks and triage" },
  { label: "sonnet", hint: "the latest Sonnet — the working default" },
  { label: "opus", hint: "the latest Opus — the most capable" },
  { label: "fable", hint: "the latest Fable — the largest" },
];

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
  { label: "text", hint: "extract_text — an image, scanned PDF, office file, audio or video as text (Persian + English OCR, speech)" },
  { label: "install", hint: "install apt, pip or npm packages mid-run — every agent has it; disallowedTools: [install] removes it" },
  { label: "search", hint: "search_files — ranked full-text search over knowledge, memory, state and storage" },
  { label: "history", hint: "recall_runs + read_run — what this project's earlier runs concluded, and what each agent said" },
  { label: "desks", hint: "recall_desk_runs + read_desk_run — the same, for every other project in the account" },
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

const SDK_TOOL_NAMES: Completion[] = [
  { label: "Read", hint: "exact SDK name" },
  { label: "Write", hint: "exact SDK name" },
  { label: "Edit", hint: "exact SDK name" },
  { label: "Glob", hint: "exact SDK name" },
  { label: "Grep", hint: "exact SDK name" },
  { label: "Bash", hint: "exact SDK name" },
  { label: "MultiEdit", hint: "exact SDK name" },
  { label: "NotebookEdit", hint: "exact SDK name" },
  { label: "TodoWrite", hint: "exact SDK name" },
];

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

const TRANSPORTS: Completion[] = [
  { label: "http", hint: "an API — needs base:" },
  { label: "script", hint: "an executable — needs run:" },
  { label: "mcp", hint: "an MCP server — needs command: or url:" },
  { label: "graphql", hint: "a GraphQL API — needs url:" },
  { label: "websocket", hint: "a WebSocket — needs url: (ws:// or wss://)" },
  { label: "grpc", hint: "a gRPC service — needs target: and proto: (or reflection: true)" },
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
    { label: "model", insert: "model: sonnet" },
    { label: "effort", insert: "effort: high", hint: "how hard it thinks" },
    { label: "max_output_tokens", insert: "max_output_tokens: 16000", hint: "the longest one reply may be, in tokens" },
    { label: "tools", insert: "tools:\n  - write", hint: "what the runtime gives it" },
    { label: "secrets", insert: "secrets:\n  - ", hint: "credentials it may spend" },
    { label: "skills", insert: "skills:\n  - ", hint: "allowlist; omit to inherit all" },
    { label: "scripts", insert: "scripts:\n  - name: \n    run: \n    description: " },
    { label: "runtime", insert: "runtime:\n  python: \"3\"\n  packages: []" },
    { label: "resources", insert: "resources:\n  cpu: 2\n  memory: 4Gi", hint: "cores, memory and disk in numbers, over the size class's" },
    { label: "mcpServers", insert: "mcpServers:\n  " },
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
    { label: "transport", insert: "transport: http", hint: "http | script | mcp | graphql | websocket | grpc" },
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
        "transport: graphql\nurl: https://api.example.com/graphql\nheaders:\n  Authorization: Bearer ${TOKEN_NAME}",
      hint: "a GraphQL API: named operations, or a read-only query tool and its schema",
    },
    {
      label: "operations (graphql)",
      insert: "operations:\n  - queries.graphql",
      hint: "graphql: each named query or mutation becomes a tool",
    },
    { label: "mutations", insert: "mutations: true", hint: "graphql: the generic query tool may send mutations" },
    { label: "persisted", insert: "persisted: apq", hint: "graphql: Automatic Persisted Queries" },
    {
      label: "websocket",
      insert: "transport: websocket\nurl: wss://stream.example.com\nheaders:\n  Authorization: Bearer ${TOKEN_NAME}",
      hint: "a WebSocket: a send and a read tool on one socket while the agent runs",
    },
    { label: "protocols", insert: "protocols: [v1.json]", hint: "websocket: subprotocols to offer" },
    {
      label: "grpc",
      insert: "transport: grpc\ntarget: api.example.com:443\nproto: [service.proto]\nheaders:\n  authorization: Bearer ${TOKEN_NAME}",
      hint: "a gRPC service: each method in its .proto a tool",
    },
    { label: "target", insert: "target: api.example.com:443", hint: "grpc: the server's host:port" },
    { label: "proto", insert: "proto: [service.proto]", hint: "grpc: .proto files beside the tool file" },
    { label: "reflection", insert: "reflection: true", hint: "grpc: ask the server what it offers" },
    { label: "services", insert: "services: [Service]", hint: "grpc: only these services" },
    { label: "plaintext", insert: "plaintext: true", hint: "grpc: HTTP/2 without TLS" },
    { label: "max_messages", insert: "max_messages: 100", hint: "grpc: a server stream is read up to this many messages" },
    { label: "query", insert: "query:\n  key: ${API_KEY}" },
    { label: "run", insert: "run: workspace/scripts/", hint: "script tools" },
    { label: "args", insert: "args:\n  name: what it is" },
    { label: "command", insert: "command: npx", hint: "mcp over stdio" },
    { label: "url", insert: "url: https://", hint: "mcp over http, a graphql endpoint, or a websocket address (wss://)" },
  ],
  flow: [
    { label: "name", insert: "name: " },
    { label: "trigger", insert: "trigger: manual" },
    { label: "schedule", insert: "schedule: \"0 6 * * MON\"" },
    { label: "timezone", insert: "timezone: Australia/Sydney" },
    { label: "model", insert: "model: sonnet", hint: "every agent in the flow, unless its line says" },
    { label: "effort", insert: "effort: high", hint: "every agent in the flow, unless its line says" },
    { label: "max_output_tokens", insert: "max_output_tokens: 16000", hint: "every agent's longest reply, unless its line says" },
  ],
  evalFile: [
    { label: "name", insert: "name: " },
    { label: "agent", insert: "agent: " },
    { label: "flow", insert: "flow: ", hint: "instead of agent:" },
    { label: "model", insert: "model: haiku", hint: "the judge's model" },
    { label: "effort", insert: "effort: low", hint: "the judge's effort" },
  ],
  // memory/ and knowledge/ are OKF bundles — `type` is the spec's one
  // required field, the rest are its v0.2 provenance and lifecycle signals.
  // A hook's hook.md: every field comes from the schema (fieldsFor), templates only add an insert.
  hook: [
    { label: "on", insert: "on: tool.before", hint: "tool.before | tool.after | agent.before | agent.after | webhook.before | run.before" },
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
  { label: "retry", insert: "retry: 1" },
  { label: "timeout", insert: "timeout: 300", hint: "seconds" },
  { label: "verify", insert: "verify: ", hint: "shell command, or contains:/matches:/file:/judge:" },
  { label: "run", insert: "run: ", hint: "run this shell command in the agent's sandbox, no model" },
  { label: "output", insert: "output: json", hint: "the agent returns a JSON value" },
  { label: "each", insert: "each: items", hint: "fan out: lines | items | rows of <csv>" },
  { label: "model", insert: "model: haiku" },
  { label: "effort", insert: "effort: high", hint: "this agent in this flow only" },
  { label: "max_output_tokens", insert: "max_output_tokens: 16000", hint: "the longest one reply may be, this agent in this flow only" },
  { label: "approve", insert: "approve: true", hint: "pause for a human" },
];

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
const MAX_ITEMS = 40;
const filter = (items: Completion[], query: string) => {
  if (!query) return items.slice(0, MAX_ITEMS);
  const q = query.toLowerCase();
  const starts = items.filter((i) => i.label.toLowerCase().startsWith(q));
  const contains = items.filter(
    (i) => !i.label.toLowerCase().startsWith(q) && i.label.toLowerCase().includes(q),
  );
  return [...starts, ...contains].slice(0, MAX_ITEMS);
};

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

  // 1. [[wikilink]] — agents and flows, anywhere.
  const open = before.lastIndexOf("[[");
  if (open !== -1 && !before.slice(open).includes("]]") && !before.slice(open).includes("\n")) {
    const query = before.slice(open + 2);

    // Inside a frontmatter list that names files — `tools: [read, [[` or
    // `  - [[` under `skills:` — the bracket means "one of mine", so offer
    // that field's files and nothing else. `[[search]]` in tools: is how a
    // tool named after a runtime group gets granted; offering the group
    // here would defeat the point of the brackets.
    const inlineOwner = line.match(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):\s*(?:\[.*)?\[\[[^\]]*$/)?.[1];
    const blockOwner = /^\s+-\s*\[\[/.test(line)
      ? before.slice(0, lineStart).split("\n").reverse().find((l) => /^\s*[a-zA-Z_][a-zA-Z0-9_]*:\s*$/.test(l))?.trim().replace(":", "")
      : undefined;
    const owner = inlineOwner ?? blockOwner;
    const byField: Record<string, Completion[]> = {
      tools: vocab.tools.map((t) => ({ label: t, hint: "your tool" })),
      skills: vocab.skills.map((sk) => ({ label: sk, hint: "skill" })),
      agents: vocab.agents.map((a) => ({ label: a, hint: "agent" })),
      delegate: vocab.agents.map((a) => ({ label: a, hint: "agent" })),
      after: vocab.flows.map((f) => ({ label: `flow:${f}`, hint: "flow" })),
    };
    if (owner && byField[owner]) {
      return {
        from: open + 2,
        query,
        items: filter(byField[owner], query).map((i) => ({ ...i, insert: `${i.label}]]` })),
        title: `${owner} — a link names one of your files; a bare name may be a built-in`,
      };
    }

    const items: Completion[] = [
      ...vocab.agents.map((a) => ({ label: a, hint: "agent" })),
      ...vocab.flows.map((f) => ({ label: `flow:${f}`, hint: "flow" })),
      // Knowledge, memory and files join the same bracket: in a flow the
      // first link on a step line stays structural (the parser only reads
      // that one), and everywhere else the runner resolves these to the
      // real relative path before the model sees the prompt.
      ...(vocab.docs ?? []).map((d) => ({ label: d.name, hint: d.hint })),
    ];
    // The bracket is offered everywhere, because a link between documents is
    // worth writing whether or not a model ever expands it. But only text
    // that BECOMES A PROMPT is expanded — an agent's body, a step's
    // instruction, an eval's task, and what a person types at a gate. In a
    // knowledge or tool document the link stays literal, which is the right
    // behaviour and the wrong thing to leave unsaid: the list used to say
    // "Link" in both cases and let people infer the difference.
    return {
      from: open + 2,
      query,
      items: filter(items, query),
      title: resolvesLinks(path)
        ? "Link — expanded to a real path before the model sees it"
        : "Link — literal here; expanded only where text becomes a prompt",
    };
  }

  // 2. ${SECRET} — inside a header, env or query value.
  const dollar = before.lastIndexOf("${");
  if (dollar !== -1 && !before.slice(dollar).includes("}") && !before.slice(dollar).includes("\n")) {
    const query = before.slice(dollar + 2);
    return {
      from: dollar + 2,
      query,
      items: filter(
        vocab.secrets.map((s) => ({ label: s, insert: `${s}}`, hint: "secret" })),
        query,
      ),
      title: "Secret — resolved server-side, never shown to the model",
    };
  }

  // 3. Inside an unclosed inline list — `methods: [GET, ` — offer what hasn't
  //    been chosen yet, one at a time. Fixed combinations were the wrong
  //    model: nobody wants a menu of every permutation, they want to add the
  //    next verb.
  const inlineList = line.match(/^(\s*)([a-zA-Z_][a-zA-Z0-9_]*):\s*\[([^\]]*)$/);
  if (inlineList) {
    const [, , key, inside] = inlineList;
    // The inline and block forms of a list are the same field — `tools: [a, b]`
    // and `tools:\n  - a` must complete identically, or the shorthand people
    // actually write is the one the editor abandons.
    const options: Record<string, Completion[]> = {
      methods: METHODS,
      tags: [],
      tools: [...TOOL_GROUPS, ...vocab.tools.map((t) => ({ label: t, hint: "your tool" })), ...SDK_TOOL_NAMES],
      disallowedTools: [...TOOL_GROUPS, { label: "Bash" }, { label: "Write" }],
      secrets: vocab.secrets.map((se) => ({ label: se, hint: "secret" })),
      skills: vocab.skills.map((sk) => ({ label: sk, hint: "skill" })),
      agents: vocab.agents.map((a) => ({ label: a, hint: "consult mid-run" })),
      delegate: vocab.agents.map((a) => ({ label: a, hint: "agent" })),
    };
    const all = options[key];
    if (all) {
      const lastComma = inside.lastIndexOf(",");
      const partial = inside.slice(lastComma + 1).trim();
      const chosen = inside
        .slice(0, lastComma + 1)
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const remaining = all.filter((m) => !chosen.includes(m.label.toUpperCase()));
      const items = filter(remaining, partial).map((m) => ({
        ...m,
        // Close the list when it's the last one left, so the common case is
        // one keystroke rather than two.
        insert: remaining.length === 1 ? `${m.label}]` : m.label,
      }));
      if (items.length) {
        return {
          from: cursor - partial.length,
          query: partial,
          items,
          title: chosen.length
            ? `${key} — ${chosen.join(", ")} chosen; add another or type ]`
            : `${key} — pick one, then comma for the next`,
        };
      }
    }
  }

  // 4. `key: value` — the value side of a known field.
  const kv = line.match(/^(\s*)([a-zA-Z_][a-zA-Z0-9_]*):\s*(\S*)$/);
  if (kv) {
    const [, , key, partial] = kv;
    const from = cursor - partial.length;
    const byKey: Record<string, Completion[]> = {
      model: [...MODELS, ...(vocab.models ?? []).map((m) => ({ label: m.id, hint: m.hint }))],
      effort: EFFORTS,
      // `type:` is OKF's field and only OKF's — an open vocabulary describing
      // what a piece of knowledge is about, on knowledge and memory files.
      // Nothing else declares what it is: an agent or a flow is identified by
      // the directory it sits in. Tools say how they connect in `transport:`,
      // which is a different question again.
      //
      // Types already in this workspace first — they're the ones that keep the
      // index from splitting into near-duplicate headings — then our defaults.
      type: [
        ...vocab.types.map((x) => ({ label: x, hint: "used here" })),
        ...OKF_TYPES.filter((d) => !vocab.types.includes(d.label)),
      ],
      transport: TRANSPORTS,
      trigger: TRIGGERS,
      schedule: CRON,
      timezone: TIMEZONES,
      agent: vocab.agents.map((a) => ({ label: a })),
      flow: vocab.flows.map((f) => ({ label: f })),
      run: vocab.scripts.map((s) => ({ label: s, hint: "script" })),
      // Before the bracket is open: a starting point. Once it's open, rule 3
      // takes over and adds verbs one at a time.
      methods: [
        { label: "[GET]", hint: "read-only — the default" },
        { label: "[", hint: "build the list yourself" },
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
        { label: "contains: ", hint: "the reply must mention this" },
        { label: "not-contains: ", hint: "the reply must not mention this" },
        { label: "matches: ", hint: "regular expression over the reply" },
        { label: "file: outputs/report.md", hint: "exists and is non-empty" },
        { label: "judge: ", hint: "a fast model grades the reply against this sentence" },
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
        { label: "rows of workspace/storage/x.csv", hint: "one per CSV row" },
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
    const close = text.indexOf("\n---", 3);
    // The parser's opener (matter.ts opensFrontmatter): a BOM allowed, `----` is prose.
    const inFront = /^\uFEFF?---(?!-)/.test(text) && (close === -1 || cursor <= close);
    const schemaKind = inFront ? schemaKindOf(path) : null;
    // The key's parent is the nearest line above that is less indented
    // (comments and blank lines skipped); only a top-level job block counts.
    let block: string | null = null;
    if (kv[1] !== "") {
      for (const l of before.slice(0, lineStart).split("\n").reverse()) {
        const body = l.replace(/\s+#.*$/, "");
        if (!body.trim() || body.trim().startsWith("#")) continue;
        const ind = body.match(/^\s*/)![0].length;
        if (ind >= kv[1].length) continue;
        block = ind === 0 ? (body.match(/^([a-z]+):\s*$/)?.[1] ?? null) : null;
        break;
      }
    }
    const owned = kv[1] === "" || (!!schemaKind && !!block && (JOBS as readonly { name: string }[]).some((j) => j.name === block) && fieldsOfJob(schemaKind, block as Job).includes(key));
    const allowed = schemaKind && owned ? FRONTMATTER[schemaKind]?.find((f) => f.key === key && !f.legacy)?.values : undefined;
    const items = allowed
      ? [...(byKey[key] ?? []).filter((c) => allowed.includes(c.label)), ...allowed.filter((v) => !(byKey[key] ?? []).some((c) => c.label === v)).map((v) => ({ label: v }))]
      : byKey[key];
    if (items?.length) return { from, query: partial, items: filter(items, partial), title: key };
  }

  // 4. `- item` under a list field — look upward for the field name.
  const listItem = line.match(/^(\s+)-\s*(\S*)$/);
  if (listItem) {
    const partial = listItem[2];
    const from = cursor - partial.length;
    const priorLines = before.slice(0, lineStart).split("\n").reverse();
    const owner = priorLines.find((l) => /^\s*[a-zA-Z_][a-zA-Z0-9_]*:\s*$/.test(l))?.trim().replace(":", "");
    const byOwner: Record<string, Completion[]> = {
      // One list now: built-ins and your own tools are granted the same way.
      // Groups first (they cover most needs), then your own tools — the ones
      // you can't guess — then the exact SDK names.
      tools: [
        ...TOOL_GROUPS,
        ...vocab.tools.map((t) => ({ label: t, hint: "your tool" })),
        ...SDK_TOOL_NAMES,
      ],
      secrets: vocab.secrets.map((s) => ({ label: s, hint: "secret" })),
      skills: vocab.skills.map((s) => ({ label: s, hint: "skill" })),
      // Colleagues: a consult (agents:) or a delegate (subagents:).
      agents: vocab.agents.map((a) => ({ label: a, hint: "consult — answers, no tools" })),
      subagents: vocab.agents.map((a) => ({ label: a, hint: "delegate — own context and tools" })),
      // Every group: a denial takes each away (tool-names.ts toolDenials).
      disallowedTools: [...TOOL_GROUPS, { label: "Bash" }, { label: "Write" }],
      when: [{ label: "schema" }, { label: "urgent" }],
      expect: ASSERTIONS.map((a) => ({ ...a, insert: `${a.label}: ` })),
    };
    const items = owner ? byOwner[owner] : undefined;
    if (items) {
      const titles: Record<string, string> = {
        tools: "tools — built-ins and your own; anything here is granted",
        secrets: "secrets — resolved server-side, never shown to the model",
        skills: "skills — omit the list entirely to inherit all of them",
      };
      return {
        from,
        query: partial,
        items: filter(items, partial),
        title: titles[owner!] ?? owner!,
      };
    }
  }

  // 5. An indented mapping line under headers:, query: or env: — the credential
  //    goes in the value, so suggest the whole pair rather than the key alone.
  const mapping = line.match(/^(\s+)([A-Za-z][A-Za-z0-9-]*)?$/);
  if (mapping && kind !== "flow") {
    const partial = mapping[2] ?? "";
    const priorLines = before.slice(0, lineStart).split("\n").reverse();
    const owner = priorLines
      .find((l) => /^\s*[a-zA-Z_][a-zA-Z0-9_]*:\s*$/.test(l))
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
      return {
        from: cursor - partial.length,
        query: partial,
        items: [...matched, ...custom],
        title: `${owner} — the value is where the credential goes`,
      };
    }
  }

  // 5b. An indented line inside one of the four job blocks (governance,
  //     guardrail, observability, evaluation): that job's fields for this
  //     kind of file — the block takes nothing else.
  const fmClose = text.indexOf("\n---", text.indexOf("---") + 3);
  const insideFrontmatter = text.startsWith("---") && (fmClose === -1 || cursor <= fmClose);
  const nested = line.match(/^(\s+)([a-zA-Z_][a-zA-Z0-9_]*|)$/);
  if (insideFrontmatter && nested) {
    const header = before.slice(0, lineStart).split("\n").reverse().find((l) => /^\S/.test(l));
    const job = JOBS.find((j) => new RegExp(`^${j.name}\\s*:\\s*$`).test(header ?? ""));
    if (job) {
      const schemaKind = isAgentsMd(path) ? "agents-md" : SCHEMA_OF[kind];
      const keys = new Set(schemaKind ? fieldsOfJob(schemaKind, job.name) : []);
      const partial = nested[2] ?? "";
      return {
        from: cursor - partial.length,
        query: partial,
        items: filter(fieldsFor(path, kind).filter((c) => keys.has(c.label.split(".")[0]!)), partial),
        title: `${job.title} — ${job.what}`,
      };
    }
  }

  // 6. An indented option under a flow step — the body's steps, never a
  //    line inside the frontmatter.
  if (kind === "flow" && !insideFrontmatter && /^\s+(?:[a-z][a-z_-]*)?$/.test(line)) {
    const partial = line.trim();
    return {
      from: cursor - partial.length,
      query: partial,
      items: filter(STEP_OPTIONS, partial),
      title: "Flow option",
    };
  }

  // 7. A bare word at the start of a frontmatter line — offer the fields for
  //    this kind of file. This is where you learn the format by writing it.
  const fmEnd = text.indexOf("\n---", text.indexOf("---") + 3);
  const inFrontmatter = text.startsWith("---") && (fmEnd === -1 || cursor <= fmEnd);
  if (inFrontmatter && /^[a-zA-Z_][a-zA-Z0-9_-]*$|^$/.test(line)) {
    const from = cursor - line.length;
    return { from, query: line, items: filter(fieldsFor(path, kind), line), title: `${kind} fields` };
  }

  return null;
}
