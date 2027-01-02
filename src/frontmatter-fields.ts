// Every frontmatter field foldrun reads, per kind of file — as data.
//
// The one list. Before it, the fields lived in five places that drifted: the
// runtime's reads, the dashboard's completions, the scanner's typo lists, the
// docs, and the assistant's vocabulary — the completions offered `language:`
// on a flow, which no run reads. Now:
//
//   · completions.ts offers exactly these, in the browser (so this file is
//     pure data: no fs, no store);
//   · frontmatter-schema.ts checks values against them, for `foldrun check`,
//     the Checks page, the editor and the deploy's view;
//   · tests/frontmatter-schema.test.ts fails when the runner, parseFlow or a
//     tool parser reads a field missing here, or a completion offers one
//     that is not; foldrun-web's consistency test fails when one here is not
//     in the docs.
//
// A new field is added here first, then read.

import { BROWSE_ENVIRONMENT } from "./browse-environment.ts";
import { BROWSER_APIS } from "./providers.ts";
import { READY_SIZES, readySizeText } from "./resources.ts";
import { EFFORT_LEVELS, EFFORT_ALIASES } from "./model-names.ts";
export { EFFORT_LEVELS, EFFORT_ALIASES } from "./model-names.ts";

export const NETWORK_LEVELS = ["open", "trusted", "none"] as const;
const PRIORITIES = ["high", "normal", "low"] as const;
const UNITS = ["metric", "imperial"] as const;

export type FieldType = "string" | "number" | "boolean" | "list" | "object";

export const FIELD_PLACES = {
  reader: { cloud: "Shared field reader", local: "Shared field reader" },
  caps: { cloud: "Run executor applies the ceiling", local: "Run executor applies the ceiling" },
  grants: { cloud: "Runner resolves the grant", local: "Runner resolves the grant" },
  budget: { cloud: "Runner checks the spending budget", local: "Runner checks the spending budget" },
  compatibility: { cloud: "See compatibility behavior in the field description", local: "See compatibility behavior in the field description" },
  scheduler: { cloud: "Platform service", local: "No platform service in a manual run" },
  compute: { cloud: "Kubernetes resource limits", local: "No sandbox resource limit" },
  sandbox: { cloud: "Own pod or parent sandbox", local: "Shared files and network, separate context for own" },
  network: { cloud: "Egress policy at the proxy, according to enforcement settings", local: "No egress proxy around the process" },
  runtime: { cloud: "Packages in the sandbox image", local: "Local package installation; system packages need a container" },
  hooks: { cloud: "Runner and platform events", local: "Runner events; platform events need their service" },
  secrets: { cloud: "Declared grants; host-bound secrets through the proxy", local: "Declared grants in the host process; no sandbox site binding" },
  ask: { cloud: "Person inbox", local: "Local terminal" },
  block: { cloud: "See each member field", local: "See each member field" },
} as const;
export type FieldPlace = keyof typeof FIELD_PLACES;

export function fieldPlace(field: FieldSpec): FieldPlace {
  return field.place ?? (field.legacy ? "compatibility" : "reader");
}

export interface FieldSpec {
  key: string;
  /** Where the setting takes effect in a hosted run and a plain local run. */
  place?: FieldPlace;
  /** What YAML may hand over. "list" is also offered where the runtime
   *  splits `a, b` on one line, so such fields list "string" too. */
  type: FieldType | FieldType[];
  /** Canonical words offered by the editor. */
  values?: readonly string[];
  /** How the reader compares enum values. Completions keep the canonical spelling. */
  normalize?: "lowercase" | "trim-lowercase";
  /** A model name resolved by the runtime. */
  modelName?: true;
  /** Additional accepted spellings. */
  aliases?: Readonly<Record<string, string>>;
  /** How a flow option accepts a path. */
  pathValue?: "project-list" | "storage-list" | "project" | "file-assertion" | "rows" | "command";
  /** A scalar reference can also be written [[name]], a nested sequence in YAML. */
  linkedName?: boolean;
  references?: SchemaKind;
  /** Known examples of a field that also accepts free text. */
  examples?: readonly string[];
  /** The same examples as values, for a field that is an object: what its JSON Schema lists. */
  exampleValues?: readonly unknown[];
  /** Another function validates this field in full and is the one place
   *  that does; the schema only says the field exists. */
  validated?: boolean;
  /** A non-blank value must be present. */
  required?: boolean;
  /** An older name still read, or kept so the right message (not
   *  "unknown") reaches whoever wrote it. Not offered as a completion. */
  legacy?: boolean;
  /** One line: what it is. The completion's hint. */
  help: string;
  /** Which of the four jobs it does, when it does one (set from JOB_FIELDS
   *  below, not by hand): the block it may also be written in. */
  job?: Job;
  /** The keys inside it, where the editor and the JSON schema offer them.
   *  Whoever validates the field still decides (validated). */
  fields?: readonly FieldSpec[];
  /** Or, for a map of names a person chooses, the keys inside each entry. */
  entries?: readonly FieldSpec[];
}

/**
 * The four jobs of running agents — governance, guardrail, observability,
 * evaluation (the owner's choice of words, 21 Oct 2026). A field that does
 * one may be written flat, as always, or inside a block of that name:
 *
 *   guardrail:
 *     limits: {repeat: 5}
 *     network: [api.example.com]
 *
 * reads exactly as `limits:` and `network:` at the top. matter.ts folds the
 * blocks as it parses, so every reader sees flat keys; check reports a key
 * set both ways (config/conflict) or in the wrong block.
 */
export type Job = "governance" | "guardrail" | "observability" | "evaluation";

export const JOBS: readonly { name: Job; title: string; what: string }[] = [
  { name: "governance", title: "Governance", what: "who answers for it and what it may spend, decide and ship" },
  { name: "guardrail", title: "Guardrail", what: "what it may reach and call, and what stops it" },
  { name: "observability", title: "Observability", what: "what is recorded, and who is told" },
  { name: "evaluation", title: "Evaluation", what: "how its work is judged" },
];

export type SchemaKind = "agent" | "agents-md" | "flow" | "tool" | "skill" | "eval" | "hook";

/** What can start a flow. store.ts re-exports it; parseFlow and the editor
 *  read this one. */
export const FLOW_TRIGGERS = ["manual", "schedule", "webhook", "email", "flow", "once", "watch", "storage", "websocket"] as const;

const EFFORT = { values: EFFORT_LEVELS, aliases: EFFORT_ALIASES, normalize: "trim-lowercase" } as const;

const LOCALE = { validated: true } as const;

const HEADER: readonly FieldSpec[] = [
  { key: "name", type: "string", help: "matches the file or folder name (the project or organization for AGENTS.md); defaults to that name" },
  { key: "description", type: "string", help: "what it does and when to use it" },
  { key: "owner", type: "string", help: "who is accountable; defaults to the project's owner, then the organization's" },
  { key: "metadata", type: "object", help: "a map of your own keys for display and API readers" },
];

function header(kind: SchemaKind): FieldSpec[] {
  return HEADER.map((field) => field.key === "description" && (kind === "skill" || kind === "tool")
    ? { ...field, required: true, help: `Required — ${field.help}` }
    : field);
}

const STEP_CAPS: FieldSpec[] = [
  { key: "timeout", place: "caps", type: ["number", "string"], help: "maximum time per agent attempt, in seconds or as a duration (90s, 15m, 2h)" },
  { key: "max_turns", place: "caps", type: ["number", "string"], help: "maximum model turns per agent attempt" },
];

const MODEL: FieldSpec = { key: "model", type: "string", modelName: true, help: "fable | opus | sonnet | haiku | ergo (the latest of each), a pinned version (opus-5.5), a full model id, or provider/model (any model behind foldrun's proxy)" };
const MODEL_EFFORT: FieldSpec = { key: "effort", type: "string", ...EFFORT, help: "how long it thinks" };

const MODEL_DEFAULTS: FieldSpec[] = [
  { ...MODEL, help: "default model for agents that set none. " + MODEL.help },
  { ...MODEL_EFFORT, help: "default effort for agents that set none" },
];

const COMPUTE = { key: "compute", place: "compute", type: "object" } as const;

/** What one of `web.browse.identities:` takes beside the environment. */
const IDENTITY_FIELDS = ["engine", "version", "device", "user_agent", "locale", "timezone", "cookies", "cookie_domain", "storage", "storage_origin"];
const IDENTITY_ONLY: readonly FieldSpec[] = [
  { key: "proxy", type: "string", help: "a proxy address, or the NAME of a secret holding it" },
  { key: "headers", type: "object", help: "request headers this identity sends" },
  { key: "geolocation", type: "string", examples: ["-33.87,151.21"], help: "latitude,longitude" },
  { key: "permissions", type: "string", examples: ["geolocation,notifications"], help: "what pages are allowed, by name" },
  { key: "color_scheme", type: "string", values: ["light", "dark", "no-preference"], help: "the person prefers light or dark" },
  { key: "block", type: "string", examples: ["image,media,font"], help: "resource types not loaded" },
];
/** Who may run the browser, offered for `provider:`/`via:` completion: the
 *  organization's own cloud browser (foldrun = cloudagent, the default), a
 *  laptop client's own browser (local), or a remote vendor. Derived from
 *  BROWSER_APIS so a new vendor shows up without a second edit. */
const BROWSER_PROVIDER_VALUES: readonly string[] = [
  "foldrun", "cloudagent", "local",
  ...BROWSER_APIS.flatMap((a) => [a.name, ...(a.aliases ?? [])]),
];

/** `web.browse:`, key by key. browse-settings.test.ts holds it equal to what
 *  readBrowseSettings takes, so the editor offers nothing it would refuse. */
const BROWSE_BASE: readonly FieldSpec[] = [
  { key: "engine", type: "string", values: ["chromium", "chrome", "edge", "firefox", "safari", "webkit", "lightpanda", "obscura"], normalize: "lowercase", help: "which browser renders the page" },
  { key: "version", type: ["string", "number"], examples: ["stable", "beta", "dev"], help: "a release channel, or a build the image carries" },
  { key: "headless", type: "boolean", help: "false runs the browser with a window" },
  { key: "window", type: "string", values: ["current", "new"], help: "only with provider: local (a laptop client): current = your own signed-in Chrome (your opt-in), new (default) = a fresh window; refused in an agent or flow" },
  { key: "device", type: "string", examples: ["iPhone 15", "Pixel 7", "iPad Mini"], help: "a phone or tablet to be: screen, touch, user agent" },
  { key: "user_agent", type: "string", help: "the user agent every call sends" },
  { key: "locale", type: "string", examples: ["en-US"], help: "the browser's language" },
  { key: "timezone", type: "string", examples: ["Australia/Sydney"], help: "the browser's time zone, an IANA name" },
  ...BROWSE_ENVIRONMENT.map((e): FieldSpec => ({
    key: e.key, type: e.type, help: e.help,
    ...(e.values ? { values: e.values } : {}), ...(e.examples ? { examples: e.examples } : {}),
  })),
  { key: "cookies", type: "string", help: "NAME of a secret: the site's sign-in cookies" },
  { key: "cookie_domain", type: "string", examples: [".example.com"], help: "the site the cookies are for" },
  { key: "storage", type: "string", help: "NAME of a secret: the site's signed-in Web Storage" },
  { key: "storage_origin", type: "string", examples: ["https://www.example.com"], help: "the origin the storage is for" },
  { key: "state", type: "string", help: "a saved login every call loads and keeps" },
  { key: "state_key", type: "string", help: "NAME of a secret that encrypts the saved login" },
  { key: "live", type: "boolean", help: "keep the page open between a step's calls" },
  { key: "live_view", type: "boolean", help: "false: the page is not shown on the run page" },
  { key: "video", type: "boolean", help: "record every call" },
  { key: "allowed_domains", type: ["list", "string"], help: "the only sites this browser may reach" },
  { key: "deny", type: ["list", "string"], help: "browse actions it may never take" },
  { key: "boundaries", type: "boolean", help: "mark the page's words in every reply" },
  { key: "init", type: ["list", "string"], help: "project scripts run in every page first" },
  { key: "extensions", type: ["list", "string"], help: "project paths of unpacked Chrome extensions" },
  { key: "webgpu", type: "boolean", help: "give pages WebGPU" },
  { key: "ignore_https_errors", type: "boolean", help: "open pages whose certificate does not check out" },
  { key: "provider", type: "string", values: BROWSER_PROVIDER_VALUES, help: "who runs the browser: foldrun (or cloudagent) the organization's own cloud browser (the default), local a laptop client's own browser (the coding agent or Claude Code — see window:), or a remote vendor" },
  { key: "via", type: "string", values: BROWSER_PROVIDER_VALUES, help: "older spelling of provider: the browser that renders instead" },
  { key: "key", type: "string", help: "NAME of a secret: the vendor's key" },
  { key: "vendor_session", type: "object", help: "what the vendor's own session is asked for" },
];
export const BROWSE_IDENTITY_FIELDS: readonly FieldSpec[] = [
  ...BROWSE_BASE.filter((f) => IDENTITY_FIELDS.includes(f.key) || BROWSE_ENVIRONMENT.some((e) => e.key === f.key)),
  ...IDENTITY_ONLY,
];
export const BROWSE_FIELDS: readonly FieldSpec[] = [
  ...BROWSE_BASE,
  { key: "identities", type: "object", entries: BROWSE_IDENTITY_FIELDS, help: "named sets of these settings, chosen on a call as identity=<name>" },
];
const WEB_FIELDS: readonly FieldSpec[] = [
  { key: "browse", type: ["object", "string"], fields: BROWSE_FIELDS, help: "how the browser presents itself, or a vendor's name" },
];

const AGENT: FieldSpec[] = [
  ...STEP_CAPS,
  MODEL,
  MODEL_EFFORT,
  { ...COMPUTE, examples: READY_SIZES.map(readySizeText), exampleValues: READY_SIZES.map((s) => ({ vcpu: s.vcpu, memory: `${s.memGiB}Gi` })), help: "{vcpu, memory, disk} for this agent’s sandbox; only narrows the flow, project and organization limits" },
  { key: "media", type: "string", values: ["text", "as-is"], help: "what an image handed to it becomes: text (the default — read on foldrun's servers, no image tokens) or as-is (it looks at the image itself: UIs, charts, designs); recordings and documents are always read into text" },
  { key: "permissionMode", place: "grants", type: "string", values: ["plan"], help: "plan = read-only; no other mode changes anything here" },
  { key: "tools", place: "grants", references: "tool", type: ["list", "string"], help: "the one grant list" },
  { key: "tool_search", type: "boolean", help: "SDK steps use Claude Code's ToolSearch when deferrable definitions reach 10% of context. The foldrun engine defers MultiEdit, BashJob and Symbols even on small lists, and other searchable tools when they exceed 20. Scripts stay loaded. Set false to load all granted tools up front." },
  { key: "second_model", place: "scheduler", type: "string", help: "provider/model of ANOTHER provider than model:, who answers tools: [debate, review]; in foldrun code and in cloud runs, on foldrun's meter" },
  { key: "disallowedTools", place: "grants", references: "tool", type: ["list", "string"], help: "subtract from what it would otherwise have" },
  { key: "skills", place: "grants", references: "skill", type: ["list", "string"], help: "an allowlist; absent inherits every skill" },
  { key: "hooks", place: "hooks", references: "hook", type: ["list", "string", "object"], help: "hook names — tool and agent hooks (tool.before, tool.after, agent.before, agent.after), and run.before hooks (on: run.before) asked before each direct run of this agent; failure.before, approval.*, secret.before and network.before hooks asked about this agent; a Claude Code hooks: object is read as none" },
  { key: "apis", type: "list", help: "an HTTP API as a tool" },
  { key: "mcpServers", type: "object", help: "MCP servers, name → {command | url, args, env, headers}" },
  { key: "remotes", type: "list", help: "outside A2A agents it may call — [{name, card: the https URL of its agent card, secret?: a vault NAME sent as a bearer token, description?}]" },
  { key: "agents", place: "grants", references: "agent", type: ["list", "string"], help: "colleagues it may consult" },
  { key: "subagents", place: "grants", references: "agent", type: ["list", "string"], help: "colleagues it may delegate to" },
  { key: "sandbox", place: "sandbox", type: "string", values: ["own", "parent"], help: "when delegated to as a sub-agent: own = its own sandbox, tools, secrets and network; parent (default) = inside the delegating agent's" },
  { key: "secrets", place: "secrets", type: ["list", "string"], help: "keys it spends itself" },
  { key: "budget", place: "budget", type: ["number", "string"], help: "USD per run" },
  { key: "limits", place: "caps", type: "object", validated: true, help: "call limits including generate.<format>, each time the agent runs" },
  { key: "network", place: "network", type: ["string", "list", "object"], examples: NETWORK_LEVELS, validated: true, help: "open | trusted | none, sites, or {level, allow, defaults}" },
  { key: "web", type: "object", validated: true, fields: WEB_FIELDS, help: "providers for the web tool's actions" },
  { key: "provider", type: "object", help: "an Anthropic- or OpenAI-format endpoint for this agent" },
  { key: "runtime", place: "runtime", type: "object", help: "packages and system packages for its sandbox" },
  { key: "ask", place: "ask", type: "object", help: "{timeout} for tools: [ask]" },
  { key: "timezone", type: "string", ...LOCALE, help: "IANA name or offset" },
  { key: "language", type: "string", ...LOCALE, help: "BCP-47 tag" },
  { key: "region", type: "string", ...LOCALE, help: "two-letter country" },
  { key: "currency", type: "string", ...LOCALE, help: "three letters" },
  { key: "units", type: "string", values: UNITS, normalize: "lowercase", ...LOCALE, help: "metric | imperial" },
  { key: "calendar", type: "string", ...LOCALE, help: "an Intl calendar" },
  { key: "schedule", type: ["string", "object"], validated: true, legacy: true, help: "refused: only a flow has a clock" },
  { key: "use", type: ["list", "string"], validated: true, legacy: true, help: "retired: write tools:" },
];

const AGENTS_MD: FieldSpec[] = [
  ...STEP_CAPS,
  ...MODEL_DEFAULTS,
  { key: "size", place: "compute", type: "string", values: ["small", "large", "heavy"], help: "largest sandbox an agent may rent" },
  { key: "foldrun_version", type: ["string", "number"], help: "the format version this organization targets" },
  { key: "mdagent_version", type: ["string", "number"], legacy: true, help: "older spelling of foldrun_version" },
  { key: "provider", type: "object", help: "the model endpoint every agent here uses unless it names its own" },
  { key: "runtime", place: "runtime", type: "object", help: "packages for agents that declare none" },
  { key: "web", type: "object", validated: true, fields: WEB_FIELDS, help: "web.browse defaults" },
  { key: "network", place: "network", type: ["string", "list", "object"], examples: NETWORK_LEVELS, validated: true, help: "every agent's default network" },
  { key: "limits", place: "caps", type: "object", validated: true, help: "per-agent call ceilings including generate.<format>" },
  { key: "hooks", place: "hooks", references: "hook", type: ["list", "string"], help: "hooks every agent here runs, and the runner's and platform's hooks asked for everything here: run.before, run.after, failure.before, approval.*, secret.before, network.before, notify.before, deploy.before and deploy.after (a deploy reads the copy already live)" },
  { key: "timezone", type: "string", ...LOCALE, help: "default timezone" },
  { key: "language", type: "string", ...LOCALE, help: "default language" },
  { key: "region", type: "string", ...LOCALE, help: "default region" },
  { key: "currency", type: "string", ...LOCALE, help: "default currency" },
  { key: "units", type: "string", values: UNITS, normalize: "lowercase", ...LOCALE, help: "default units" },
  { key: "calendar", type: "string", ...LOCALE, help: "default calendar" },
  { key: "notify", type: ["string", "object"], help: "an email or URL told about failed runs and waiting approvals" },
  { key: "budget", place: "budget", type: ["number", "string"], help: "USD per month, or N/day | N/week | N/month" },
  { key: "priority", place: "scheduler", type: "string", values: PRIORITIES, help: "organization: where its runs stand in the queue" },
  { key: "concurrency", place: "scheduler", type: ["number", "string"], help: "organization: runs at once" },
  { ...COMPUTE, help: "{vcpu, memory, disk} the agents running here may hold together — the organization's pool, or this project's; only narrows the level above" },
  { key: "alerts", place: "scheduler", type: "object", validated: true, help: "thresholds that tell notify: — failure_rate (30%), min_runs, credits_day, run_minutes, stale_days, cost_spike, runs_per_hour, new_host" },
  { key: "capture", type: "string", values: ["full", "metadata"], help: "what runs record of each tool call: full (its input and output, secrets masked) or metadata (name, size and time only)" },
  { key: "network_enforce", place: "network", type: "boolean", help: "true: a site off an agent's network: list is refused, not only named in the trace. The organization's or the project's true is enough" },
  { key: "telemetry", type: "object", validated: true, help: "send each run as an OpenTelemetry trace — otlp: <https …/v1/traces>, headers: { authorization: ${SECRET} }" },
  { key: "deploy_block", place: "scheduler", type: "string", values: ["none", "secrets", "security"], help: "refuse a deploy on scanner findings: secrets (a key written in) or security (any security warning)" },
  { key: "judge", type: "object", validated: true, help: "the model every judge: here grades with — {model: haiku | sonnet | opus | fable or a pinned id, effort}; an eval's own model: wins" },
  { key: "schedule", type: ["string", "object"], validated: true, legacy: true, help: "refused: only a flow has a clock" },
];

const FLOW: FieldSpec[] = [
  ...STEP_CAPS,
  { key: "size", place: "compute", type: "string", values: ["small", "large", "heavy"], help: "largest sandbox an agent may rent" },
  { key: "limits", place: "caps", type: "object", validated: true, help: "per-agent tool call ceilings including generate.<format>, applied with project, organization and agent limits" },
  { key: "network", place: "network", type: ["string", "list", "object"], examples: NETWORK_LEVELS, validated: true, help: "network ceiling for agents in this flow" },
  { key: "trigger", place: "scheduler", type: "string", values: FLOW_TRIGGERS, help: "what starts it; any other value never fires" },
  { key: "schedule", place: "scheduler", type: "string", help: "cron, when trigger: schedule" },
  { key: "timezone", place: "scheduler", type: "string", validated: true, help: "the zone its schedule reads in" },
  ...MODEL_DEFAULTS,
  { key: "overlap", place: "scheduler", type: "string", values: ["skip", "queue"], validated: true, help: "skip | queue" },
  { key: "issues", place: "scheduler", type: "string", values: ["stay-open", "auto-close"], help: "what a good run does to this flow's open issues: stay-open (the default — a person resolves them) or auto-close" },
  { key: "priority", place: "scheduler", type: "string", values: PRIORITIES, validated: true, help: "high | normal | low" },
  { key: "catchup", place: "scheduler", type: "string", values: ["none", "last"], validated: true, help: "last | none" },
  { key: "on", place: "scheduler", type: "string", values: ["completed", "failed", "blocked", "any"], validated: true, help: "trigger: flow — completed | failed | blocked | any" },
  { key: "signature", place: "scheduler", type: "string", values: ["github", "stripe", "slack", "hmac", "standard"], validated: true, help: "standard (the Standard Webhooks spec: webhook-id/-timestamp/-signature) | github | stripe | slack | hmac" },
  { key: "signing_secret", place: "scheduler", type: "string", help: "the NAME of the vault secret a webhook's signature is checked with — never the value" },
  { key: "hooks", place: "hooks", references: "hook", type: ["list", "string"], help: "run.before hooks (on: run.before) asked before each new run of this flow, at every door; run.after, failure.before, approval.*, secret.before, network.before and notify.before hooks for its runs; and, with trigger: webhook, webhook.before hooks (on: webhook.before) that answer at the door before any run: refuse, reply as the sender expects, or start" },
  { key: "delivery", place: "scheduler", type: "string", values: ["body", "file"], help: "trigger: webhook — body (the default) hands the first agent the body; file also hands it the whole request (method, URL, headers, exact bytes) at inputs/webhook.json, for a signature check of your own" },
  { key: "after", place: "scheduler", references: "flow", type: ["string", "list"], help: "trigger: flow — the flow this one follows" },
  { key: "at", place: "scheduler", type: "string", help: "trigger: once — when" },
  { key: "url", place: "scheduler", type: "string", help: "trigger: watch — the page watched; trigger: websocket — the wss:// address the platform holds open (https:// with protocol: sse)" },
  { key: "every", place: "scheduler", type: ["string", "number"], help: "trigger: watch — how often" },
  { key: "path", place: "scheduler", type: "string", help: "trigger: storage — the prefix under storage/" },
  { key: "protocol", place: "scheduler", type: "string", values: ["websocket", "sse"], normalize: "trim-lowercase", validated: true, help: "trigger: websocket — websocket (the default) | sse: url: answers text/event-stream, resumed with Last-Event-ID" },
  { key: "headers", place: "scheduler", type: "object", validated: true, help: "trigger: websocket — headers on the opening request; ${SECRET} is filled by the platform, over wss:// or https:// only" },
  { key: "query", place: "scheduler", type: "object", validated: true, help: "trigger: websocket — query parameters on url:; ${SECRET} is filled by the platform, over wss:// or https:// only" },
  { key: "protocols", place: "scheduler", type: ["list", "string"], validated: true, help: "trigger: websocket — Sec-WebSocket-Protocol values to offer, in order" },
  { key: "send", place: "scheduler", type: ["list", "string", "object"], validated: true, help: "trigger: websocket — messages sent each time the socket opens (a subscribe frame); an object is sent as JSON; ${SECRET} filled, wss:// only" },
  { key: "filter", place: "scheduler", type: "object", validated: true, help: "webhook, email, flow, storage or websocket trigger: the fields a delivery (a socket's message) must have to start a run — e.g. {action: [opened], sender: {type: {not_in: [Bot]}}}" },
  { key: "idempotency", place: "scheduler", type: ["string", "boolean"], help: "a header name, or body:<field>, that marks a repeat delivery; none (or false) to turn off (signature: github defaults to x-github-delivery)" },
  { key: "debounce", place: "scheduler", type: ["string", "number"], help: "wait for a burst to end" },
  { key: "throttle", place: "scheduler", type: ["string", "number"], help: "at most one run per window" },
  { key: "sla", place: "scheduler", type: ["string", "number"], help: "tell someone when a run outlives it" },
  { key: "approve_within", type: ["string", "number"], help: "how long an approval may wait" },
  { key: "disable_after", place: "scheduler", type: ["number", "string"], help: "switch the flow off after this many failures in a row" },
  { key: "pause_when", type: "string", help: "a marker that pauses the flow when a run's result says it" },
  { key: "approvers", type: ["list", "string"], examples: ["admins"], help: "who may approve its gates" },
  { key: "budget", place: "budget", type: ["number", "string"], help: "USD per run: once a run has spent it, it asks before it starts the next agent (continue once, with more, or stop); an agent already started finishes" },
  { ...COMPUTE, help: "{vcpu, memory, disk} one run's agents may hold together at once — only narrows the project's and organization's" },
  { key: "live", type: "boolean", help: "true: agents may act for real in a test run" },
  { key: "a2a", place: "scheduler", type: "object", help: "serve this flow to outside agents over A2A 1.0 — {publish: true, name?, description?, examples?, public_card?, input?, accept_risk?: [agent]}; changing it needs project:manage" },
];

const TOOL: FieldSpec[] = [
  // Deprecated (owner, 13 Dec 2026): what a tool is follows from its fields
  // (tool-sort.ts). Still read where the fields cannot tell, so kept here —
  // check names it tool/transport-field, not unknown — and never offered.
  { key: "transport", type: "string", legacy: true, values: ["http", "script", "mcp", "graphql", "websocket",
    "grpc",
  ], help: "deprecated — what the tool is follows from its fields (run:, base:, url:, command:, target:); delete it" },
  { key: "type", type: "string", values: ["sse"], help: "mcp: sse selects the legacy SSE protocol; omit for Streamable HTTP" },
  { key: "outward", type: "boolean", help: "true: it changes something outside the project" },
  { key: "base", type: "string", help: "http: the API's base URL" },
  { key: "headers", type: "object", help: "http, mcp, graphql, websocket or grpc: request headers (a WebSocket's opening request; grpc: metadata); ${SECRET} is filled server-side" },
  { key: "query", type: "object", help: "http or websocket: query parameters on every call (a WebSocket's address); ${SECRET} is filled server-side" },
  { key: "methods", type: ["list", "string"], help: "http: GET, POST, PUT, PATCH, DELETE; grpc: the methods to offer — Service/Method" },
  { key: "openapi", type: "string", help: "http: an OpenAPI document for the operations" },
  { key: "operations", type: ["list", "object"], help: "http: which operations to offer; graphql: named queries and mutations, each a tool — inline documents or .graphql files beside the tool file" },
  { key: "mutations", type: "boolean", help: "graphql: true lets the generic query tool send mutations — read-only without it; false says so, and marks url: as a GraphQL endpoint" },
  { key: "persisted", type: "string", values: ["apq"], help: "graphql: apq — send each query's hash first, the document only when the server asks (Automatic Persisted Queries)" },
  { key: "rate", type: ["string", "number"], help: "http, graphql, websocket or grpc: N/s, N/minute, N/hour, or a number per second (a WebSocket's sends)" },
  { key: "timeout", type: ["number", "string"], help: "seconds one call may take (websocket: the most one call waits for a reply, at most 120)" },
  { key: "run", type: "string", help: "script: the program, relative to the tool" },
  { key: "args", type: ["object", "list"], help: "script: its arguments, name → what it is; mcp: the command's arguments" },
  { key: "interpreter", type: "string", help: "script: what runs it" },
  { key: "test_mode", type: "string", values: ["allow"], help: "script: allow — it may run in a test run" },
  { key: "secrets", place: "secrets", type: ["list", "string"], help: "script: secret names, or proxied | materialised" },
  { key: "runtime", place: "runtime", type: "object", help: "script: packages it needs" },
  { key: "network", place: "network", type: ["list", "string"], help: "script: the sites its program reaches, added to the granting agent's network: list — [api.example.com]" },
  { key: "code", type: "string", help: "script: the program inline" },
  { key: "command", type: "string", help: "mcp: the server's command" },
  { key: "env", type: "object", help: "mcp: its environment" },
  { key: "plugin", type: "string", help: "mcp, a folder tool: the plugin it came in — its command (./bin/server) runs from the tool's folder, with PLUGIN_ROOT and PLUGIN_DATA (state/plugins/<plugin>) set and filled in args:, env: and cwd:" },
  { key: "cwd", type: "string", help: "mcp, with plugin: where it starts — ./dir, ${PLUGIN_ROOT}/dir or ${PLUGIN_DATA}/dir; the tool's folder by default" },
  { key: "url", type: "string", help: "alone: an MCP server over http; with operations:, mutations: or persisted: a GraphQL endpoint; ws:// or wss://: a WebSocket" },
  { key: "protocols", type: ["list", "string"], help: "websocket: the subprotocols to offer (Sec-WebSocket-Protocol), in order" },
  { key: "guide", type: "string", legacy: true, help: "ignored — the guide is the body" },
  // `transport: grpc` (FOL-680).
  { key: "target", type: "string", help: "grpc: the server — host:port (443 when no port), or https://host:port" },
  { key: "proto", type: ["list", "string"], help: "grpc: .proto files beside the tool file; each unary or server-streaming method becomes a tool" },
  { key: "reflection", type: "boolean", help: "grpc: true — no .proto; ask the server what it offers (gRPC server reflection)" },
  { key: "services", type: ["list", "string"], help: "grpc: only these services' methods — present but empty offers none" },
  { key: "plaintext", type: "boolean", help: "grpc: true — HTTP/2 without TLS (h2c); a bound secret is never sent this way" },
  { key: "max_messages", type: "number", help: "grpc: the most messages a server stream is read for, 1 to 1000 (default 100)" },
];

const SKILL: FieldSpec[] = [
  { key: "when", type: ["list", "string"], help: "run tags it loads on" },
  // The Agent Skills format's own optional fields: not read, not wrong.
  { key: "license", place: "compatibility", type: "string", help: "Agent Skills format" },
  { key: "compatibility", place: "compatibility", type: "string", help: "Agent Skills format" },
  { key: "allowed-tools", place: "compatibility", type: ["string", "list"], help: "Agent Skills format: pre-approved tools — never acted on here: a skill does not pre-approve a tool" },
  // Claude Code's own skill fields (code.claude.com/docs/en/skills, read
  // 14 Dec 2026, FOL-799). Two decide who starts the skill and are read
  // (skill-fields.ts skillInvoke); `when_to_use` joins the description.
  // The rest load without effect and check names their foldrun home
  // (skill/portability).
  { key: "when_to_use", type: "string", help: "Claude Code: more on when to use it — added to the description the model chooses by" },
  { key: "disable-model-invocation", type: ["boolean", "string", "number"], help: "Claude Code: true — only a person starts it (the coding agent's /<skill>); never offered to the model" },
  { key: "user-invocable", place: "compatibility", type: ["boolean", "string", "number"], help: "Claude Code: false — only the model starts it; left out of the coding agent's / list" },
  { key: "disallowed-tools", place: "compatibility", type: ["string", "list"], help: "Claude Code: tools removed while the skill is active — the coding agent turns them off for the turn /<skill> starts; an agent's tools are its tools: and disallowedTools:" },
  { key: "model", place: "compatibility", type: "string", help: "Claude Code: the model for the skill's turn — not acted on here; the agent's model: is" },
  { key: "effort", place: "compatibility", type: "string", help: "Claude Code: effort for the skill's turn — not acted on here; the agent's effort: is" },
  { key: "context", place: "compatibility", type: "string", examples: ["fork"], help: "Claude Code: fork — run it in a sub-agent; not acted on here (use subagents:)" },
  { key: "agent", place: "compatibility", type: "string", help: "Claude Code: the sub-agent type for context: fork — not acted on here" },
  { key: "background", place: "compatibility", type: ["boolean", "string", "number"], help: "Claude Code: with context: fork — not acted on here" },
  { key: "hooks", place: "compatibility", type: "object", help: "Claude Code: hooks while the skill is active — not acted on here (hooks/ and hooks:)" },
  { key: "paths", place: "compatibility", type: ["string", "list"], help: "Claude Code: file globs that load the skill — not acted on here (when: tags)" },
  { key: "shell", place: "compatibility", type: "string", examples: ["bash", "powershell"], help: "Claude Code: bash | powershell for ! command blocks — not acted on here" },
  { key: "arguments", place: "compatibility", type: ["string", "list"], help: "Claude Code: names for the words after /<skill>, used as $name — the coding agent fills them; an agent reads the skill with no arguments" },
  { key: "argument-hint", place: "compatibility", type: ["string", "list"], help: "Claude Code: the hint shown while typing /<skill> — the coding agent shows it; `[issue-number]` unquoted reads as a list and is fine" },
];

const EVAL: FieldSpec[] = [
  { key: "agent", references: "agent", type: "string", help: "the agent it tests" },
  { key: "flow", references: "flow", type: "string", help: "or the flow" },
  { ...MODEL, help: "the judge's model" },
  { key: "effort", type: "string", ...EFFORT, help: "the judge's effort" },
  { key: "trigger", place: "scheduler", type: "string", values: ["deploy", "manual", "runs"], help: "deploy (default) | manual | runs — runs: grade real finished runs of the agent or flow instead of running cases" },
  { key: "sample", place: "scheduler", type: ["number", "string"], validated: true, help: "trigger: runs — the share of finished runs graded, 0 to 100 percent (default 25)" },
  { key: "improve", place: "scheduler", type: ["boolean", "number"], validated: true, help: "trigger: runs — true (or a count, default 5): propose a fix once that many graded runs failed" },
  { key: "live", type: "boolean", help: "true: real calls" },
  { key: "inputs", type: "boolean", help: "true: cases carry inputs" },
];

/** `webhook.before` is a flow's, at its webhook's door before any run (door.ts);
 *  `run.before` is asked before any new run is made at a door (start-hooks.ts,
 *  In/Out S3); `run.after` when a run has ended and `failure.before` when an
 *  agent failed, before a retry or a rescue (the runner's, start-hooks.ts
 *  resolveRunHooks); the platform's own (platform-hooks.ts): `approval.*`
 *  when a person decides a gate, `secret.before` and `network.before` in the
 *  egress proxy, `notify.before` before an alert or `notify:` leaves,
 *  `deploy.*` around a project deploy; the rest are an agent's, inside its
 *  sandbox (step-exec.ts). One rule for every name: `<thing>.before` /
 *  `<thing>.after` (owner, 13 Dec 2026). */
export const HOOK_EVENTS = [
  "tool.before", "tool.after", "agent.before", "agent.after",
  "model.before", "model.after", "subagent.before", "subagent.after",
  "memory.before", "compaction.before",
  "webhook.before", "run.before", "run.after", "failure.before",
  "approval.before", "approval.after", "secret.before", "network.before",
  "notify.before", "deploy.before", "deploy.after",
  "plugin",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];
export const HOOK_CAN = ["ask"] as const;
/** The events a hook may be granted `ask` on: one call (FOL-167), or an agent's start (FOL-794). */
export const HOOK_ASK_EVENTS: readonly HookEvent[] = ["tool.before", "agent.before"];

const HOOK: FieldSpec[] = [
  { key: "on", place: "hooks", type: "string", validated: true, values: HOOK_EVENTS, help: "plugin (the events are in hooks.json beside it, in the open Agent Plugins format) | tool.before | tool.after | agent.before | agent.after | model.before | model.after (each model call, and its reply) | subagent.before | subagent.after (work handed to a sub-agent, and back) | memory.before (a lesson saved to memory/) | compaction.before (a long conversation about to be shortened) | webhook.before (a flow's webhook, before any run) | run.before (before any new run, at every door) | run.after (a run ended) | failure.before (an agent failed, before a retry or rescue) | approval.before | approval.after (a person decides a gate) | secret.before (a secret is filled into a request) | network.before (the sandbox reaches a new site) | notify.before (an alert or notify: message is about to leave) | deploy.before | deploy.after (a project is deployed)" },
  { key: "tool", type: "string", validated: true, help: "only on tool events" },
  { key: "timeout", type: "number", validated: true, help: "seconds, 1 to 120 (a webhook.before hook, and every hook foldrun runs outside a sandbox — run.*, failure.before, approval.*, secret.before, network.before, notify.before, deploy.*: 1 to 3, default 1)" },
  { key: "secrets", place: "secrets", type: "list", validated: true, help: "secret names the hook is handed — a tool or agent hook: among the agent's own, in its environment; a webhook.before hook: from the vault, as req.secrets (never one bound to sites); a run.*, failure.before, approval.*, secret.before, network.before, notify.before or deploy.* hook: none" },
  { key: "can", type: ["list", "string"], values: HOOK_CAN, validated: true, help: "what it may do beyond allow and deny — ask: a tool.before hook may hand the call to a person to approve; an agent.before hook may hold the agent's start for one" },
];

/** `kind:` and `type:` were how a document once said what it was; the path
 *  says it now, and `foldrun check` has its own message for them. */
const SAID_WHAT_IT_IS: FieldSpec[] = [
  { key: "kind", type: "string", validated: true, legacy: true, help: "no longer read — the path says what this is" },
  { key: "type", type: "string", validated: true, legacy: true, help: "no longer read — the path says what this is" },
];

/** Which fields each job holds, per kind of file. One table: the blocks'
 *  help, the fold, the editor's completions and check all read it. */
const JOB_FIELDS: Partial<Record<SchemaKind, Partial<Record<Job, readonly string[]>>>> = {
  agent: {
    governance: ["owner", "budget"],
    guardrail: ["limits", "network", "hooks", "disallowedTools", "permissionMode", "secrets", "sandbox", "compute"],
  },
  flow: {
    governance: ["owner", "approvers", "approve_within", "budget", "priority"],
    guardrail: ["throttle", "debounce", "overlap", "disable_after", "live"],
    observability: ["issues", "sla"],
  },
  "agents-md": {
    governance: ["owner", "budget", "priority", "concurrency", "compute", "deploy_block"],
    guardrail: ["limits", "network", "network_enforce", "hooks"],
    observability: ["alerts", "telemetry", "notify", "capture"],
    evaluation: ["judge"],
  },
};

/** The fields of one kind that do this job, in schema order. */
export function fieldsOfJob(kind: SchemaKind, job: Job): string[] {
  return [...(JOB_FIELDS[kind]?.[job] ?? [])];
}

/** Every key any kind lets a block hold, per job — what matter.ts may lift
 *  out of a block without knowing which kind of file it is reading. */
export const FOLDABLE: Readonly<Record<Job, ReadonlySet<string>>> = Object.fromEntries(
  JOBS.map(({ name }) => [name, new Set(Object.values(JOB_FIELDS).flatMap((byJob) => byJob?.[name] ?? []))]),
) as unknown as Record<Job, ReadonlySet<string>>;

/** A kind's fields with their jobs set, and a block field per job it has. */
function withJobs(kind: SchemaKind, fields: FieldSpec[]): FieldSpec[] {
  const byJob = JOB_FIELDS[kind] ?? {};
  const jobOf = new Map<string, Job>();
  for (const [job, keys] of Object.entries(byJob) as [Job, readonly string[]][]) for (const k of keys) jobOf.set(k, job);
  const tagged = fields.map((f) => (jobOf.has(f.key) ? { ...f, job: jobOf.get(f.key)! } : f));
  const blocks: FieldSpec[] = JOBS.filter((j) => (byJob[j.name]?.length ?? 0) > 0).map((j) => ({
    key: j.name,
    place: "block",
    type: "object",
    help: `${j.title} — ${j.what}: ${byJob[j.name]!.join(", ")}, as one block`,
  }));
  return [...tagged, ...blocks];
}

export const FRONTMATTER: Readonly<Record<SchemaKind, readonly FieldSpec[]>> = {
  agent: withJobs("agent", [...header("agent"), ...AGENT, ...SAID_WHAT_IT_IS]),
  "agents-md": withJobs("agents-md", [...header("agents-md"), ...AGENTS_MD]),
  flow: withJobs("flow", [...header("flow"), ...FLOW, ...SAID_WHAT_IT_IS]),
  tool: [...header("tool"), ...TOOL, ...SAID_WHAT_IT_IS.filter((f) => f.key !== "type")],
  skill: [...header("skill"), ...SKILL, ...SAID_WHAT_IT_IS],
  eval: [...header("eval"), ...EVAL, ...SAID_WHAT_IT_IS],
  hook: [...header("hook"), ...HOOK],
};

/** Members of the one-line retry mapping. */
export const RETRY_FIELDS: readonly FieldSpec[] = [
  { key: "times", type: "number", help: "required number of retries, 1 to 5" },
  { key: "model", type: ["string", "list"], help: "one model or a model for each retry, repeating the last" },
  { key: "effort", type: "string", ...EFFORT, help: "effort on retries only" },
];

/** Legacy values survive step spreads for compatibility and diagnostics. A
 *  symbol keeps them out of JSON and stored runs. */
export const REMOVED_SETTINGS = Symbol.for("foldrun.removedFlowSettings");

/**
 * The options a flow step takes: the lines indented under a numbered step
 * (`retry: 2`, `verify: …`). Not frontmatter, but the same rule: one list.
 * parseFlow reads exactly these (store.ts STEP_OPTION_KEYS is this list), the
 * editor offers them (completions.ts), and the docs must name each
 * (foldrun-web consistency test). An indented `word: rest` that is not one of
 * them is a line of the instruction, never an unknown option. parseFlow
 * validates every value itself, so each is `validated`.
 */
export const STEP_OPTIONS: readonly FieldSpec[] = [
  { key: "approve", type: "boolean", validated: true, help: "stop for a person to approve before the agent runs (`N!.` is the same)" },
  { key: "ask", type: "string", validated: true, help: "ask a person this before the agent runs and hand it the answer; the run parks, free" },
  { key: "when", pathValue: "rows", type: "string", validated: true, help: "run only if a line of the previous result begins with this (or `rows of <csv>`)" },
  { key: "case", type: "string", validated: true, help: "a branch: runs when a line of the previous group's result begins with this marker; the first case that matches wins" },
  { key: "else", type: "boolean", validated: true, help: "the branch that runs when no `case:` matched" },
  { key: "retry", type: ["number", "object"], validated: true, help: "extra attempts (0–5) or {times: 2, model: [sonnet, opus], effort: high}. times is required (1–5). Only retries use these settings, the last model repeats" },
  { key: "timeout", type: ["number", "string"], validated: true, help: "how long before the agent is cut off: seconds, or a duration (90s, 15m, 2h)" },
  { key: "verify", pathValue: "file-assertion", type: "string", validated: true, help: "the agent fails unless this passes: a shell command, or contains:/not-contains:/matches:/file:/judge:" },
  { key: "run", pathValue: "command", type: "string", validated: true, help: "run this shell command in the agent's sandbox instead of the model; exit 0 passes" },
  { key: "output", type: "string", values: ["json"], normalize: "trim-lowercase", validated: true, help: "the reply ends with one JSON value, handed to the next agent as data" },
  { key: "schema", pathValue: "project", type: ["object", "string"], validated: true, help: "with output: json — the JSON Schema the value must satisfy (inline, a block, or a file)" },
  { key: "each", pathValue: "rows", type: "string", validated: true, help: "fan out: once per line, per JSON item, or per CSV row (`rows of <path>`)" },
  { key: "max", type: "number", validated: true, help: "cap how many runs `each:` makes" },
  { key: "parallel", type: "number", validated: true, help: "how many `each:` runs go at once (default all)" },
  { key: "loop", type: "number", validated: true, help: "while the `until:` marker line is missing, the previous group and this one run again: at most this many extra cycles (5 at most)" },
  { key: "until", type: "string", validated: true, help: "with loop: the marker that ends it, alone on a line of this agent's result" },
  { key: "max_turns", type: "number", validated: true, help: "the most model turns before the agent is stopped" },
  { key: "limits", type: "object", validated: true, help: "call limits for this agent in this flow, combined with inherited ceilings, key by key (`{web.search: 10, generate.pdf: 3}`)" },
  { key: "on-fail", references: "agent", type: "string", linkedName: true, validated: true, help: "the agent ([[name]]) that takes over when this agent fails" },
  { key: "onfail", references: "agent", type: "string", linkedName: true, validated: true, legacy: true, help: "the older spelling of on-fail" },
  { key: "wait", type: ["string", "number"], examples: ["event", "until publish_at"], validated: true, help: "pause first (seconds, `90s`, `30m`, `4h`, `3d`), `until` a time (a date and time, or the field of the previous agent's JSON that holds one), or `event`: hold until the run's event URL is called" },
  { key: "preview", pathValue: "storage-list", type: "string", validated: true, help: "what the approval box shows: paths under storage/, comma-separated, globs allowed" },
  { key: "delegate", references: "agent", type: "string", linkedName: true, validated: true, help: "who this agent may hand follow-up work to (up to 5): it ends its reply naming its picks, or none, and they run next" },
  { key: "inputs", pathValue: "project-list", type: "string", examples: ["none"], validated: true, help: "the project files the agent works from: project/… paths or globs, comma-separated, or none. Large stored files it does not name are not brought into its sandbox" },
  { key: "context", type: "string", values: ["all", "inputs"], validated: true, help: "inputs: hand the agent its instruction and inputs: only, not the earlier results" },
  { key: "reuse", type: "boolean", validated: true, help: "a read-only checker given exactly what an earlier run had takes that answer: nothing runs" },
];

/** Which schema a workspace-relative path is read with, or null. */
export function schemaKindOf(p: string): SchemaKind | null {
  // A library entry is `library/<kind>/<path>`; read it as `<kind>/<path>`.
  const rel = p.replace(/^library\/(?=[a-z]+\/)/, "");
  if (/^agents\/[^/]+\/agent\.md$/.test(rel) || /^\.(?:claude|agents)\/agents\/[^/]+\.md$/.test(rel)) return "agent";
  if (rel === "AGENTS.md" || rel === "project.md") return "agents-md";
  if (/^flows\/[^/]+\.md$/.test(rel)) return "flow";
  if (/^tools\/[^/]+\/tool\.md$/.test(rel) || /^tools\/[^/]+\.md$/.test(rel)) return "tool";
  // Both layouts discoverSkills loads: <name>/SKILL.md and the flat <name>.md,
  // the flat one only in the roots it reads (skills/, .agents/skills/, an
  // agent's own skills/): a hook or a note in a folder named skills is not one.
  if (/(?:^|\/)skills\/[^/]+\/(?:SKILL|skill)\.md$/.test(rel) || /^(?:agents\/[^/]+\/|\.agents\/)?skills\/[^/]+\.md$/.test(rel) /* rel has library/ taken off */) return "skill";
  if (/^evals\/[^/]+\.md$/.test(rel)) return "eval";
  if (/^hooks\/[^/]+\/hook\.md$/.test(rel)) return "hook";
  return null;
}

/** Closed list shared by the limits validator and Generate callers. */
export const GENERATE_FORMATS = ["txt", "md", "csv", "json", "xml", "yaml", "zip", "tar", "gz", "docx", "pptx", "xlsx", "pdf", "svg", "png"] as const;
