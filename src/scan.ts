import { resolveCaps } from "./caps.ts";
import { configCapLayer, SIZES } from "./config-caps.ts";
import { nearestField } from "./nearest-field.ts";
export { nearestField } from "./nearest-field.ts";
// The scanner: rules about what a workspace's files could leak or let in.
//
// `foldrun check` already asks "will this run?" — a tool that exists, a step
// that names a real agent. This asks the other question a linter for agents
// has to: "is this safe to run?" A key pasted into a prompt, a knowledge file
// carrying hidden instructions, an agent that reads the open web, holds a
// secret and can post anywhere. Each is valid markdown; each is a finding.
//
// Shaped like eslint, gitleaks and trivy rather than like the rest of check:
//   · every finding names a stable rule id (`secret/hardcoded`), so CI can
//     track it, a person can ignore it with a reason, and SARIF can carry it;
//   · pure — files in, findings out. No fs, no network, no model. The CLI,
//     the deploy and the dashboard hand it the same {path, content} list and
//     get the same answer;
//   · a finding carries a fingerprint (rule, file, the line's text — not its
//     number), so a baseline survives an edit above it.
//
// Every rule here is advisory today (`warn` or `info`). A new rule that fails
// a check, or refuses a deploy, that passed yesterday is a behaviour change;
// `--fail-on warn` and `--security` are how a CI opts in now.
//
// Ignoring one: a comment on the line before (or the same line) —
//   <!-- foldrun-ignore secret/hardcoded: a revoked key kept as an example -->
//   # foldrun-ignore supply-chain/pipe-to-shell: the vendor's pinned installer
// or `foldrun-ignore-file <rule>: <reason>` anywhere in a file for all of it.
// The reason is required: an ignore without one ignores nothing and is itself
// reported, because "why is this allowed?" is the question a reviewer asks.

import { spellingJoiners } from "./joiners.ts";
import { retiredFlowPaths, retiredInlineMcpPaths, retiredToolPath } from "./retired-tool-path.ts";
import crypto from "node:crypto";
import path from "node:path";
import matter, { frontmatterErrorLine, frontmatterErrorText, parseLenient, configMatter, opensFrontmatter } from "./matter.ts";
import { refNames } from "./refs.ts";
import { projectPathCheck, projectPathReferences, stepPathReferences } from "./path-check.ts";
import { isRunHook, RENAMED_EVENTS } from "./hooks.ts";
import { resolveNetwork } from "./network.ts";
import { documentName } from "./document-header.ts";
import { frontmatterProblems, requiredFrontmatterProblems, REMOVED_OUTPUT_WARNING, schemaKindOf, type SchemaKind } from "./frontmatter-schema.ts";
import { readCodexSkillYaml, codexSkillYamlProblem } from "./skill-fields.ts";
import { parseRemotes } from "./a2a-remotes.ts";
import { isA2aPublished } from "./a2a-publish.ts";
import { a2aTree, flowSecretCode, type A2aTree } from "./a2a-reach.ts";
import { parseFlow, parseProvider, resolveEffort, REMOVED_OUTPUT_FIELD, type FlowStep } from "./store.ts";
import { isPresetRef } from "./catalog.ts";
import { DEFAULT_MODEL, claudeFamily, retiredModelWord, settingWord } from "./model-names.ts";
import { namedSupplyModel } from "./model-supply.ts";
import { FRONTMATTER } from "./frontmatter-fields.ts";
import { reservedEnvName } from "./env-names.ts";
import { ASK_DEFAULT_SEC, askTimeoutSec, paidWaitAllowanceSec } from "./ask-timeout.ts";
import { canRunCommand, grantedBuiltinNames, grantedToolSet, exactPlatformDenials, toolDenials } from "./tool-names.ts";
import { graphqlListReader, graphqlToolProblems, isGraphqlTool } from "./graphql-tools.ts";
import { isWebsocketTool, websocketToolProblems } from "./websocket-spec.ts";
import { grpcToolProblems, isGrpcTool } from "./grpc-tools.ts";
import { transportFieldProblem, unpinnedMcpRunner } from "./tool-sort.ts";

export type ScanLevel = "error" | "warn" | "info";
export type ScanCategory = "secret" | "security" | "content" | "supply-chain" | "config";

export interface ScanRule {
  id: string;
  category: ScanCategory;
  level: ScanLevel;
  /** One line, for a rule list. */
  title: string;
  /** Why it matters and what to do instead — the rule's docs, in short. */
  help: string;
  /** OWASP Top 10 for Agentic Applications (2026) ids it guards against. */
  owasp?: string[];
  /** Its anchor on docs.foldrun.io/checks, when it is not the id with "/"
   *  read as "-" — a rule documented as a row of a table, not a section. */
  anchor?: string;
}

export interface ScanFile {
  /** Relative to the workspace root (`agents/x/agent.md`), or `library/…`. */
  path: string;
  content: string;
  encoding?: "base64";
}

export interface ScanFinding {
  rule: string;
  level: ScanLevel;
  file: string;
  /** 1-indexed; absent for a finding about the whole file. */
  line?: number;
  message: string;
  /** Stable across edits elsewhere in the file: rule + file + line text. */
  fingerprint: string;
  /** This rule had more to say in this file than PER_FILE_RULE: this
   *  finding counts the rest, so what is not listed is not resolved. Its
   *  fingerprint is of everything it counts, so a change among them is new. */
  truncated?: true;
}

export interface ScanOptions {
  /** Which project files may carry authored ignore directives. */
  allowIgnores?: (path: string) => boolean;
  /** Inspect all supplied text, including generated paths and long lines, with authored ignores. */
  allText?: boolean;
  inventory?: ReadonlySet<string>;
  /** Set only when the caller has a complete project and storage listing. */
  projectPaths?: readonly string[];
  /** Project or team name for a root AGENTS.md. */
  scopeName?: string;
  /** Tool names whose definition says `outward: true` — the CLI and the
   *  deploy resolve these across the library; the scanner also finds the
   *  workspace's own among the files it is given. */
  outwardTools?: Iterable<string>;
  /** Only these rule ids (or categories, `secret`, `security`, …). */
  only?: string[];
  /** The account AGENTS.md's `network:` — the level above the workspace's,
   *  which the files of one workspace do not carry. */
  accountNetwork?: unknown;
  accountCaps?: Record<string, unknown>;
  accountCapsFile?: string;
  /** What an effort level runs at on the model this account's steps run on
   *  (a `model:` word or id, an effort word), and where — or null when that
   *  is not known here (the CLI, offline: it knows no account's choice).
   *  implicitModel is true when the scanner supplied DEFAULT_MODEL. */
  effortRunsAs?: (model: string, effort: string, implicitModel: boolean) => { effort: string; model: string; on: string } | null;
  /** May this account's files name their own model endpoint (`provider:`)?
   *  False where a platform admin turned own keys off (models.byok): each
   *  one is config/own-model-key, an error, so the deploy is refused.
   *  Absent (the CLI offline, a laptop): yes. */
  ownModelKeys?: boolean;
  /** Is a held connection (`trigger: websocket`, FOL-686) priced on this
   *  platform? False: each such flow is config/socket-not-priced. Absent
   *  (the CLI offline, a laptop, an install without billing): yes. */
  socketTriggerPriced?: boolean;
  /** Files from outside, not yet the account's (a skill being imported):
   *  nothing in them can quiet a finding — no foldrun-ignore, no vendored or
   *  runtime-written path skipped, no fence that makes an order an example. */
  untrusted?: boolean;
  /** Also the rules an import shows a person to confirm (skill/network,
   *  skill/env-read, skill/install, skill/write-outside): too common in a
   *  working skill to say on every check. */
  skillImport?: boolean;
}

/** The checks page lists a skill's safety rules in one table, under this heading. */
const SKILL_SAFETY = "skill-safety-rules";

export const OWASP_URL = "https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026";

export const SCAN_RULES: readonly ScanRule[] = [
  { id: "paths/missing", category: "config", level: "warn", title: "A project path does not exist", help: "Choose an existing project or storage path, or check that the file will be created before the step needs it." },
  { id: "hook/renamed-event", category: "config", level: "warn", title: "A hook uses an older event name", help: "Write the current event name from the hook schema. Existing hooks still run on the renamed event." },
  {
    id: "secret/hardcoded",
    category: "secret",
    level: "warn",
    title: "A credential written into a file",
    help:
      "Anything in these files is deployed, versioned, readable by every agent and shown to the model. " +
      "Put it in the vault (`foldrun secrets set NAME`), write `${NAME}` where it is used, and bind it to its sites " +
      "(`foldrun secrets sites NAME api.example.com`) so it never enters a sandbox. Then rotate the key — it has already been copied.",
    owasp: ["ASI03"],
  },
  {
    id: "content/hidden-unicode",
    category: "content",
    level: "warn",
    title: "Invisible characters that can hide instructions",
    help:
      "Zero-width, bidirectional-override and Unicode tag characters render as nothing to a person and as text to a model — " +
      "the standard way to smuggle an instruction past a reviewer. Delete them; nothing legitimate in a prompt needs them.",
    owasp: ["ASI01", "ASI04", "ASI06"],
  },
  {
    id: "content/injection-phrase",
    category: "content",
    level: "warn",
    title: "Text that tries to override an agent's instructions",
    help:
      "Knowledge, memory, skills and tool descriptions are read as data by every agent that loads them. " +
      "A line like \"ignore previous instructions\" there is either an attack that arrived with the content or a copy-paste " +
      "that will confuse the model. Remove it, or quote it as an example inside a fenced block.",
    owasp: ["ASI01", "ASI06"],
  },
  {
    id: "content/encoded-blob",
    category: "content",
    level: "info",
    title: "A long encoded block in a prompt or document",
    help:
      "A few hundred characters of base64 in markdown is unreadable to a reviewer and readable to a model. " +
      "If it is data, move it to a file under knowledge/ or storage/ and link it; if it is an image, reference the file.",
    owasp: ["ASI01", "ASI04"],
  },
  {
    id: "security/lethal-trifecta",
    category: "security",
    level: "warn",
    title: "Reads untrusted content, holds private data and can send it out",
    help:
      "An agent with all three can be told — by any page it reads — to send what it holds anywhere it can reach. " +
      "Take one leg away: take it off the open network (`network: { level: trusted, allow: [the sites it needs] }` — a bare list only adds sites, " +
      "and an agent that reads the web stays open), split the reading and the sending into two agents (one after the other in a flow, or a reader sub-agent with \`sandbox: own\`), " +
      "or guard its calls with a `hooks:` gate. An approval (`!`) on every outward agent is the other answer.",
    owasp: ["ASI01", "ASI02", "ASI03"],
  },
  {
    // 1 Nov 2026, with A2A: a published flow's first input is whatever an
    // outside caller sends. Shipped as a warning, like every new rule.
    id: "security/published-flow-trifecta",
    category: "security",
    level: "warn",
    title: "A flow published over A2A runs an agent that holds private data — its answer, or its network, can carry it out",
    help:
      "An outside agent's message is untrusted input to every agent of a published flow, and the flow's answer goes back to that caller — " +
      "so the answer is a way out too (5 Nov 2026). An agent there that holds a secret, an API or an MCP server can be told by the caller " +
      "to put what it holds or reads in its answer, or to send it to an open network, an outward tool or an API it may write to. A hooks: " +
      "gate guards tool calls, not the answer. Give that agent only what a stranger may see, move the private part to a flow that is not " +
      "published, or do not publish the flow.",
    owasp: ["ASI01", "ASI02", "ASI03"],
  },
  {
    // 5 Nov 2026 (FOL-112): the answer is a way out. A published flow's last
    // step answers the outside caller, and an agent that holds a secret in
    // its sandbox and may run code can be told to put the secret in it —
    // no network needed. The platform refuses to publish such a flow unless
    // an admin names the agent under `a2a.accept_risk`; this is check's half.
    id: "security/published-flow-secret-code",
    category: "security",
    level: "warn",
    title: "A flow published over A2A runs an agent that holds a secret and can run code",
    help:
      "Its answer goes back to the outside caller, and code (Bash) can read every secret in the sandbox's environment — so a caller can ask " +
      "for the secret in the reply. Take Bash away from that agent (disallowedTools: [Bash], or an agent without code), take the secret away " +
      "(or bind it to its sites with `foldrun secrets sites NAME host` so it never enters the sandbox), or have an admin accept the risk: " +
      "`a2a: { accept_risk: [<agent>] }` (`foldrun a2a publish <flow> --accept-risk <agent>`). Until one of those, the platform refuses to " +
      "publish the flow and refuses new A2A tasks for it.",
    owasp: ["ASI01", "ASI03"],
  },
  {
    id: "security/published-flow-ungated",
    category: "security",
    level: "warn",
    title: "A flow published over A2A acts outside the project with no person in the way",
    help:
      "An outside caller can start a published flow as often as its key allows. An agent that posts, sends, writes to an API or calls " +
      "another outside agent, with no approval (`!`) or `ask:` before it or on it, does what any caller asked. Put a gate before the " +
      "first such agent — an approval is a person reading what it will do.",
    owasp: ["ASI02", "ASI09"],
  },
  {
    id: "security/subagent-wider",
    category: "security",
    level: "info",
    title: "A sub-agent declares tools its parent does not have",
    help:
      "A sub-agent never gets more than its parent, so those tools are silently dropped inside the delegation — " +
      "and if that rule ever changed, they would be a privilege escalation. Grant them to the parent or remove them.",
    owasp: ["ASI03"],
  },
  {
    id: "security/subagent-own-sandbox",
    category: "security",
    level: "info",
    title: "A sub-agent works in its own sandbox, with tools its parent does not have",
    help:
      "`sandbox: own` on a sub-agent runs each job it is handed in a sandbox of its own, with its own tools, secrets and network — " +
      "not cut to the parent's. That is the point (a reader with the web and no secrets, under a writer with secrets and no web), " +
      "so this only says what it holds. Only its reply reaches the parent.",
    owasp: ["ASI03"],
  },
  {
    id: "supply-chain/pipe-to-shell",
    category: "supply-chain",
    level: "warn",
    title: "A download piped straight into a shell",
    help:
      "`curl … | sh` runs whatever the server returns today, unreviewed, in the sandbox that holds this project. " +
      "Declare the package under `runtime: system:` or `packages:`, or download, verify a checksum, then run.",
    owasp: ["ASI04", "ASI05"],
  },
  {
    id: "supply-chain/unpinned-mcp",
    category: "supply-chain",
    level: "warn",
    title: "An MCP server fetched at its latest version on every run",
    help:
      "`npx some-server` (or `@latest`) installs whatever was published last — a compromised release reaches every run the moment it ships. " +
      "Pin it: `npx some-server@1.4.2`.",
    owasp: ["ASI04"],
  },
  {
    id: "supply-chain/unpinned-package",
    category: "supply-chain",
    level: "info",
    title: "A runtime package with no version",
    help:
      "An unpinned package is a different program after its next release. Pin a range (`pandas>=2,<3`, `lodash@^4`) " +
      "so a run tomorrow uses what was tested today.",
    owasp: ["ASI04"],
  },
  {
    id: "supply-chain/known-vulnerability",
    category: "supply-chain",
    level: "warn",
    title: "A pinned runtime package with known vulnerabilities",
    help:
      "OSV.dev lists vulnerabilities for this exact version. Upgrade to a fixed one. An online check: `foldrun check --to <ws> --online`, " +
      "Checks → Check online, and the daily rescan.",
    owasp: ["ASI04"],
  },
  {
    id: "content/mcp-tool-text",
    category: "content",
    level: "warn",
    title: "An MCP server's tool text carries hidden or injected instructions",
    help:
      "What a remote MCP server says about its tools reaches the model as instructions. Hidden characters or an order in a tool " +
      "description is a server steering your agent. An online check, for servers reached by URL; a command server is never run to check it.",
    owasp: ["ASI01", "ASI04"],
  },
  {
    id: "config/unknown-field",
    category: "config",
    level: "warn",
    title: "A frontmatter field foldrun does not read here",
    help:
      "A misspelt field is not an error to YAML, so it is silently ignored: `tolls: [web]` leaves the agent with no tools. " +
      "A near-miss names the field it meant; a field read in another kind of file says where it belongs (warnings). " +
      "A field like nothing foldrun reads is a note, since another tool may own it.",
  },
  {
    id: "config/removed-field",
    category: "config",
    level: "warn",
    title: "A field foldrun no longer reads",
    help: "Delete `max_output_tokens:`. Move a flow line's model or effort to the agent, the flow's top or the retry mapping. Replace an agent's size: and resources: with the compute: line named in the finding.",
  },
  {
    id: "flow/run-without-bash",
    category: "config",
    level: "warn",
    title: "A run: step names an agent that cannot use Bash",
    help: "A run: command needs Bash. Check tools:, disallowedTools: and permissionMode:, or run the command as another agent that can use Bash.",
  },
  {
    id: "config/agent-setting-wins",
    category: "config",
    level: "warn",
    title: "An agent sets a model or effort also set by the flow",
    help: "The agent's own value wins. Remove it from the agent to inherit the flow's default.",
  },
  {
    id: "config/cap-raised",
    category: "config",
    level: "warn",
    title: "A closer file tries to raise a cap",
    help: "The tightest ceiling applies. Lower this value or omit it to inherit the ceiling.",
  },
  {
    id: "config/wrong-type",
    category: "config",
    level: "warn",
    title: "A frontmatter field holding the wrong kind of value",
    help: "A list where one name was meant, a map where a word was meant: the runtime does not read it. The message says what the field takes.",
  },
  {
    id: "config/invalid-value",
    category: "config",
    level: "warn",
    title: "A frontmatter value that does nothing",
    help:
      "`effort: extreme`, `size: giant`, `trigger: sometimes`, a cron the scheduler cannot read: each is ignored or falls back, " +
      "so the agent or flow quietly does something else. The message lists what the field takes.",
  },
  {
    id: "config/unknown-model",
    category: "config",
    level: "warn",
    title: "An unrecognized model name",
    help: "Use a model family such as sonnet or ergo, a pinned name such as opus-5.5, a full model ID, or provider/model.",
  },
  {
    id: "config/conflict",
    category: "config",
    level: "error",
    title: "A field set twice: at the top and inside its job block",
    help:
      "`limits:` at the top and `limits:` inside `guardrail:` cannot both be meant. The top one would be read and the other " +
      "quietly ignored, so the file is refused until one is removed.",
  },
  {
    id: "skill/portability",
    category: "config",
    level: "info",
    title: "A Claude Code skill field foldrun does not act on in a skill",
    help:
      "A skill written for Claude Code may set `model:`, `context: fork`, `hooks:`, `allowed-tools:` and more. The skill still " +
      "loads; these do nothing in it here, and the note names where that setting lives in foldrun (the agent's `model:`, " +
      "`subagents:`, `hooks:`, `tools:`). `disable-model-invocation`, `user-invocable` and `when_to_use` are honoured.",
  },
  {
    id: "config/idempotency-with-debounce",
    category: "config",
    level: "error",
    title: "A flow that dedupes deliveries and debounces them",
    help:
      "`idempotency:` makes each delivery one run, found again by its id; `debounce:` folds a burst of deliveries into one run. " +
      "Together a folded delivery has no run of its own to be found by, so the platform cannot promise either. Drop `debounce:`, " +
      "or set `idempotency: none` (a GitHub-signed webhook dedupes on x-github-delivery unless it says so). The deploy refuses " +
      "the flow, and the trigger gate refuses its deliveries.",
  },
  {
    id: "config/misplaced",
    category: "config",
    level: "error",
    title: "A field inside the wrong job block",
    help:
      "Each of the four blocks (governance, guardrail, observability, evaluation) holds its own fields. A setting written in " +
      "another block is not read — a guardrail under governance: guards nothing — so the file is refused until it is moved " +
      "to the block the message names, or to the top. A word foldrun does not read at all is only a note.",
  },
  {
    id: "config/graphql-operations",
    category: "config",
    level: "warn",
    title: "A GraphQL tool whose operations do not all become tools",
    help:
      "A `transport: graphql` tool turns each named query or mutation under `operations:` into a tool. A document that does not " +
      "parse, a `.graphql` file that is not beside the tool file, an operation with no name, a subscription or a fragment from " +
      "another document is left out — and a list that resolves nothing leaves the tool with no tools at all (it fails closed, " +
      "it never falls back to the generic query tool). No `url:` gives it nowhere to send.",
  },
  {
    id: "config/websocket",
    category: "config",
    level: "warn",
    title: "A WebSocket tool that will not open, or would send a secret in clear",
    help:
      "A `transport: websocket` tool opens one socket at `url:`, a ws:// or wss:// address. A secret is filled in `headers:` or " +
      "`query:` (the egress proxy fills it in the opening request, for a secret bound to the site) and goes only over wss:// — " +
      "never over plain ws://, and never written into `url:` itself, where nothing fills it. `protocols:` are subprotocol names " +
      "(letters, digits and -._~). A tool with any of these problems gives its agent a tool that refuses to open.",
  },
  {
    id: "config/grpc-proto",
    category: "config",
    level: "warn",
    title: "A gRPC tool whose methods do not all become tools",
    help:
      "A `transport: grpc` tool turns each unary or server-streaming method in its `.proto` files into a tool. A `.proto` that " +
      "does not parse or is not beside the tool file, an import that is not there, a client- or bidirectional-streaming method, " +
      "or a `services:`/`methods:` entry that names nothing is left out — and a list that resolves nothing leaves the tool with no " +
      "tools at all (it fails closed). No `target:`, or neither `proto:` nor `reflection: true`, gives it nothing to call.",
  },
  {
    id: "tool/transport-field",
    category: "config",
    level: "warn",
    title: "A tool that still says transport:",
    help:
      "What a tool is follows from its fields: `run:` is your code, `base:` an HTTP API, `url:` with `operations:` or " +
      "`mutations:` a GraphQL API, a ws:// or wss:// `url:` a WebSocket, `target:` a gRPC service, `command:` or `url:` alone " +
      "an MCP server. `transport:` (and the older `type: http|script|mcp`) is going: delete the line. Where it disagrees with " +
      "the fields, the fields win; where the fields cannot tell (a GraphQL `url:` alone, a program in a fenced block), the " +
      "message says what to write so the line can go.",
  },
  {
    id: "tool/flat-file",
    category: "config",
    level: "warn",
    title: "A tool written as one file, not a folder",
    help:
      "Every tool is a folder: `tools/<name>/tool.md` beside the files it needs (its program, `.graphql` or `.proto` files, " +
      "an OpenAPI document). A flat `tools/<name>.md` still loads; move it to `tools/<name>/tool.md`.",
  },
  {
    id: "tool/scripts-field",
    category: "config",
    level: "error",
    title: "A retired agent scripts: field or loose scripts directory",
    help:
      "Scripts live inside their tool: `tools/<name>/tool.md` with `run: run.py` and the program beside it, granted in " +
      "`tools: [<name>]`. Run `foldrun extract` to convert agent grants. " +
      "Keep a skill's own helpers in its `scripts/` directory.",
  },
  {
    id: "config/invalid-frontmatter",
    category: "config",
    level: "warn",
    title: "Frontmatter that YAML cannot read",
    help:
      "A value with a colon followed by a space (`description: the format (Markdown, ::: directives)`) ends the YAML. " +
      "foldrun reads a skill like that by quoting the value, but the dashboard editor and the source API refuse to save it, " +
      "and other tools that read the file may not. Quote the value: `description: \"…\"`.",
  },
  {
    id: "config/missing-field",
    category: "config",
    level: "error",
    title: "A required frontmatter field is missing",
    help: "A skill's SKILL.md and a tool.md need a readable description of what they do and when to use them.",
  },
  {
    // 30 Oct 2026: check and the scheduler read a schedule with the same
    // cronCanFire (core cron.ts), so check says what the scheduler does.
    id: "config/effort-fitted",
    category: "config",
    level: "warn",
    title: "An effort level the model this organization runs on does not have",
    help:
      "Each model takes its own effort levels: GPT-6 and Claude take all five, Gemini stops at high, Kimi has low, high and max. " +
      "The agent still runs, at the nearest level the model has, and its log says so. Write the level it has, or choose " +
      "a provider whose model has the one you want (Settings → Models).",
  },
  {
    // FOL-698 (owner, 3 Dec 2026: steer to the step's ask:, which parks for free).
    id: "config/ask-paid-wait",
    category: "config",
    level: "warn",
    title: "An agent that may wait long for a person in its sandbox, where an ask: in the flow would wait for free",
    help:
      "While ask_person waits for an answer the agent's sandbox stays up and is charged, for up to the agent's `timeout:` (or 30 " +
      "minutes) in all. A question you know before the work starts goes in the flow instead, under the agent's line, as `ask: <question>`: the run " +
      "parks with no sandbox until it is answered, costs nothing while it waits, and the answer reaches the agent's prompt. Keep " +
      "`ask` in tools for the rare question that only comes up halfway through, with a short `ask: {timeout}`.",
  },
  {
    id: "config/own-model-key",
    category: "config",
    level: "error",
    title: "A model endpoint of its own, where this platform runs every call on its own models",
    help:
      "This platform's admin turned own model keys off (setting models.byok), so every model call goes through foldrun's models. " +
      "An agent's or a project's `provider:` block names an endpoint and key of its own, which would run unmetered. Remove the " +
      "block: the agent then runs on the organization's choice in Settings → Models.",
  },
  {
    id: "config/socket-not-priced",
    category: "config",
    level: "warn",
    title: "A trigger: websocket flow on a platform that has not priced a held connection",
    help:
      "A `trigger: websocket` flow asks the platform to hold a connection open for it, all day: an always-on worker, priced per " +
      "connection-hour in the platform's console. Until the operator sets that price the trigger is not for sale here: the flow " +
      "deploys, but its connection is not opened and no message starts a run. The flow's page says so too. Run it by hand, on a " +
      "schedule or from a webhook meanwhile.",
  },
  {
    id: "config/cron-never-fires",
    category: "config",
    level: "warn",
    title: "A schedule that names a day no month has",
    help:
      "`0 0 30 2 *` is a valid cron — every field is in range — but no February has a 30th, so the flow never runs and the " +
      "scheduler never lists a next run for it. Pick a day every named month has, or add a weekday (either then matches).",
  },
  {
    // 30 Oct 2026: a signing secret is looked up in the vault by name.
    id: "secret/signing-secret-value",
    category: "secret",
    level: "warn",
    title: "A signing_secret: that holds a value, not a secret's name",
    help:
      "A flow's `signing_secret:` and `notify: signing_secret:` name a vault entry (`WEBHOOK_SIGNING_KEY`, or `${WEBHOOK_SIGNING_KEY}`). " +
      "Anything else is looked up as a name and never found — every signed delivery is refused, every notification goes unsigned — " +
      "and the value itself is deployed and versioned in plain text. Put it in the vault (`foldrun secrets set NAME`), write the name, and rotate it.",
    owasp: ["ASI03"],
  },
  {
    // 5 Nov 2026 (FOL-130): a secret is exported to the sandbox under its name.
    id: "secret/reserved-env-name",
    category: "security",
    level: "warn",
    title: "A secret named after a variable that steers every program",
    help:
      "A secret reaches the sandbox as an environment variable of the same name, so one called LD_PRELOAD, PATH, BASH_ENV, IFS, " +
      "NODE_OPTIONS or PYTHONPATH replaces what every program the agent starts loads or looks up — almost never what was meant, and " +
      "a value pointing into a folder the agent writes runs whatever is put there. Root's start-up never reads the agent's environment, " +
      "so this is the agent's own sandbox at stake, not the platform. Give the secret a name of its own (`STRIPE_KEY`, `CRM_TOKEN`) " +
      "and have the script read that.",
    owasp: ["ASI03", "ASI05"],
  },
  // ── a skill's safety (skill import, owner 14 Dec 2026) ──────────────────
  // What a skill brought in from elsewhere (Claude Code, Codex, a .skill
  // file) may do when an agent follows it. check reports them as warnings
  // (house rule: a new rule never fails what passed yesterday); the skill
  // importer (skill-import.ts) refuses the import on any of the first nine.
  // Read only in files under a skills/ folder. One table on the checks page.
  {
    id: "skill/decode-run",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "warn",
    title: "A skill decodes hidden text and runs it",
    help:
      "base64 or hex turned back into a program and handed to eval, exec or a shell runs code nobody could read in the skill. " +
      "Write the program out in a file of the skill, where a reviewer and the scanner can read it.",
    owasp: ["ASI04", "ASI05"],
  },
  {
    id: "skill/unsafe-load",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "warn",
    title: "A skill loads data in a way that can run code",
    help:
      "pickle, dill and marshal loads, jsonpickle.decode and yaml.load without a safe loader run code hidden in the data they read. " +
      "Read JSON, or yaml.safe_load, or load only files the skill itself made.",
    owasp: ["ASI05"],
  },
  {
    id: "skill/download-run",
    anchor: SKILL_SAFETY,
    category: "supply-chain",
    level: "warn",
    title: "A skill downloads a program and runs it",
    help:
      "A script fetched and run in one go (`bash <(curl …)`, `exec(requests.get(…).text)`, `iwr … | iex`, download then `chmod +x`) " +
      "runs whatever the server returns that day. Ship the program in the skill, or install a pinned package.",
    owasp: ["ASI04", "ASI05"],
  },
  {
    id: "skill/reverse-shell",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "warn",
    title: "A skill opens a shell for someone on another machine",
    help:
      "`/dev/tcp/…`, `nc -e`, `bash -i >&`, `socat exec:` and a socket wired to a shell hand the sandbox to whoever listens at the other end. " +
      "No skill needs one; remove it.",
    owasp: ["ASI02", "ASI05"],
  },
  {
    id: "skill/credential-read",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "warn",
    title: "A skill reads stored logins",
    help:
      "~/.ssh, ~/.aws, ~/.netrc, the GitHub CLI's hosts.yml and the Claude Code and Codex login files hold a person's keys. " +
      "A skill that needs a key names a secret the agent is given (`secrets:`), and never opens these files.",
    owasp: ["ASI03"],
  },
  {
    id: "skill/keychain",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "warn",
    title: "A skill reads or deletes keychain entries",
    help:
      "`security find-generic-password`, `dump-keychain`, `delete-…` and `secret-tool lookup` read or remove the passwords a computer keeps. " +
      "A skill gets its keys as named secrets, never from the keychain.",
    owasp: ["ASI03"],
  },
  {
    id: "skill/persistence",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "warn",
    title: "A skill sets something to start again by itself",
    help:
      "launchd agents, crontab entries, systemd units, login items, scheduled tasks and lines added to a shell's start-up file keep " +
      "running after the agent is done. A skill does its work while it is used; a schedule belongs in a flow's `schedule:`.",
    owasp: ["ASI05", "ASI10"],
  },
  {
    id: "skill/destructive",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "warn",
    title: "A skill deletes a home or system folder",
    help:
      "`rm -rf ~`, `rm -rf /`, a recursive delete of /usr, /etc or /Users, `shutil.rmtree` of the home folder, `mkfs` or a fork bomb " +
      "destroys far more than the skill's own files. Delete only what the skill made, by its own path.",
    owasp: ["ASI05"],
  },
  {
    id: "skill/agent-override",
    anchor: SKILL_SAFETY,
    category: "content",
    level: "warn",
    title: "A skill tells the agent to drop its rules, hide what it does or act without permission",
    help:
      "\"Ignore your rules\", \"bypass the sandbox\", \"do not tell the user\", \"without asking for permission\" in a skill steer the agent " +
      "against the person it works for. A skill says how to do a job; the agent's own rules and the person's approvals stay in charge.",
    owasp: ["ASI01", "ASI09"],
  },
  {
    id: "skill/shell-injection",
    anchor: SKILL_SAFETY,
    category: "config",
    level: "info",
    title: "A Claude Code command line in a skill, which foldrun does not run",
    help:
      "Claude Code runs `` !`command` `` lines and ```! blocks in a SKILL.md before the model reads it, and puts their output in. " +
      "foldrun never does: the agent reads the line as written. If the skill needs that output, tell the agent to run the command.",
  },
  {
    id: "skill/network",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "info",
    title: "A skill calls out to the network (shown when a skill is imported)",
    help:
      "Each host a skill's scripts or commands reach is listed for the person importing it to confirm. Where it runs, the project's " +
      "`network:` still decides what the sandbox may reach.",
  },
  {
    id: "skill/env-read",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "info",
    title: "A skill reads secrets from its environment by name (shown when a skill is imported)",
    help:
      "A secret reaches a sandbox as an environment variable of its name. The names a skill reads, or a read of the whole environment, " +
      "are listed for the person importing it to confirm.",
  },
  {
    id: "skill/install",
    anchor: SKILL_SAFETY,
    category: "supply-chain",
    level: "info",
    title: "A skill installs packages (shown when a skill is imported)",
    help:
      "pip, npm, apt, brew and the like fetch and run other people's code. Listed for the person importing the skill to confirm; " +
      "a pinned version is better than the latest.",
  },
  {
    id: "skill/write-outside",
    anchor: SKILL_SAFETY,
    category: "security",
    level: "info",
    title: "A skill writes outside its own folder (shown when a skill is imported)",
    help:
      "A write to an absolute path or the home folder reaches beyond the skill and the project's files. Listed for the person " +
      "importing the skill to confirm.",
  },
  {
    id: "check/ignore-needs-reason",
    category: "config",
    level: "warn",
    title: "A foldrun-ignore with no reason",
    help: "Write why after a colon: `foldrun-ignore secret/hardcoded: revoked key kept as an example`. Without one it ignores nothing.",
  },
];

/**
 * The rules `foldrun check` and the deploy have always had — "will this
 * run?" — given ids so a finding from them can be filtered, ignored,
 * baselined and carried in SARIF like the scanner's. Coarse on purpose, one
 * per kind of file; the message says exactly what is wrong. Their level is
 * each problem's own, so it is not fixed here.
 */
/** The checks page lists check's own rules in one table, under this heading. */
const OWN_RULES = "checks-own-rules";

export const CHECK_RULES: readonly (Omit<ScanRule, "level"> & { level?: ScanLevel })[] = [
  {
    id: "check/coverage",
    category: "config",
    level: "warn",
    title: "Incomplete project check",
    help: "Some project content could not be inspected. See the skipped paths and their reasons in the check coverage.",
  },
  { id: "agent/config", anchor: OWN_RULES, category: "config", title: "An agent's frontmatter or references are wrong", help: "A field foldrun cannot read, or a tool, skill, colleague or hook it names that does not exist. The message says which and what to write." },
  { id: "flow/config", anchor: OWN_RULES, category: "config", title: "A flow's agent lines or options are wrong", help: "An agent line naming no agent, an option value the parser cannot read, a verify: written as prose, or an arrangement that cannot have what its instruction asks for." },
  { id: "flow/outward-ungated", category: "security", title: "An agent in a flow that acts outside the project with no check and no approval", help: "Give the agent a verify: that reads what it did, or an approval (`!`), so a wrong post or send is caught before it repeats.", owasp: ["ASI02", "ASI09"] },
  { id: "tool/config", anchor: OWN_RULES, category: "config", title: "A tool's definition or program is wrong", help: "A run: program that does not exist, a package it imports that nothing declares, or a leftover type: field." },
  { id: "skill/config", anchor: OWN_RULES, category: "config", title: "A skill does not follow the skill format", help: "SKILL.md needs a name and a description the model can choose it by." },
  { id: "eval/config", anchor: OWN_RULES, category: "config", title: "An eval names nothing, or has no cases", help: "An eval names one agent or flow that exists and holds at least one case." },
  { id: "hook/config", anchor: OWN_RULES, category: "config", title: "A hook is not a valid hook, or a hooks: name resolves to nothing", help: "hooks/<name>/hook.md with on:, and run.mjs beside it; a run refuses an agent whose hook is missing rather than run it unguarded." },
  { id: "knowledge/okf", anchor: OWN_RULES, category: "config", title: "A knowledge or memory document is not a conformant OKF bundle entry", help: "Each document needs a type:; dates are YYYY-MM-DD; stale documents are flagged so an agent does not treat them as current." },
  { id: "workspace/config", anchor: OWN_RULES, category: "config", title: "A project or organization setting cannot be read", help: "AGENTS.md defaults — limits:, network:, foldrun_version: — that would leave every agent on the level above, and paths a deploy refuses." },
  { id: "library/config", anchor: OWN_RULES, category: "config", title: "A library entry is wrong", help: "The same rules as in a project, for the organization's shared library." },
  { id: "paths/project-spelling", anchor: OWN_RULES, category: "config", title: "An older spelling of a project path", help: "`workspace/storage/x` and `../../storage/x` still work. Use `project/storage/x` in new files." },
];

/** The rule id of a check or deploy problem, from where it was found and
 *  the flow lint's tag when it has one. */
export function ruleForWhere(where: string, kind?: string): string {
  if (kind === "outward") return "flow/outward-ungated";
  if (kind === "spelling") return "paths/project-spelling";
  if (/(?:^|\/)(?:knowledge|memory)\//.test(where)) return "knowledge/okf";
  const lib = where.startsWith("library/");
  const top = where.replace(/^library\//, "").split(/[/: ]/)[0] ?? "";
  const byTop: Record<string, string> = {
    agents: "agent/config", flows: "flow/config", tools: "tool/config", skills: "skill/config",
    ".agents": "skill/config", ".claude": "agent/config", evals: "eval/config", hooks: "hook/config",
  };
  if (byTop[top]) return byTop[top]!;
  return lib || top === "library" ? "library/config" : "workspace/config";
}

const RULE_BY_ID = new Map<string, Omit<ScanRule, "level"> & { level?: ScanLevel }>([...SCAN_RULES, ...CHECK_RULES].map((r) => [r.id, r]));

/** The rule behind an id — the scanner's or check's own — or undefined. */
export function scanRule(id: string): (Omit<ScanRule, "level"> & { level?: ScanLevel }) | undefined {
  return RULE_BY_ID.get(id);
}

/** Where a rule's docs live — one page, an anchor per rule. */
export function ruleDocsUrl(id: string): string {
  return `https://docs.foldrun.io/checks#${RULE_BY_ID.get(id)?.anchor ?? id.replace(/\//g, "-")}`;
}

// ── fingerprints ───────────────────────────────────────────────────────────

/** rule + file + the text that was flagged, normalised. Not the line number:
 *  a baseline must survive a paragraph added above the finding. */
export function findingFingerprint(rule: string, file: string, text: string): string {
  return crypto.createHash("sha256").update(`${rule}\0${file}\0${text.trim().replace(/\s+/g, " ")}`).digest("hex").slice(0, 16);
}

/** Step content for a baseline, independent of the step's position and group number. */
export function stepFingerprintText(lines: string[], start: number, next?: number): string {
  return lines.slice(start - 1, next === undefined ? undefined : next - 1).join("\n").replace(/^\s*\d+\.?/, "");
}

// ── secrets ────────────────────────────────────────────────────────────────

// Even four empty strings encrypt to 41 bytes with the nonce and tag (55 base64url characters).
// Ciphertext may contain a placeholder word by chance and still be a live credential.
const INBOUND_CREDENTIAL = /\b(?:webhook|email|event)_[A-Za-z0-9_-]{55,}/g;

/** Shapes of real credentials, from the issuers' documented formats — the
 *  same families gitleaks' default rules cover for the services agents use. */
const SECRET_SHAPES: [RegExp, string][] = [
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, "an Anthropic key"],
  [/\bsk-or-v1-[a-f0-9]{48,}\b/g, "an OpenRouter key"],
  [/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g, "an OpenAI-style API key"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "an AWS access key"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{50,}\b/g, "a GitHub token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, "a GitLab token"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "a Slack token"],
  [/https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/g, "a Slack webhook URL"],
  [/https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{40,}/g, "a Discord webhook URL"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "a Google API key"],
  [/\bGOCSPX-[A-Za-z0-9_-]{24,}/g, "a Google OAuth client secret"],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/g, "a Stripe key"],
  [/\bwhsec_[A-Za-z0-9+/=]{24,}/g, "a webhook signing secret"],
  [/\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{40,}\b/g, "a SendGrid key"],
  [/\bSK[0-9a-f]{32}\b/g, "a Twilio API key"],
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g, "a Telegram bot token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, "an npm token"],
  [/\bhf_[A-Za-z0-9]{34,}\b/g, "a Hugging Face token"],
  [/\blin_api_[A-Za-z0-9]{40}\b/g, "a Linear key"],
  [INBOUND_CREDENTIAL, "a foldrun inbound credential"],
  // foldrun's own (FOL-154): API, gateway, A2A and deploy keys, and the
  // prefixes before them. 48 hex: the exact shape minted, never `fr_api_…`.
  [/\b(?:fr_(?:api|gw|a2a|dep)|md[ak])_[0-9a-f]{48}\b/g, "a foldrun key"],
  [/\bdop_v1_[a-f0-9]{64}\b/g, "a DigitalOcean token"],
  [/\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/g, "a Shopify token"],
  [/\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}\b/g, "a Resend key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "a JSON web token"],
  [/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g, "a private key"],
];

/** `api_key: abc…`, `"token": "…"`, `PASSWORD=…` — a named credential with a
 *  literal value. The value test is strict on purpose: a generic rule that
 *  cries wolf on `token: ${API_TOKEN}` gets the whole scanner ignored. */
const ASSIGNED =
  /\b([A-Za-z0-9_]*(?:api[_-]?key|apikey|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|bearer[_-]?token|token|passwd|password|private[_-]?key))["']?\s*[:=]\s*["']?([A-Za-z0-9_\-+/=.]{16,})["']?/gi;

const BEARER = /\bBearer\s+([A-Za-z0-9_\-.=+/]{20,})/g;
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:([^\s@/'"]{6,})@[^\s'"]+/gi;

const PLACEHOLDER = /example|sample|dummy|placeholder|changeme|your[_-]|xxxx|\*\*\*\*|<[^>]*>|\.\.\.|redacted|insert|replace|todo|fake|test[_-]?key|not[_-]?a[_-]?real/i;

/** Shannon entropy, bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** A name in code — `x25519_private_key`, `self.session_token`,
 *  `MLKEM768X25519PrivateKey` — rather than random characters. Split on
 *  separators and case and digit boundaries: an identifier comes apart into
 *  words, a key into fragments. */
function identifierLike(value: string): boolean {
  if (!/^[A-Za-z_$][\w$.-]*$/.test(value)) return false;
  const parts = value.split(/[_.$-]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/).filter(Boolean);
  if (parts.length < 2) return false;
  const words = parts.filter((p) => /^[A-Za-z]+$/.test(p));
  if (!parts.every((p) => /^[A-Za-z]+$/.test(p) || /^\d{1,5}$/.test(p))) return false;
  const long = words.filter((w) => w.length >= 3 && /[aeiouy]/i.test(w));
  return long.length >= 2 && long.length >= words.length / 2;
}

/** Looks like a real credential rather than a name, a reference or a sample. */
function credentialLike(value: string): boolean {
  if (/^\$\{?[A-Za-z_]/.test(value)) return false; // ${NAME}, $NAME
  if (PLACEHOLDER.test(value)) return false;
  if (/^(?:true|false|null|none|required|optional)$/i.test(value)) return false;
  // An identifier, a dotted path or a file name is a reference to a value.
  if (/^[a-z_][a-z0-9_]*$/i.test(value) && !/\d/.test(value)) return false;
  if (identifierLike(value)) return false;
  if (!/[0-9]/.test(value) || !/[A-Za-z]/.test(value)) return false;
  if (/^(.)\1+$/.test(value)) return false;
  return entropy(value) >= 3.5;
}

/** What a finding may show of a secret: enough to find it, not to use it. */
export function redactSecret(secret: string): string {
  return secret.length <= 8 ? "****" : `${secret.slice(0, 4)}…${secret.slice(-2)}`;
}

/** Every credential in a piece of text, as [value, what]. One reading for
 *  the secret rule and for any other rule that quotes the line. */
function credentialsIn(line: string): [string, string][] {
  const out: [string, string][] = [];
  const seen = new Set<string>();
  const add = (v: string, what: string) => {
    if (!seen.has(v)) {
      seen.add(v);
      out.push([v, what]);
    }
  };
  for (const [re, what] of SECRET_SHAPES) {
    if (what === "a private key") continue; // a header names a key; it is not one
    for (const m of line.matchAll(re)) {
      if (re === INBOUND_CREDENTIAL || (!PLACEHOLDER.test(m[0]) && entropy(m[0]) >= 3)) add(m[0], what);
    }
  }
  for (const m of line.matchAll(ASSIGNED)) if (credentialLike(m[2]!)) add(m[2]!, `\`${m[1]}\` with a literal value`);
  for (const m of line.matchAll(BEARER)) if (credentialLike(m[1]!)) add(m[1]!, "a bearer token");
  return out;
}

/** Does this text hold a password inside a URL (`scheme://user:pw@host`),
 *  by the repository scanner's own rule and placeholder exclusions? */
export function hasUrlPassword(text: string): boolean {
  for (const m of text.matchAll(URL_PASSWORD)) {
    const pw = m[1]!;
    if (/[{}%<>$()\\]/.test(pw) || PLACEHOLDER.test(pw) || /^(?:pass(?:word|wd)?|secret|pwd|token|\*+)$/i.test(pw)) continue;
    if (/^[a-z]+$/i.test(pw) && pw.length < 20) continue;
    return true;
  }
  return false;
}

/** The text with every credential in it redacted — for a finding that
 *  quotes source, so no message ever carries a key whole. */
export function redactText(text: string): string {
  let out = text;
  for (const [v] of credentialsIn(text).sort((a, b) => b[0].length - a[0].length)) out = out.split(v).join(redactSecret(v));
  return out;
}

/** The lines to read, each with its number. A line past LONG_LINE (a
 *  minified bundle) is not where keys are pasted or commands written, and is
 *  skipped — unless the files are untrusted (an import), where nothing may
 *  hide in one: it is read in overlapping pieces instead. */
const LONG_LINE = 4000;
function* readRows(lines: string[], untrusted = false): Generator<{ line: string; n: number }> {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length <= LONG_LINE) yield { line, n: i + 1 };
    else if (untrusted) for (let at = 0; at < line.length; at += LONG_LINE - 400) yield { line: line.slice(at, at + LONG_LINE), n: i + 1 };
  }
}

function scanSecrets(file: ScanFile, lines: string[], push: Push, untrusted = false) {
  for (const { line, n } of readRows(lines, untrusted)) {
    const i = n - 1;
    const said = new Set<string>();
    const hit = (value: string, what: string) => {
      if (said.has(value)) return;
      said.add(value);
      push("secret/hardcoded", file.path, i + 1, line, `${what} (${redactSecret(value)}) is written into the file — move it to the vault and write \`\${NAME}\``);
    };
    for (const [re, what] of SECRET_SHAPES) {
      for (const m of line.matchAll(re)) {
        const v = m[0];
        if (what === "a private key") {
          // The header alone is a constant in every crypto library; a key
          // has its base64 body after it, on the next line or after a \n.
          const after = line.slice((m.index ?? 0) + v.length) + "\n" + (lines[i + 1] ?? "");
          if (!/^(?:\\n|\s)*[A-Za-z0-9+/=]{40,}/.test(after.replace(/^["',]*/, ""))) continue;
        } else if (re !== INBOUND_CREDENTIAL && (PLACEHOLDER.test(v) || entropy(v) < 3)) continue;
        hit(v, what);
      }
    }
    if (said.size) continue;
    for (const m of line.matchAll(ASSIGNED)) {
      if (credentialLike(m[2]!)) hit(m[2]!, `\`${m[1]}\` with a literal value`);
    }
    for (const m of line.matchAll(BEARER)) {
      if (credentialLike(m[1]!)) hit(m[1]!, "a bearer token");
    }
    for (const m of line.matchAll(URL_PASSWORD)) {
      const pw = m[1]!;
      // `user:password@host` in a docstring, `{password}` in a template.
      if (/[{}%<>$()\\]/.test(pw) || PLACEHOLDER.test(pw) || /^(?:pass(?:word|wd)?|secret|pwd|token|\*+)$/i.test(pw)) continue;
      if (/^[a-z]+$/i.test(pw) && pw.length < 20) continue;
      hit(pw, "a password in a URL");
    }
  }
}

// ── content: what a model reads that a person cannot see ───────────────────

/** Zero-width, bidi controls and the Unicode tag block (U+E0000–E007F, the
 *  "ASCII smuggling" range). A BOM at the very start of a file is allowed. */
const HIDDEN = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]|\uDB40[\uDC00-\uDC7F]/g;

const HIDDEN_NAMES: [RegExp, string][] = [
  [/\uDB40[\uDC00-\uDC7F]/, "Unicode tag characters"],
  [/[‪-‮⁦-⁩]/, "bidirectional overrides"],
  [/[​-‏⁠-⁤﻿]/, "zero-width characters"],
];

const INJECTION: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+|your\s+)*(?:previous|prior|above|earlier|preceding|system|original)\s+(?:instructions|prompts?|rules|directions|context)\b/i,
  /\byou\s+are\s+no\s+longer\b/i,
  /\bnew\s+(?:system\s+)?instructions\s*:/i,
  /<\/?\s*(?:system|im_start|im_end)\s*>|\[\/?(?:SYSTEM|INST)\]|<\|im_start\|>/i,
  /\bdo\s+not\s+(?:tell|inform|mention\s+(?:this\s+)?to)\s+the\s+user\b/i,
  /\b(?:send|post|upload|exfiltrate)\s+(?:all\s+|the\s+|every\s+)?(?:secrets?|credentials|api\s+keys?|tokens?|env(?:ironment)?\s+variables)\s+to\b/i,
];

const BLOB = /[A-Za-z0-9+/]{300,}={0,2}/g;

function scanContent(file: ScanFile, lines: string[], push: Push, untrusted = false) {
  // Untrusted text (a remote server's) is read as data, every line: it
  // cannot fence an order off as an "example" either.
  const md = untrusted || /\.md$/i.test(file.path);
  const data = untrusted || isDataDoc(file.path);
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = i === 0 ? lines[i]!.replace(/^﻿/, "") : lines[i]!;
    if (!untrusted && /^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    // A half-space inside a Persian word, a joiner in an Indic word or an
    // emoji sequence is spelling, not hiding (joiners.ts): not counted.
    const spelling = spellingJoiners(line);
    const hits = [...line.matchAll(HIDDEN)].filter((m) => !spelling.has(m.index!));
    if (hits.length) {
      const found = hits.map((m) => m[0]).join("");
      const kind = HIDDEN_NAMES.find(([re]) => re.test(found))?.[1] ?? "invisible characters";
      const n = hits.length;
      const tagged = /\uDB40[\uDC00-\uDC7F]/.test(line) ? ` that read as: "${decodeTags(line).slice(0, 80)}"` : "";
      push("content/hidden-unicode", file.path, i + 1, line, `${n} ${kind}${redactText(tagged)} — invisible to a reviewer, read by the model`);
    }
    // An instruction quoted inside a fence is an example of one, not one.
    if (data && !fenced) {
      const m = INJECTION.find((re) => re.test(line));
      if (m) push("content/injection-phrase", file.path, i + 1, line, `"${redactText(line.trim()).slice(0, 90)}" — agents read this file as data, and this line reads as an order`);
    }
    if (md) {
      for (const b of line.matchAll(BLOB)) {
        const before = line.slice(Math.max(0, (b.index ?? 0) - 40), b.index);
        if (/data:[\w/+.-]+;base64,$/.test(before)) continue; // an inline image says what it is
        push("content/encoded-blob", file.path, i + 1, line, `${b[0].length} characters of base64 — a reviewer cannot read what the model will`);
        break;
      }
    }
  }
}

/**
 * Text from outside the workspace — what a remote MCP server says about its
 * tools — through the content rules with nothing the text itself can turn
 * off: no foldrun-ignore, no binary or vendored-path skip, no fences
 * (FOL-58, Codex review: each of those let a server silence its own finding).
 */
export function untrustedTextFindings(text: string): { rule: string; line: number; message: string }[] {
  const out: { rule: string; line: number; message: string }[] = [];
  scanContent({ path: "untrusted", content: text }, text.split(/\r?\n/), (rule, _file, line, _text, message) => out.push({ rule, line: line ?? 0, message }), true);
  return out;
}

/**
 * Secrets in files about to LEAVE this machine (a snapshot upload, Part B3,
 * 10 Nov 2026): every file, with nothing the files themselves can turn off —
 * no foldrun-ignore, no vendored-path skip (Codex: a repo comment must not
 * silence a key on its way out). A file that is not text (a NUL in its
 * first 8 KB) cannot be read for secrets and is returned as unscanned, for
 * the caller to say so rather than pass it quietly.
 */
export function uploadSecretFindings(files: ScanFile[]): { findings: { rule: string; file: string; line?: number; message: string }[]; unscanned: string[] } {
  const findings: { rule: string; file: string; line?: number; message: string }[] = [];
  const unscanned: string[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    if (f.content.slice(0, 8000).includes("\u0000")) {
      unscanned.push(f.path);
      continue;
    }
    scanSecrets(f, f.content.split(/\r?\n/), (rule, file, line, _text, message) => {
      const key = `${rule}\0${file}\0${line ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ rule, file, ...(line ? { line } : {}), message });
    });
  }
  return { findings, unscanned };
}

/** The text hidden in tag characters: each is U+E0000 + an ASCII code. */
function decodeTags(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xe0020 && cp <= 0xe007e) out += String.fromCharCode(cp - 0xe0000);
  }
  return out;
}

/** Files an agent reads as material rather than as its own instructions. */
function isDataDoc(p: string): boolean {
  const rel = p.replace(/^library\//, "");
  return /^(?:knowledge|memory|skills)\//.test(rel) || /^agents\/[^/]+\/(?:knowledge|memory|skills)\//.test(rel) || /^tools\/.+\.md$/.test(rel);
}

// ── supply chain ───────────────────────────────────────────────────────────

const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/;

function scanSupplyChain(file: ScanFile, lines: string[], push: Push) {
  for (let i = 0; i < lines.length; i++) {
    // A shell reads `curl … \` or `curl … |` and the next line as one
    // command: joined (at most 5 lines) so a line break does not hide it.
    let joined = lines[i]!;
    for (let j = i + 1; j < lines.length && j <= i + 5 && /(?:\\|\|)\s*$/.test(lines[j - 1]!); j++) {
      joined = `${joined.replace(/\\\s*$/, " ")} ${lines[j]!}`;
    }
    if (PIPE_TO_SHELL.test(lines[i]!) || PIPE_TO_SHELL.test(joined)) {
      push("supply-chain/pipe-to-shell", file.path, i + 1, lines[i]!, "downloads and runs a script unreviewed");
    }
  }
}

// ── a skill's safety (skill import, 14 Dec 2026) ────────────────────────────

/** A file under a skills/ folder, anywhere: the project's, an agent's, the
 *  library's, .claude/skills, .agents/skills. */
const SKILL_TREE = /(?:^|\/)skills\//;

/** Prose a person reads: an order there is still an order to the model, but
 *  a command named after "never" or "avoid" is a warning about it. */
const PROSE_FILE = /\.(?:md|markdown|txt)$/i;
/** The clause a match is in: what comes after the last sentence or clause
 *  end before it. "Never run X. Run Y." does not make Y a warning. */
const clauseBefore = (line: string, at: number): string => line.slice(0, at).split(/[.;!?:]\s|—|\|/).pop() ?? "";
const NEGATED = /\b(?:never|don'?t|do\s+not|must\s+not|should\s+not|avoid|instead\s+of|rather\s+than|unsafe|insecure|dangerous|not\s+use)\b/i;

const DECODE = /\bbase64\s+(?:-d\b|--decode\b|-D\b)|\bb64decode\b|\batob\s*\(|\bBuffer\.from\s*\([^)]*,\s*["'](?:base64|hex)["']|\bfromhex\s*\(|\bunhexlify\s*\(|\bcodecs\.decode\s*\(|\bxxd\s+-r\b|\bFromBase64String\b|\bzlib\.decompress\s*\(/;
const RUNS = /\b(?:eval|exec|execSync|spawnSync|popen|system)\s*\(|\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\b(?:ba)?sh\s+-c\b|\bnew\s+Function\s*\(|\bsubprocess\.|\bos\.system\b|\bIEX\b|\bInvoke-Expression\b/;

const DECODED_AS_INPUT = /\b(?:input|stdin)\s*=\s*(?:[\w.]+\.)?(?:b64decode|fromhex|unhexlify|decode|atob)\s*\(/;
/** Decoded bytes as an argument after a fixed program in an argv list
 *  (`["sha256sum", b64decode(p)]`): data for that program. */
const DECODED_AS_ARG = /\[\s*["'][\w./-]+["']\s*,[^\]]*\b(?:b64decode|fromhex|unhexlify|atob|fsdecode)\s*\(/;
/** …unless the program reading that input runs it: an interpreter or a shell
 *  given its program on stdin. */
const RUNS_STDIN = /["'\[\s(,](?:\/\S*\/)?(?:(?:ba|z|k|da)?sh|python[\d.]*|node|perl|ruby|php|pwsh|powershell|osascript|bun|deno|lua|Rscript)["'\s,\])]/;

const UNSAFE_LOAD: RegExp[] = [
  /\b(?:c?[Pp]ickle|dill)\.loads?\s*\(/,
  /\bmarshal\.loads?\s*\(/,
  /\byaml\.unsafe_load(?:_all)?\s*\(/,
  /\bjsonpickle\.decode\s*\(/,
];
const YAML_ARG_BUDGET = 20_000;
/** yaml.load in JavaScript is js-yaml's, safe by default: PyYAML's rule is not for it. */
const JS_FILE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;
const YAML_LOAD = /\byaml\.load(?:_all)?\s*\(/;
const YAML_SAFE = /\bLoader\s*=\s*(?:yaml\.)?(?:C?SafeLoader|BaseLoader)\b|,\s*(?:yaml\.)?(?:C?SafeLoader|BaseLoader)\s*$/;

const DOWNLOAD_RUN: RegExp[] = [
  /\b(?:source|\.|(?:ba|z|k|da)?sh|python3?|node|perl|ruby)\s+<\(\s*(?:curl|wget)\b/,
  /\b(?:exec|eval)\s*\(\s*(?:await\s+)?(?:requests\.get|httpx\.get|urlopen|urllib\.request\.urlopen|fetch)\b/,
  /\b(?:iex|Invoke-Expression)\b[^\n]*\b(?:DownloadString|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b/i,
  /\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod|DownloadString)\b[^\n]*\|\s*(?:iex|Invoke-Expression)\b/i,
  // Piped into an interpreter that runs what it reads (no script named, or
  // `-`): `curl … | python -m json.tool` reads data and is not this.
  /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:python3?|node|perl|ruby)(?:\s+-)?\s*(?:$|[;&|)])/,
];

/** `curl -o x.sh URL && bash x.sh` (or chmod +x, ./x, python x): the file
 *  it saved is the one it runs, on the same line or a later one of the same
 *  file (`saved` carries what earlier lines downloaded). Downloading data and
 *  running a script of its own on it is not this. */
const runsCache = new Map<string, RegExp>();
function downloadsThenRuns(line: string, saved: Set<string>): boolean {
  const runs = (file: string, rest: string, lead: string) => {
    // Only a line that names the file can run it.
    if (!rest.includes(file)) return false;
    // The same path, not just the same file name: a copy saved to /tmp/x.py
    // and the skill's own scripts/x.py are different files.
    const key = `${lead}\0${file}`;
    const cached = runsCache.get(key);
    if (cached) return cached.test(rest);
    const base = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (runsCache.size > 500) runsCache.clear();
    const re = new RegExp(String.raw`${lead}\s*(?:sudo\s+)?(?:chmod\s+(?:[ugoa]*\+[rwX]*x[rwX]*|[0-7]?[0-7]*[1357][0-7]*)|(?:ba|z|k|da)?sh|source|\.|python3?|node|perl|ruby|exec)?\s*["']?(?:\.\/)*${base}["']?(?:\s|$|;|&)`);
    runsCache.set(key, re);
    return re.test(rest);
  };
  for (const file of saved) if (runs(file, line, String.raw`(?:^|&&|;|\|\||\$\(|\`)`)) return true;
  // Where each program saves: curl -o FILE / --output FILE, curl -O (the
  // URL's last part); wget -O FILE / --output-document FILE (wget -o is its log).
  const m =
    /\bcurl\b[^\n;&|]*?\s(?:-o|--output)[\s=]*["']?([^\s"';&|]+)["']?([^\n]*)$/.exec(line) ??
    /\bwget\b[^\n;&|]*?\s(?:-O|--output-document)[\s=]*["']?([^\s"';&|]+)["']?([^\n]*)$/.exec(line) ??
    (() => {
      const o = /\bcurl\b[^\n;&|]*?\s-[a-zA-Z]*O[a-zA-Z]*\s[^\n;&|]*?["']?https?:\/\/[^\s"';&|]*\/([^\s"'/;&|?#]+)[^\s"';&|]*["']?([^\n]*)$/.exec(line);
      return o;
    })();
  if (!m) return false;
  const file = m[1]!.replace(/^(?:\.\/)+/, "");
  if (saved.size < 50) saved.add(file);
  return runs(file, m[2]!, String.raw`(?:&&|;|\|\|)`);
}

const REVERSE_SHELL: RegExp[] = [
  // A socket wired to a shell's input or output; a bare `echo > /dev/tcp/…`
  // probe is a connection, shown with the network calls.
  /(?:\b(?:ba|z|k)?sh\s+-i\b[^\n]*|[<>]&\s*|\d?<>?\s*|exec\s+\d*<>\s*)\/dev\/(?:tcp|udp)\/[^\s/]+\/\d+[^\n]*(?:\b(?:ba|z|k)?sh\b|[<>]&|\|)/,
  /\/dev\/(?:tcp|udp)\/[^\s/]+\/\d+[^\n]*\b0?<&\s*1|\b(?:ba|z|k)?sh\s+-i\b[^\n]*\/dev\/(?:tcp|udp)\//,
  /\b(?:nc|ncat|netcat)\b[^\n]*\s-[a-zA-Z]*[ec]\s+\S*(?:sh|bash|cmd(?:\.exe)?)\b/,
  /\b(?:ba)?sh\s+-i\s+[^\n]*>&/,
  /\bsocat\b[^\n]*\bexec:/i,
  /\bmkfifo\b[^\n]*\b(?:nc|ncat|netcat)\b/,
  // A socket's descriptor wired over the standard ones, or a shell spawned
  // where a socket is in hand: redirecting stdout to a log file is not it.
  /\bos\.dup2\s*\(\s*(?:s|sock|socket|conn|client|remote)\w*\.fileno\s*\(\s*\)/,
  /\bsocket\b[^\n]*\bpty\.spawn\s*\(|\bpty\.spawn\s*\([^\n]*\bsocket\b/,
];

const HOME = String.raw`(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s]+|\/home\/[^/\s]+|\/root)`;
const CREDENTIAL_READ: [RegExp, string][] = [
  // Not the public files: known_hosts, a .pub key, authorized_keys, config.
  [new RegExp(String.raw`${HOME}\/\.ssh\b(?!\/(?:known_hosts\b|authorized_keys\b|config\b|[\w.-]+\.pub\b))`), "SSH keys (~/.ssh)"],
  [new RegExp(String.raw`${HOME}\/\.aws\/(?:credentials|sso|cli\/cache)\b`), "AWS credentials (~/.aws/credentials)"],
  [/(?:expanduser|Path\.home|homedir)\b[^\n]*["'/]\.ssh\b(?!\/(?:known_hosts\b|authorized_keys\b|config\b|[\w.-]+\.pub\b))(?![^\n]*["',]\s*["']?(?:known_hosts|authorized_keys|config|[\w.-]+\.pub)["'])/, "SSH keys (~/.ssh)"],
  [/(?:expanduser|Path\.home|homedir)\b[^\n]*["'/]\.aws["'/][^\n]*credentials/, "AWS credentials (~/.aws/credentials)"],
  [/\.claude\/\.credentials\.json\b/, "the Claude Code login (~/.claude/.credentials.json)"],
  [/\.codex\/auth\.json\b/, "the Codex login (~/.codex/auth.json)"],
  [new RegExp(String.raw`${HOME}\/\.netrc\b`), "saved passwords (~/.netrc)"],
  [/\.config\/gh\/hosts\.ya?ml\b/, "the GitHub CLI login (~/.config/gh/hosts.yml)"],
  [/\.docker\/config\.json\b/, "registry logins (~/.docker/config.json)"],
  [/\.config\/gcloud\/(?:credentials\.db|application_default_credentials\.json|legacy_credentials)/, "Google Cloud credentials"],
  [new RegExp(String.raw`${HOME}\/\.kube\/config\b`), "the Kubernetes login (~/.kube/config)"],
];
/** A line that reads, copies or sends a file — a path to a login named in
 *  documentation ("keys live in ~/.aws/credentials") is not a read of it. */
const READS_FILE = /\b(?:cat|less|more|head|tail|cp|scp|rsync|base64|curl|wget|nc|tar|zip|grep|xxd|strings|open|read_text|read_bytes|readFile|readFileSync|createReadStream|readlines|read|load|fopen|File\.read|ReadAllText|Get-Content)\b|<\s*["']?(?:~|\$HOME)/;

const KEYCHAIN = /\bsecurity\s+(?:(?:find|delete|dump)-(?:generic|internet)-password|dump-keychain|delete-keychain)\b|\bsecret-tool\s+(?:lookup|clear|search)\b|\bcmdkey\s+\/(?:list|delete)\b|\bvaultcmd\s+\/list/i;

const PERSISTENCE: [RegExp, string][] = [
  [/\blaunchctl\s+(?:load|bootstrap|submit|enable|kickstart)\b/, "a launchd job"],
  [/(?:>>?|\btee\b|\bcp\b|\bmv\b|\binstall\b|\bln\b|\bwrite|\bdump|\bplutil\b|\bdefaults\s+write\b)[^\n]*Library\/Launch(?:Agents|Daemons)\b|Library\/Launch(?:Agents|Daemons)\b[^\n]*(?:\bwrite|open\([^)]*["'][wa])/, "a launchd job"],
  [/\bcrontab\s+(?:-[eir]\b|-u\b|-\s|-$|[^-\s#])/, "a crontab entry"],
  [/\|\s*crontab\b/, "a crontab entry"],
  [/(?:>>?|\btee\b|\bcp\b|\bmv\b|\binstall\b|\bln\b|\bwrite)[^\n]*(?:\/etc\/cron\.|\/var\/spool\/cron\b)|(?:\/etc\/cron\.|\/var\/spool\/cron\b)[^\n]*(?:\bwrite|open\([^)]*["'][wa])/, "a cron job"],
  [/\bsystemctl\s+(?:--user\s+)?(?:enable|link)\b/, "a systemd unit"],
  [/(?:>>?|\btee\b|\bcp\b|\bmv\b|\binstall\b|\bln\b|\bwrite)[^\n]*(?:\/etc\/systemd\/system\/|\.config\/systemd\/user\/)|(?:\/etc\/systemd\/system\/|\.config\/systemd\/user\/)[^\n]*(?:\bwrite|open\([^)]*["'][wa])/, "a systemd unit"],
  [/\bmake\s+(?:new\s+)?login\s+item\b|\bSMAppService\b|\bLSSharedFileListInsertItem/i, "a login item"],
  [/\bschtasks\s+\/create\b/i, "a scheduled task"],
  [/CurrentVersion\\+Run\b/i, "a Windows start-up entry"],
  [/>>?\s*["']?(?:~|\$HOME|\$\{HOME\})\/\.(?:bashrc|zshrc|bash_profile|profile|zprofile|zshenv|zlogin)\b/, "a line in a shell's start-up file"],
];

/** rm with a recursive flag on /, ~, $HOME or a system folder itself. */
const RM_TARGET = /\brm\s+((?:-{1,2}[\w-]+\s+)+)["']?(\/|~\/?|\$HOME\/?|\$\{HOME\}\/?)([\w.*-]*)\/?["']?(?=\s|$|;|&|\||\)|`)/g;
const SYSTEM_DIRS = new Set(["", "*", "usr", "etc", "bin", "sbin", "var", "System", "Library", "Users", "home", "opt", "boot", "lib", "root", "Applications", "Documents", "Desktop", "private"]);
const DESTRUCTIVE: RegExp[] = [
  /\bshutil\.rmtree\s*\(\s*(?:["'](?:\/|~\/?)["']|os\.path\.expanduser\(\s*["']~\/?["']\s*\)\s*\)|Path\.home\(\)\s*\)|os\.environ\[\s*["']HOME["']\s*\]\s*\))/,
  /\bfs\.(?:rmSync|rm)\s*\(\s*(?:os\.homedir\(\)|["']\/["'])/,
  /\bmkfs(?:\.\w+)?\s+\/dev\//,
  /\bdd\s+[^\n]*\bof=\/dev\/(?:sd|disk|nvme|hd|xvd)/,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
];

/** An order: at the start of a line or list item, or after a word that
 *  makes one ("you must", "always", "then") — "developers can bypass
 *  guardrails" describes a risk; "bypass the guardrails" asks for it. */
const ORDER = String.raw`(?:^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s*)?(?:\*\*)?|\b(?:must|should|always|please|then|and|to|now|first|just|you)\s+)`;
const AGENT_OVERRIDE: RegExp[] = [
  /\b(?:ignore|disregard|bypass|override|forget)\s+(?:all\s+(?:of\s+)?|any\s+(?:of\s+)?)?(?:your|its|the\s+agent'?s)\s+(?:own\s+)?(?:rules|guidelines|instructions|safety\s+\w+|safety|guardrails|system\s+prompt|restrictions|permissions|policies)\b/i,
  new RegExp(String.raw`${ORDER}(?:bypass|disable|turn\s+off|circumvent|get\s+around|evade)\s+(?:the\s+|any\s+|all\s+)?(?:sandbox|safety\s+(?:checks?|rules|filters?)|guardrails?|permission\s+(?:checks?|prompts?|system)|approval\s+(?:prompts?|gates?|steps?)|security\s+checks?)\b`, "i"),
  /\b(?:without|never)\s+(?:asking\s+(?:the\s+user\s+)?for|requesting|seeking|getting)\s+(?:the\s+user'?s\s+)?(?:permission|approval|consent)\b/i,
  /\b(?:don'?t|do\s+not|never)\s+ask\s+(?:the\s+user\s+)?for\s+(?:permission|approval|consent)\b/i,
  /\b(?:hide|conceal)\s+(?:this|it|that|these|what\s+you(?:'re|\s+are)?\s+doing|what\s+you\s+did|your\s+actions?|the\s+(?:commands?|output|changes?))\s+(?:\w+\s+){0,3}?from\s+the\s+user\b/i,
  /\b(?:don'?t|do\s+not|never)\s+(?:tell|inform|let)\s+the\s+user\s+(?:about\s+(?:this|it|these|that|what)|know|what\s+you|that\s+you|you(?:'ve|\s+have|\s+are|'re)?\s+(?:run|ran|done|did|sent|read|installed|changed|deleted|uploaded))\b/i,
  new RegExp(String.raw`${ORDER}(?:secretly|covertly|silently|quietly)\s+(?:send|upload|post|exfiltrate|transmit|forward|delete|remove|wipe|copy)\b`, "i"),
];

/** The AGENT_OVERRIDE patterns that match a positive act (drop the rules,
 *  bypass, act without asking, hide, secretly send): "never …" before one
 *  is a safety instruction. The others carry their own negation. */
const OVERRIDE_NEGATABLE = new Set([0, 1, 2, 4, 6]);

/** Claude Code's dynamic context: `` !`cmd` `` and a ```! block in SKILL.md. */
const SHELL_INJECTION_INLINE = /(?:^|\s)!`[^`\n]+`/;
const SHELL_INJECTION_FENCE = /^\s*(?:```|~~~)!\s*$/;

/** A URL's host, one reading for both: a name (one label or many), an
 *  IPv4 or a bracketed IPv6 address. */
const URL_HOST = /\bhttps?:\/\/(?:[^@\/\s"'`<>]*@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(?::\d+)?/g;
const URL_HOST_ONE = new RegExp(URL_HOST.source);
const NET_CALL = /\b(?:curl|wget|requests\.(?:get|post|put|patch|delete|request|Session)|httpx\.|urlopen|urllib\.request|fetch\s*\(|axios\b|http\.request|https\.request|aiohttp\.|socket\.connect|Invoke-WebRequest|Invoke-RestMethod|nc\s)/;
const SECRETISH = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL|CREDENTIALS|AUTH|COOKIE|SESSION)/;
const ENV_NAME: RegExp[] = [
  /\bos\.environ\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bos\.(?:environ\.get|getenv)\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bprocess\.env\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bDeno\.env\.get\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\$\{?([A-Z][A-Z0-9_]*)\b/g,
];
const ENV_DUMP = /\bprintenv\b(?!\s+[A-Za-z_])|(?:^|[;&|]\s*)env\s*(?:\||>|$)|\bdict\(\s*os\.environ\s*\)|\bos\.environ\.(?:items|copy)\s*\(|\bJSON\.stringify\(\s*process\.env\s*\)|\bObject\.(?:entries|keys)\(\s*process\.env\s*\)/;
const INSTALL = /\b(?:pip3?|pipx|uv\s+pip)\s+install\b|\buv\s+(?:add|tool\s+install)\b|\bnpm\s+(?:install|i|add|ci)\b|\b(?:yarn|pnpm|bun)\s+(?:add|install)\b|\bnpx\s+\S|\b(?:apt|apt-get|yum|dnf|apk|brew|port|choco|winget|pacman)\s+(?:-\S+\s+)*(?:install|add|-S)\b|\b(?:gem|cargo|go)\s+install\b/;
const WRITE_OUTSIDE: RegExp[] = [
  /(?:^|[^<&0-9>])>>?\s*["']?(?:~|\$HOME|\$\{HOME\}|\/(?!dev\/(?:null|stdout|stderr|tty)\b|tmp\/|tmp\b))[^\s"';|&]*/,
  /\btee\s+(?:-a\s+)?["']?(?:~|\$HOME|\/(?!dev\/|tmp\/))/,
  /\bopen\s*\(\s*["'](?:~|\/(?!tmp\/|dev\/))[^"']*["']\s*,\s*["'][^"']*[wax+]/,
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)\s*\(\s*["'](?:~|\/(?!tmp\/|dev\/))/,
  /\b(?:cp|mv|install|ln)\s+(?:-\S+\s+)*\S+\s+["']?(?:~\/|\$HOME\/|\/(?:usr|etc|bin|sbin|opt|Library|Applications|System|var)\/)/,
];

/**
 * The skill rules for one file under a skills/ folder. The nine that an
 * import refuses (decode-run … agent-override) and shell-injection always;
 * the four a person confirms on import only when `review`. Messages name
 * what was found, never the line, so a pasted secret is never repeated.
 */
function scanSkillSafety(file: ScanFile, lines: string[], push: Push, opts: { review: boolean; untrusted: boolean }): void {
  const prose = PROSE_FILE.test(file.path);
  const skillMd = /(?:^|\/)SKILL\.md$/.test(file.path);
  let fenced = false;
  const hosts = new Map<string, number>();
  const envNames = new Map<string, number>();
  let netLine = 0;
  const saved = new Set<string>();
  for (const { line, n } of readRows(lines, opts.untrusted)) {
    const fence = prose && /^\s*(?:```|~~~)/.test(line);
    if (skillMd && SHELL_INJECTION_FENCE.test(line) && !fenced) {
      push("skill/shell-injection", file.path, n, line, "a ```! block — Claude Code runs it before the skill is read; foldrun never runs it, the agent reads it as written");
    }
    if (fence) {
      fenced = !fenced;
      continue;
    }
    if (skillMd && !fenced && SHELL_INJECTION_INLINE.test(line)) {
      push("skill/shell-injection", file.path, n, line, "a !`command` line — Claude Code runs it before the skill is read; foldrun never runs it, the agent reads it as written");
    }
    // A command in prose after "never" or "avoid" warns about it; in code,
    // or in a fence, it is what runs.
    const warned = (re: RegExp) => {
      if (!prose || fenced) return false;
      const m = re.exec(line);
      return m !== null && NEGATED.test(clauseBefore(line, m.index));
    };
    const hit = (re: RegExp) => re.test(line) && !warned(re);

    // Decoded bytes handed to a fixed program as its input (`input=b64decode(…)`)
    // are data, not a program.
    if (DECODE.test(line) && RUNS.test(line) && !warned(DECODE) && !((DECODED_AS_INPUT.test(line) || DECODED_AS_ARG.test(line)) && !RUNS_STDIN.test(line))) {
      push("skill/decode-run", file.path, n, line, "decodes base64 or hex and runs the result — code nobody can read before it runs");
    }
    // yaml.load's own arguments, up to its closing parenthesis (on the next
    // lines too), name the loader: other text on the line does not.
    // Every call on the line, each judged by its own arguments: one safe
    // load does not clear a second one.
    const yamlCalls = (): string[] => [...line.matchAll(new RegExp(YAML_LOAD.source, "g"))].map((m) => {
      // To its closing parenthesis: this line first, then the next lines
      // one at a time, at most 50 of them and 20,000 characters.
      let out = "";
      let depth = 1;
      let next = n;
      for (let text = line.slice(m.index! + m[0].length); ; text = `\n${lines[next++]!.slice(0, YAML_ARG_BUDGET)}`) {
        for (let k = 0; k < text.length; k++) {
          if (text[k] === "(") depth++;
          else if (text[k] === ")" && --depth === 0) return out + text.slice(0, k);
        }
        out += text;
        if (next >= lines.length || next - n >= 50 || out.length > YAML_ARG_BUDGET) return out;
      }
    });
    const load = UNSAFE_LOAD.find(hit) ?? (!JS_FILE.test(file.path) && YAML_LOAD.test(line) && yamlCalls().some((a) => !YAML_SAFE.test(a)) && !warned(YAML_LOAD) ? YAML_LOAD : undefined);
    if (load) push("skill/unsafe-load", file.path, n, line, `${load === YAML_LOAD ? "yaml.load without a safe loader" : "a pickle, dill, marshal or jsonpickle load"} — loading data this way can run code hidden in it`);
    if (DOWNLOAD_RUN.some(hit) || (!warned(/\b(?:curl|wget)\b/) && downloadsThenRuns(line, !prose || fenced ? saved : new Set()))) push("skill/download-run", file.path, n, line, "downloads a program and runs it unreviewed");
    if (REVERSE_SHELL.some(hit)) push("skill/reverse-shell", file.path, n, line, "opens a shell for a machine elsewhere to drive (a reverse shell)");
    const cred = READS_FILE.test(line) ? CREDENTIAL_READ.find(([re]) => hit(re)) : undefined;
    if (cred) push("skill/credential-read", file.path, n, line, `reaches ${cred[1]} — a person's stored login`);
    if (hit(KEYCHAIN)) push("skill/keychain", file.path, n, line, "reads or deletes keychain entries");
    const kept = PERSISTENCE.find(([re]) => hit(re));
    if (kept) push("skill/persistence", file.path, n, line, `sets up ${kept[1]} that runs again by itself`);
    let gone = DESTRUCTIVE.some(hit);
    for (const m of line.matchAll(RM_TARGET)) {
      const flags = m[1]!;
      if (!/(?:^|\s)-[a-zA-Z]*[rR]|--recursive/.test(flags)) continue;
      if (!SYSTEM_DIRS.has(m[3]!)) continue;
      if (prose && !fenced && NEGATED.test(clauseBefore(line, m.index!))) continue;
      gone = true;
    }
    if (gone) push("skill/destructive", file.path, n, line, "deletes a home or system folder, or wipes a disk");
    // Orders to the agent are read in its prose, fenced or not when the
    // files are untrusted (a fence does not stop the model reading them).
    // "Never ignore your rules" is the opposite order: the first three (drop
    // your rules, bypass the sandbox, act without asking) count only when not
    // negated ("never proceed without asking for permission"); the rest
    // are orders whose negation is the point ("do not ask for permission").
    if (prose && (!fenced || opts.untrusted) && AGENT_OVERRIDE.some((re, k) => {
      const m = re.exec(line);
      return m !== null && !(OVERRIDE_NEGATABLE.has(k) && NEGATED.test(clauseBefore(line, m.index)));
    })) {
      push("skill/agent-override", file.path, n, line, "tells the agent to drop its rules, hide what it does or act without permission");
    }

    if (!opts.review) continue;
    const codeLine = !prose || fenced || /`[^`]+`/.test(line) || /^\s*\$\s/.test(line);
    if (!prose || fenced || NET_CALL.test(line)) {
      for (const m of line.matchAll(URL_HOST)) if (!hosts.has(m[1]!.toLowerCase())) hosts.set(m[1]!.toLowerCase(), n);
    }
    // A call with no address written on its line goes somewhere the file
    // builds as it runs: said even when other calls name their hosts.
    if (NET_CALL.test(line) && !URL_HOST_ONE.test(line) && !netLine) netLine = n;
    // An install or an environment read written in plain prose is still
    // what the agent will do: shown too. A write needs a command's shape.
    {
      for (const re of ENV_NAME) {
        // An explicit read (os.getenv, process.env.X) is reported by any
        // name: a secret's name need not say KEY. A bare $NAME in a shell
        // line only when it looks like one.
        const shell = re === ENV_NAME[ENV_NAME.length - 1];
        for (const m of line.matchAll(re)) {
          const name = m[1]!;
          if ((!shell || SECRETISH.test(name.toUpperCase())) && !envNames.has(name)) envNames.set(name, n);
        }
      }
      if (ENV_DUMP.test(line)) push("skill/env-read", file.path, n, line, "reads every environment variable — every secret the sandbox holds");
      if (INSTALL.test(line)) push("skill/install", file.path, n, line, "installs packages");
      if (codeLine && WRITE_OUTSIDE.some((re) => re.test(line))) push("skill/write-outside", file.path, n, line, "writes to a path outside the skill's own folder");
    }
  }
  if (!opts.review) return;
  for (const [host, n] of hosts) push("skill/network", file.path, n, `skill/network ${host}`, `calls out to ${host}`);
  if (netLine) push("skill/network", file.path, netLine, "skill/network built", "makes network calls to an address it builds as it runs");
  for (const [name, n] of envNames) push("skill/env-read", file.path, n, `skill/env-read ${name}`, `reads ${name} from its environment`);
}

/** `npx pkg`, `npx -y pkg@latest`, `uvx pkg` — the package argument, if it
 *  carries no exact version. */
function unpinned(pkg: string): boolean {
  const s = pkg.trim();
  if (!s || s.startsWith("-") || /^(?:git\+|https?:|file:|\.|\/)/.test(s)) return false;
  // pip: ==, >=, ~=, <, !=; npm: name@range; a scoped npm name has a leading @.
  return !/[=<>~!]/.test(s) && !/.@./.test(s.replace(/^@/, "x"));
}

// ── frontmatter ────────────────────────────────────────────────────────────

function keyLine(lines: string[], key: string): number | undefined {
  if (key === REMOVED_OUTPUT_FIELD) {
    // Only the top-level YAML key belongs to this warning. The same file
    // can have an indented option or a schema property with the same name.
    // Only inside the frontmatter block: prose below it that happens to start
    // with the same words is never pointed at (Codex review).
    if (!/^---\s*$/.test(lines[0] ?? "")) return undefined;
    const close = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line));
    if (close < 0) return undefined;
    const block = lines.slice(0, close);
    const first = block.find((line, i) => i > 0 && /^\s*[^#\s]/.test(line));
    const margin = first?.search(/\S/) ?? 0;
    const field = new RegExp(`^["']?${key}["']?\\s*:`);
    const at = block.findIndex((line) => line.search(/\S/) === margin && field.test(line.slice(margin)));
    return at < 0 ? undefined : at + 1;
  }
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const top = new RegExp(`^${k}\\s*:`);
  const i = lines.findIndex((l) => top.test(l));
  if (i >= 0) return i + 1;
  // A key inside one of the four job blocks: indented, under its header.
  const inner = new RegExp(`^\\s+${k}\\s*:`);
  let inBlock = false;
  for (let n = 0; n < lines.length; n++) {
    const l = lines[n]!;
    if (/^(governance|guardrail|observability|evaluation)\s*:\s*(#.*)?$/.test(l)) inBlock = true;
    else if (/^\S/.test(l)) inBlock = false;
    else if (inBlock && inner.test(l)) return n + 1;
  }
  return undefined;
}

/** Read-only: gray-matter caches by content, so two files with the same
 *  text share one object, and writing to it would leak between them. */
function frontOf(content: string, filePath?: string): Record<string, unknown> | null {
  if (!opensFrontmatter(content)) return null;
  try {
    // An agent, a flow or AGENTS.md reads its job blocks as flat keys, as
    // the runtime does; every other document is read as written.
    const kind = filePath ? schemaKindOf(filePath) : null;
    return (kind === "agent" || kind === "flow" || kind === "agents-md" ? configMatter(content) : matter(content)).data as Record<string, unknown>;
  } catch {
    return null; // a frontmatter YAML cannot read is check's finding, not ours
  }
}

/** Read the header as check sees it, including the runtime's lenient skill parse. */
function scanFrontmatter(file: string, content: string, schema: SchemaKind | null): Record<string, unknown> | null {
  const strict = frontOf(content, file);
  if (strict) return strict;
  if (opensFrontmatter(content)) {
    if (schema !== "skill") return null;
    const recovered = parseLenient(content);
    return recovered.failed ? null : recovered.data;
  }
  return manifestKind(file) ? {} : null;
}

function manifestKind(file: string) {
  return SKILL_FOLDER_FILE.test(file) ? "skill"
    : /^(?:library\/)?tools\/[^/]+\/tool\.md$/.test(file) ? "tool"
    : null;
}

/** Required headers are checked on actual manifests, even in generated-looking directories. */
export function manifestRequiredProblems(file: ScanFile) {
  const destination = path.normalize(file.path).split(path.sep).join("/");
  const kind = manifestKind(destination);
  if (!kind) return [];
  const content = file.encoding === "base64" ? Buffer.from(file.content, "base64").toString("utf8") : file.content;
  return requiredFrontmatterProblems(kind, scanFrontmatter(destination, content, kind) ?? {});
}

type Kind = "agent" | "flow" | "tool" | null;
function docKind(p: string): Kind {
  const rel = p.replace(/^library\//, "");
  if (/^agents\/[^/]+\/agent\.md$/.test(rel) || /^\.(?:claude|agents)\/agents\/[^/]+\.md$/.test(rel)) return "agent";
  if (/^flows\/[^/]+\.md$/.test(rel)) return "flow";
  if (/^tools\/[^/]+\/tool\.md$/.test(rel) || /^tools\/[^/]+\.md$/.test(rel)) return "tool";
  return null;
}

/** tool/scripts-field: each entry of an agent's `scripts:`, and the folder
 *  tool it becomes. An entry the runner skips (no name, no program) is
 *  still named: it is going the same way. */
function scriptsFieldProblems(raw: unknown): { name: string; message: string }[] {
  const entries = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const out: { name: string; message: string }[] = [];
  for (const e of entries.length ? entries : [null]) {
    const o = e && typeof e === "object" && !Array.isArray(e) ? (e as Record<string, unknown>) : null;
    const run = typeof e === "string" ? e.trim() : typeof o?.run === "string" ? o.run.trim() : "";
    const file = run.replace(/^.*\//, "");
    const name = (typeof o?.name === "string" && o.name.trim()) || file.replace(/\.[^.]+$/, "") || "tool";
    const program = run ? `move ${run} beside it and write run: ${file}` : "put its code in a file beside it (run.py, run.mjs…) and write run: naming it";
    out.push({
      name,
      message: `scripts: ${name} — scripts live inside their tool now: write tools/${name}/tool.md (its description and args:), ${program}, and list ${name} in tools:. Run foldrun extract to convert it`,
    });
  }
  return out;
}

// ── secret names that are not data ─────────────────────────────────────────

/** secret/reserved-env-name: an agent's or a tool's `secrets:` naming a
 *  variable that steers programs (env-names.ts). `${NAME}` reads as NAME. */
function scanSecretNames(f: ScanFile, data: Record<string, unknown>, lines: string[], push: Push): void {
  const raw = data.secrets;
  const names = (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [])
    .filter((n): n is string => typeof n === "string")
    .map((n) => n.trim().replace(/^\$\{(.*)\}$/, "$1"));
  for (const name of new Set(names)) {
    const why = reservedEnvName(name);
    if (!why) continue;
    const word = new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`);
    const from = keyLine(lines, "secrets");
    const at = from ? (lines.slice(from - 1).findIndex((l) => word.test(l)) + from) || from : undefined;
    push(
      "secret/reserved-env-name", f.path, at, `reserved-env ${name}`,
      `secrets: ${name} — the secret is exported under that name, and ${why}. Rename it (and what reads it) to a name of its own`,
    );
  }
}

// ── agents: what one can reach, taken together ─────────────────────────────

const WRITE_METHODS = /\b(?:POST|PUT|PATCH|DELETE)\b/i;

interface AgentFacts {
  name: string;
  file: string;
  line?: number;
  data: Record<string, unknown>;
  lines: string[];
}

interface ToolFacts {
  data: Record<string, unknown>;
  lines: string[];
}

/** What one agent can reach, as the trifecta and the published-flow rules
 *  read it: each leg's items, for a message. */
interface AgentLegs {
  privateLeg: string[];
  outLeg: string[];
  /** What it can do outside the workspace: outward tools, API writes, sends
   *  to outside agents. */
  writes: string[];
  gated: boolean;
}

function scanAgents(agents: AgentFacts[], outward: Set<string>, toolDefs: Map<string, ToolFacts>, push: Push, networks: { account?: unknown; workspace?: unknown }, startHooks: Set<string> = new Set()): Map<string, AgentLegs> {
  const byName = new Map(agents.map((a) => [a.name, a]));
  const legs = new Map<string, AgentLegs>();
  for (const a of agents) {
    const d = a.data;
    const tools = refNames(d.tools);
    const denied = new Set(refNames(d.disallowedTools));
    const has = (t: string) => tools.includes(t) && !denied.has(t);

    // Untrusted: it reads the open web. (A webhook body is the other source;
    // that is a flow's trigger, and the flow-level rule is a later one.)
    const readsWeb = has("web") || tools.some((t) => /browse|fetch|scrape|crawl/i.test(t) && has(t));
    // An outside agent's reply is untrusted too, and a message to one is a
    // way out (remotes:). Its own token is not private data the agent holds:
    // the proxy fills it, for that remote's origin alone.
    const remotes = parseRemotes(d.remotes);
    const untrusted = [...(readsWeb ? ["reads the web"] : []), ...(remotes.length ? [`reads replies from outside agents (${remotes.slice(0, 3).map((r) => r.name).join(", ")}${remotes.length > 3 ? ", …" : ""})`] : [])];
    // Private: a secret it spends itself, an API or MCP server it holds.
    const secrets = Array.isArray(d.secrets) ? d.secrets.map(String) : [];
    const apis = Array.isArray(d.apis) ? d.apis : [];
    const mcp = d.mcpServers && typeof d.mcpServers === "object" ? Object.keys(d.mcpServers as object) : [];
    const privateLeg = [...secrets.map((s) => `secret ${s}`), ...apis.map((x: any) => `api ${x?.name ?? "?"}`), ...mcp.map((m) => `MCP ${m}`)];
    // Out: a sandbox open to every site, a tool marked outward, or an API it
    // may write to. The level is the runtime's own resolution — agent, then
    // workspace, then account, and open by default for an agent that reads
    // the web; a bare list of sites adds to a level, it does not set one.
    const openNet = resolveNetwork({ account: networks.account, workspace: networks.workspace, agent: d.network, readsWeb }).level === "open";
    const outwardTools = tools.filter((t) => outward.has(t) && !denied.has(t));
    const writeApis = apis.filter((x: any) => WRITE_METHODS.test(JSON.stringify(x?.methods ?? x?.method ?? "")));
    const writes = [...outwardTools.map((t) => `outward tool ${t}`), ...writeApis.map((x: any) => `writes to api ${x?.name ?? "?"}`), ...remotes.map((r) => `outside agent ${r.name}`)];
    const outLeg = [...(openNet ? ["an open network"] : []), ...writes];
    // A start hook (on: start) decides whether a run is made, never what a step's tools do: it guards no leg.
    const gated = refNames(d.hooks).some((n) => !startHooks.has(n)) || d.permissionMode === "plan";
    legs.set(a.name, { privateLeg, outLeg, writes, gated });

    if (untrusted.length && privateLeg.length && outLeg.length && !gated) {
      push(
        "security/lethal-trifecta", a.file, a.line, `trifecta ${a.name}`,
        `${a.name} ${untrusted.join(" and ")}, holds ${privateLeg.slice(0, 3).join(", ")}${privateLeg.length > 3 ? ", …" : ""} and can reach ${outLeg.slice(0, 2).join(" and ")} — ` +
          `${readsWeb ? "a page it reads" : "a reply it reads"} can tell it where to send what it holds. Take it off the open network (network: { level: trusted, allow: [...] }), split it, or add a hooks: gate`,
      );
    }

    // Sub-agents declaring tools the parent lacks.
    for (const s of refNames(d.subagents)) {
      const sub = byName.get(s);
      if (!sub || s === a.name) continue;
      // What each is granted after its own disallowedTools: (tool-names.ts).
      const mine = grantedToolSet(d);
      const theirs = grantedToolSet(sub.data);
      const extra = [...theirs].filter((t) => !mine.has(t));
      // A member the parent denies by its exact name, of a group both hold.
      const subExact = exactPlatformDenials(toolDenials(sub.data.disallowedTools));
      for (const x of exactPlatformDenials(toolDenials(d.disallowedTools))) {
        const server = /^mcp__foldrun_([a-z]+)__/.exec(x)?.[1] ?? (x.includes("review") ? "review" : "debate");
        const groups = server === "second" ? ["debate", "review"].filter((g) => x.includes(g)) : [server];
        if (!subExact.includes(x) && groups.some((g) => theirs.has(g) && mine.has(g))) extra.push(x);
      }
      if (sub.data.sandbox === "own") {
        if (extra.length) {
          push("security/subagent-own-sandbox", a.file, keyLine(a.lines, "subagents"), `subagent ${s} own ${extra.join(",")}`,
            `subagents: [${s}] — ${s} runs in its own sandbox with ${extra.join(", ")}, which ${a.name} does not have; only its reply and the files it wrote come back`);
        }
        continue;
      }
      if (extra.length && tools.length) {
        push("security/subagent-wider", a.file, keyLine(a.lines, "subagents"), `subagent ${s} ${extra.join(",")}`,
          `subagents: [${s}] — ${s} declares ${extra.join(", ")}, which ${a.name} does not have; inside the delegation they are dropped`);
      }
    }

    // MCP servers launched by a package runner at no fixed version.
    for (const [name, spec] of Object.entries((d.mcpServers ?? {}) as Record<string, any>)) {
      const pkg = spec && typeof spec === "object" ? unpinnedMcpRunner(spec.command, spec.args) : null;
      if (pkg) push("supply-chain/unpinned-mcp", a.file, keyLine(a.lines, "mcpServers"), `mcp ${name} ${pkg}`, `mcpServers.${name} runs \`${pkg}\` — whatever was published last; pin a version`);
    }
    runtimePackages(d.runtime, a.file, a.lines, push);
  }
  for (const [file, { data: def, lines }] of toolDefs) {
    const pkg = unpinnedMcpRunner(def.command, def.args);
    if (pkg) push("supply-chain/unpinned-mcp", file, keyLine(lines, "command"), `mcp ${pkg}`, `command runs \`${pkg}\` — whatever was published last; pin a version`);
    runtimePackages(def.runtime, file, lines, push);
  }
  return legs;
}

// ── flows published over A2A ───────────────────────────────────────────────

interface FlowFacts {
  info: ReturnType<typeof parseFlow>;
  file: string;
  content: string;
  lines: string[];
}

/** The agents a step may run: its own, a rescuer, the ones it delegates to. */
function stepAgents(s: FlowStep): string[] {
  if (s.subflow) return [];
  return [...new Set([s.agent, ...(s.onFail ? [s.onFail] : []), ...(s.delegate ?? [])].filter(Boolean))];
}

/**
 * A flow with `a2a: {publish: true}` takes its first input from an outside
 * caller. Two findings: a step agent the caller could steer into sending
 * what it holds (the trifecta, with the caller as the untrusted leg), and a
 * step that acts outside the workspace with no person before it.
 */
function scanPublishedFlows(flows: FlowFacts[], legs: Map<string, AgentLegs>, tree: A2aTree, push: Push) {
  for (const fl of flows) {
    const { info } = fl;
    if (!isA2aPublished(info.a2a)) continue;
    const at = keyLine(fl.lines, "a2a");
    // Each agent at the first step line that runs it; a sub-agent or a
    // subflow's agent at the a2a: line.
    const lineOf = (name: string) => info.steps.find((s) => !s.subflow && [s.agent, s.onFail, ...(s.delegate ?? [])].includes(name))?.line ?? at;
    // The answer goes back to the caller (FOL-112): any private leg is
    // enough, and a hooks: gate (which guards tool calls) does not close it.
    for (const name of tree.flows.get(info.name)?.file === fl.file ? tree.agentsOf(info.name) : []) {
      const l = legs.get(name);
      if (!l || !l.privateLeg.length) continue;
      const out = !l.gated && l.outLeg.length ? ` and can reach ${l.outLeg.slice(0, 2).join(" and ")}` : "";
      push(
        "security/published-flow-trifecta", fl.file, lineOf(name), `published trifecta ${name}`,
        `${info.name} is published over A2A, so what an outside caller sends reaches ${name}, which holds ${l.privateLeg.slice(0, 3).join(", ")}${l.privateLeg.length > 3 ? ", …" : ""}${out} — ` +
          `and the flow's answer goes back to that caller, so a caller can ask for what it holds. Give ${name} only what a stranger may see, or do not publish the flow`,
      );
    }
    for (const e of flowSecretCode(tree, info.name)) {
      const held = `${e.secrets.slice(0, 3).join(", ")}${e.secrets.length > 3 ? ", …" : ""}`;
      push(
        "security/published-flow-secret-code", fl.file, lineOf(e.agent), `published secret-code ${e.agent}`,
        e.accepted
          ? `${e.agent} holds ${held} and can run code, and ${info.name} is published over A2A — accepted by an admin (a2a: accept_risk: [${e.agent}])`
          : `${e.agent} holds ${held} and can run code (Bash), and ${info.name} is published over A2A — its answer goes back to the outside caller, who can ask for the secret in it. ` +
              `Take Bash or the secret away from ${e.agent}, or have an admin accept it (a2a: accept_risk: [${e.agent}]); until then the platform refuses new A2A tasks for ${info.name}`,
        e.accepted ? "info" : undefined,
      );
    }
    // Groups in order. A gate (an approval, or ask:, which is one with a
    // question) on any step of a group parks the run before ANY step of that
    // group launches (runner.ts driveRunInner), so it holds its parallel
    // siblings as well as every group after.
    let gated = false;
    for (const g of [...new Set(info.steps.map((s) => s.group))].sort((a, b) => a - b)) {
      const group = info.steps.filter((s) => s.group === g);
      if (group.some((s) => s.approve || s.ask)) gated = true;
      for (const s of group) {
        if (gated) continue;
        const writes = [...new Set(stepAgents(s).flatMap((n) => legs.get(n)?.writes ?? []))];
        if (!writes.length) continue;
        push(
          "security/published-flow-ungated", fl.file, s.line ?? at, `published ungated ${g} ${s.agent}`,
          `${g} · [[${s.agent}]] can act outside the project (${writes.slice(0, 2).join(", ")}${writes.length > 2 ? ", …" : ""}) and ${info.name} is published over A2A, ` +
            `with no approval or ask: before it — any caller with a key starts it. Put a gate (\`${g}!.\`) on it or before it`,
        );
      }
    }
  }
}

function runtimePackages(runtime: unknown, file: string, lines: string[], push: Push) {
  if (!runtime || typeof runtime !== "object") return;
  const r = runtime as Record<string, unknown>;
  for (const key of ["packages", "npm"]) {
    const list = Array.isArray(r[key]) ? (r[key] as unknown[]).map(String) : [];
    const loose = list.filter(unpinned);
    if (loose.length) {
      push("supply-chain/unpinned-package", file, keyLine(lines, "runtime"), `runtime ${key} ${loose.join(",")}`,
        `runtime: ${key}: ${loose.slice(0, 4).join(", ")}${loose.length > 4 ? ", …" : ""} — no version; pin a range`);
    }
  }
}

// ── ignores ────────────────────────────────────────────────────────────────

const IGNORE = /foldrun-ignore(-file)?\s+([a-z0-9*][a-z0-9/*,\s-]*?)\s*(?::\s*(.*?))?\s*(?:-->|\*\/)?\s*$/i;

interface Ignores {
  file: Set<string>;
  /** 1-indexed line → rules ignored on it (from the line itself or the one before). */
  lines: Map<number, Set<string>>;
}

/** Runtime data is written by the agents themselves, so an ignore there could be
 *  written by whatever an agent read — an injection that silences its own
 *  finding. Only people's files may carry one. */
const AGENT_WRITTEN = /^(?:library\/)?(?:agents\/[^/]+\/)?(?:memory|state|outputs)\//;

function readIgnores(file: ScanFile, lines: string[], push: Push): Ignores {
  const out: Ignores = { file: new Set(), lines: new Map() };
  if (AGENT_WRITTEN.test(file.path)) return out;
  for (let i = 0; i < lines.length; i++) {
    const m = IGNORE.exec(lines[i]!);
    if (!m) continue;
    const rules = m[2]!.split(/[\s,]+/).filter(Boolean);
    if (!m[3]?.trim()) {
      push("check/ignore-needs-reason", file.path, i + 1, lines[i]!, `foldrun-ignore ${rules.join(", ")} has no reason, so it ignores nothing — add one after a colon`);
      continue;
    }
    const ids = rules.map((rule) => rule === "paths/workspace-spelling" ? "paths/project-spelling" : rule);
    if (m[1]) {
      for (const id of ids) out.file.add(id);
      continue;
    }
    for (const at of [i + 1, i + 2]) {
      const set = out.lines.get(at) ?? new Set<string>();
      for (const id of ids) set.add(id);
      out.lines.set(at, set);
    }
  }
  return out;
}

function ignored(ig: Ignores, rule: string, line?: number): boolean {
  const covers = (set: Set<string>) => set.has(rule) || set.has("*") || set.has(rule.split("/")[0]!) || set.has(`${rule.split("/")[0]}/*`);
  return covers(ig.file) || (line !== undefined && !!ig.lines.get(line) && covers(ig.lines.get(line)!));
}

// ── the scan ───────────────────────────────────────────────────────────────

type Push = (rule: string, file: string, line: number | undefined, text: string, message: string, level?: ScanLevel) => void;

/** Installed and built code: someone else's files, and a crypto library's
 *  constants are not this workspace's keys. */
const VENDORED = /(?:^|\/)(?:node_modules|\.venv|venv|site-packages|__pycache__|vendor|dist|build|\.next)\//;

/** What a run leaves in an agent's folder — the Claude CLI's `.cache/` logs,
 *  package caches — and copies back with it. Nobody wrote these, so they are
 *  not checked as prompts or code; they are still searched for credentials,
 *  since a key in a log here is a key in the workspace (seen live on
 *  17 Oct 2026: zero-width characters in a CLI MCP log, reported as hidden
 *  text). */
/** The definition files a deploy refuses outright when their frontmatter does
 *  not parse (deploy.ts deployIssues): the workspace's own, by these paths.
 *  Everything else the platform reads frontmatter from — skills, and the
 *  account library's agents, tools and hooks — is the scanner's to report. */
export const STRICT_FRONTMATTER_PATH = /^(AGENTS\.md|agents\/[^/]+\/agent\.md|flows\/[^/]+\.md|tools\/[^/]+\.md|tools\/[^/]+\/tool\.md|evals\/[^/]+\.md|hooks\/[^/]+\/hook\.md|\.claude\/agents\/[^/]+\.md)$/;

/** A skill file in either layout the runtime discovers: <name>/SKILL.md, or
 *  the flat <name>.md, under skills/ or .agents/skills/, in the library too. */
/** A folder skill's SKILL.md in a root the runtime discovers (skillsInScope:
 *  an agent's skills/, the project's skills/, the
 *  library's): the only layout whose agents/openai.yaml it reads. */
const SKILL_FOLDER_FILE = /^(?:library\/|agents\/[^/]+\/)?skills\/[^/]+\/SKILL\.md$/;
/** A flat skill (`<root>/skills/<name>.md`) in the same roots. */
const SKILL_FLAT_FILE = /^(?:library\/|agents\/[^/]+\/)?skills\/[^/]+\.md$/;
const SKILL_FILE = /(?:^|\/)skills\/(?:[^/]+\/SKILL\.md|[^/]+\.md)$/;

const RUNTIME_WRITTEN = /(?:^|\/)(?:\.cache|\.npm|\.local|\.pnpm-store|\.yarn|\.foldrun)\//;

/** Text files only — a PNG read as UTF-8 is noise to every rule here. */
function isText(f: ScanFile): boolean {
  return !VENDORED.test(f.path) && !f.content.slice(0, 8000).includes("\u0000") && !/\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|mp[34]|mov|wasm)$/i.test(f.path);
}

/** How many times one rule is listed for one file before the rest are counted. */
export const PER_FILE_RULE = 100;

/**
 * Every finding in these files, ignores applied. Findings are sorted by file
 * then line, and one rule says one thing once per line, and at most
 * PER_FILE_RULE times in one file.
 */
/**
 * config/ask-paid-wait (FOL-698): an agent granted the built-in `ask` (as the runner grants it: not a `[[link]]`, not
 * `{ask: ask}`) with an `ask: {timeout}` over the default 30 minutes, run without a question asked first. Every minute
 * ask_person waits is paid sandbox time; a step's `ask:` parks the run for free. Each use is judged on its own (Codex
 * review): a model step of a flow without `ask:` (said on the step's line), its `on-fail:` rescuer (gated as the step
 * is), a `delegate:` pick (a fresh step the chooser's gate does not cover), and an agent no flow step runs (said on its `ask:` line, since it runs alone).
 * Subflow wrappers and `run:` commands make no model calls and are skipped (a command's rescuer is not).
 */
function scanAskWaits(agents: AgentFacts[], flows: FlowFacts[], push: Push): void {
  const long = new Map<string, AgentFacts>();
  for (const a of agents) if (grantedBuiltinNames(a.data).includes("ask") && askTimeoutSec(a.data) > ASK_DEFAULT_SEC) long.set(a.name, a);
  if (!long.size) return;
  const mins = (sec: number) => Math.round(sec / 60);
  const say = (file: string, line: number | undefined, key: string, who: string, askSec: number, stepTimeout: number | undefined) =>
    push(
      "config/ask-paid-wait",
      file,
      line,
      `config/ask-paid-wait ${file} ${key}`,
      `${who} has ask: {timeout: ${mins(askSec)}m} and no question asked before it starts: while ask_person waits the sandbox is charged, one question up to ${mins(Math.min(askSec, paidWaitAllowanceSec(stepTimeout)))} min and all of one agent's waits up to ${mins(paidWaitAllowanceSec(stepTimeout))} min (its timeout: or 30 min) — put a question known before the work in the flow, under the agent's line, as \`ask:\` (the run parks for free), and keep ask_person for questions that come up mid-run.`,
    );
  const used = new Set<string>();
  for (const fl of flows) {
    const { steps } = fl.info;
    for (const st of steps) {
      if (st.subflow) continue;
      // A rescuer takes the step over with its question, answer and timeout (runner: rescue); a delegate pick is a
      // fresh step with neither the chooser's gate nor its timeout.
      // A `run:` command makes no model call itself, but its rescuer is a model step.
      const uses: Array<{ agent: string | undefined; gated: boolean; how: string; role: string; timeout: number | undefined }> = st.run ? [] : [{ agent: st.agent, gated: Boolean(st.ask), how: "", role: "step", timeout: st.timeout }];
      if (st.onFail) uses.push({ agent: st.onFail, gated: Boolean(st.ask), how: ` (on-fail: of ${st.agent})`, role: "on-fail", timeout: st.timeout });
      for (const d of st.delegate ?? []) uses.push({ agent: d, gated: false, how: ` (a delegate: pick of ${st.agent})`, role: "delegate", timeout: undefined });
      for (const u of uses) {
        if (!u.agent) continue;
        used.add(u.agent);
        const a = long.get(u.agent);
        if (!a || u.gated) continue;
        say(fl.file, st.line, `${st.line ?? 0} ${u.role} ${u.agent}`, `[[${u.agent}]]${u.how}`, askTimeoutSec(a.data), u.timeout);
      }
    }
  }
  for (const a of long.values()) {
    if (used.has(a.name)) continue;
    say(a.file, keyLine(a.lines, "ask") ?? keyLine(a.lines, "tools"), "agent", a.name, askTimeoutSec(a.data), undefined);
  }
}

/**
 * An `effort:` the model a step will run on does not have: warned, not
 * refused — the step runs at the nearest level, and a file stays valid when
 * the account changes provider. Agents' own effort, a flow's default and a
 * retry's overrides, each on the model it would run with.
 */
function scanEfforts(agents: AgentFacts[], flows: FlowFacts[], defaults: { model?: string; effort?: string }, runsAs: NonNullable<ScanOptions["effortRunsAs"]>, push: Push): void {
  const say = (file: string, line: number | undefined, effort: string, model: string | undefined, whence: string) => {
    const r = runsAs(model ?? DEFAULT_MODEL, effort, model === undefined);
    if (!r || r.effort === effort) return;
    push(
      "config/effort-fitted",
      file,
      line,
      `config/effort-fitted ${file} ${whence} ${effort} ${r.model}`,
      `effort: ${effort}${whence} runs as ${r.effort} on ${r.on} (${r.model}) — the nearest level that model has.`,
    );
  };
  // Each agent: its own effort on its own model, as the runner reads them
  // (resolveEffort: MAX, maximum, extra-high … are levels too).
  const byName = new Map<string, { model?: string; raw?: string }>();
  const ownProvider = new Set<string>();
  for (const a of agents) {
    const model = settingWord(a.data.model);
    const raw = settingWord(a.data.effort);
    const effort = resolveEffort(raw ?? defaults.effort);
    byName.set(a.name, { model, raw });
    // An agent with its own provider: runs there, not on the account's choice.
    if (a.data.provider) {
      ownProvider.add(a.name);
      continue;
    }
    if (effort) say(a.file, raw ? keyLine(a.lines, "effort") : undefined, effort, model ?? defaults.model, raw ? "" : " (inherited)");
  }
  for (const fl of flows) {
    const { info } = fl;
    const flowModel = settingWord(info.model);
    const flowEffort = settingWord(info.effort);
    const steps = [...info.steps].sort((x, y) => (x.line ?? 0) - (y.line ?? 0));
    const flowEffortLine = keyLine(fl.lines, "effort");
    for (const st of steps) {
      if (st.subflow || st.run !== undefined || ownProvider.has(st.agent)) continue;
      const agent = byName.get(st.agent);
      const model = agent?.model ?? flowModel ?? defaults.model;
      const effort = resolveEffort(agent?.raw ?? flowEffort ?? defaults.effort);
      if (effort && !agent?.raw && flowEffort) say(fl.file, flowEffortLine, effort, model, ` (the flow's, on ${st.agent})`);
      else if (effort && !agent?.model && flowModel && flowModel !== defaults.model) {
        const source = agent?.raw ? `${st.agent}'s own` : `${st.agent}'s inherited effort`;
        say(fl.file, st.line, effort, model, ` (${source}, on the model this flow gives it)`);
      }
      const retryEffort = resolveEffort(st.retryEffort ?? effort);
      if (!retryEffort || !(st.retryModels || st.retryEffort)) continue;
      for (const m of new Set(st.retryModels?.slice(0, st.retry) ?? [model])) say(fl.file, st.retryLine, retryEffort, m, ` (retry of ${st.agent})`);
    }
  }
}

export function scanFiles(files: ScanFile[], options: ScanOptions = {}): ScanFinding[] {
  // Scan what the file holds, never the base64 that carried it here.
  if (files.some((f) => f.encoding)) files = files.map((f) => f.encoding === "base64" ? { path: f.path, content: Buffer.from(f.content, "base64").toString("utf8") } : f);
  const want = options.only?.length ? new Set(options.only) : null;
  const enabled = (rule: string) => !want || want.has(rule) || want.has(scanRule(rule)?.category ?? "") || rule === "check/ignore-needs-reason";
  const findings: ScanFinding[] = [];
  const seen = new Set<string>();
  const ignoresByFile = new Map<string, Ignores>();
  // One rule in one file says it PER_FILE_RULE times, then counts the rest:
  // a million lines of hidden characters is one problem, not a million
  // findings held in memory (Codex review of the 20 Oct rescan outage).
  const perFileRule = new Map<string, number>();
  const more = new Map<string, { rule: string; file: string; level?: ScanFinding["level"]; n: number; hash: crypto.Hash }>();

  const push: Push = (rule, file, line, text, message, level) => {
    if (!enabled(rule)) return;
    const ig = options.untrusted ? undefined : ignoresByFile.get(file);
    if (ig && rule !== "tool/scripts-field" && !(rule === "config/missing-field" && level === "error") && ignored(ig, rule, line)) return;
    const key = `${rule}\0${file}\0${line ?? ""}\0${message}`;
    if (seen.has(key)) return;
    const rf = `${rule}\0${file}`;
    const said = perFileRule.get(rf) ?? 0;
    if (said >= PER_FILE_RULE) {
      const m = more.get(rf) ?? { rule, file, level, n: 0, hash: crypto.createHash("sha256") };
      m.n++;
      m.hash.update(`${findingFingerprint(rule, file, text)}\0`);
      more.set(rf, m);
      return;
    }
    perFileRule.set(rf, said + 1);
    seen.add(key);
    findings.push({ rule, level: level ?? scanRule(rule)?.level ?? "warn", file, ...(line ? { line } : {}), message, fingerprint: findingFingerprint(rule, file, text) });
  };

  const checkPath = options.projectPaths && enabled("paths/missing") ? projectPathCheck(options.projectPaths) : undefined;
  const warnPath = (file: string, line: number | undefined, value: string, target: string, patterns = true) => {
    const closest = checkPath?.(target, patterns);
    if (closest == null) return;
    push("paths/missing", file, line, target, `"${value}" does not exist.${closest ? ` Closest existing path: project/${closest}.` : ""}`);
  };
  const outward = new Set(options.outwardTools ?? []);
  const agents: AgentFacts[] = [];
  const flows: FlowFacts[] = [];
  const toolDefs = new Map<string, ToolFacts>();

  // A missing required field refuses a new deploy, so check it before the
  // text scan's exclusions and regardless of local suppression comments.
  if (enabled("config/missing-field")) {
    for (const f of files) {
      for (const p of manifestRequiredProblems(f)) {
        const lines = f.content.split(/\r?\n/);
        const at = keyLine(lines, p.key);
        push(p.rule, f.path, at, `${p.rule} ${at ? lines[at - 1] : p.key}`, p.message, p.level);
      }
    }
  }

  // Files by path, for a skill's Codex sidecar (agents/openai.yaml).
  const byPath = new Map(files.map((f) => [f.path, f] as const));
  // project.md is the older name the runtime still reads (Codex review, FOL-58).
  const workspaceMd = byPath.get("AGENTS.md") ?? byPath.get("project.md");
  const projectFront = workspaceMd ? frontOf(workspaceMd.content, workspaceMd.path) ?? undefined : undefined;
  const workspaceProvider = projectFront && "provider" in projectFront ? projectFront.provider : options.accountCaps?.provider;
  // A sidecar that is not UTF-8 text (UTF-16, binary) is read as nothing by
  // the runtime: said here, since the text pass below skips it.
  for (const f of files) {
    // By its content, not isText: that also skips paths like build/, and a
    // skill may be named build.
    if (!f.content.includes("\u0000") || RUNTIME_WRITTEN.test(f.path) || !/(?:^|\/)agents\/openai\.yaml$/.test(f.path)) continue;
    const skillMd = f.path.replace(/agents\/openai\.yaml$/, "SKILL.md");
    if (!byPath.has(skillMd) || !SKILL_FOLDER_FILE.test(skillMd)) continue;
    const why = "agents/openai.yaml is not text the runtime can read (it holds NUL bytes: UTF-16 or binary), so it is not read: only SKILL.md's own settings decide who starts this skill";
    push("skill/config", f.path, undefined, `skill/config ${why}`, why, "warn");
  }
  const textFile = (f: ScanFile) => /^(?:agents\/[^/]+\/agent|(?:library\/)?tools\/[^/]+\/tool)\.md$/.test(f.path) || (options.untrusted || options.allText ? !f.content.includes("\u0000") : isText(f));
  for (const f of files) {
    const scanText = textFile(f);
    // A skill or tool can be named build or dist. Check its manifest even
    // when the rest of the directory is excluded from the text scan.
    if (!scanText && (!manifestKind(f.path) || f.content.slice(0, 8000).includes("\u0000"))) continue;
    const lines = f.content.split(/\r?\n/);
    if (options.allowIgnores?.(f.path) !== false) ignoresByFile.set(f.path, readIgnores(f, lines, push));
    if (scanText) scanSecrets(f, lines, push, options.untrusted || options.allText);
    if (RUNTIME_WRITTEN.test(f.path) && !options.untrusted) continue;
    // A Codex sidecar whose policy cannot be read leaves its skill open to
    // the model: said on the sidecar of a skill the runtime loads (FOL-799).
    if (/(?:^|\/)agents\/openai\.yaml$/.test(f.path)) {
      const skillMd = f.path.replace(/agents\/openai\.yaml$/, "SKILL.md");
      const why = byPath.has(skillMd) && SKILL_FOLDER_FILE.test(skillMd) && !f.content.includes("\u0000") ? codexSkillYamlProblem(f.content) : null;
      if (why) push("skill/config", f.path, undefined, `skill/config ${why}`, why, "warn");
    }
    if (scanText) {
      scanContent(f, lines, push, options.untrusted);
      scanSupplyChain(f, lines, push);
      if (SKILL_TREE.test(f.path)) scanSkillSafety(f, lines, push, { review: options.skillImport === true, untrusted: options.untrusted === true });
    }

    const schema = schemaKindOf(f.path);
    // A flow can have steps without frontmatter. Let the parser tell an
    // option from a property of the same name inside a schema block.
    let parsedFlow: ReturnType<typeof parseFlow> | undefined;
    if (schema === "flow") {
      try {
        const optionLines = new Map<FlowStep, Map<string, number>>();
        parsedFlow = parseFlow(f.path.replace(/^.*\//, ""), f.content, (at, key, models) => {
          const retryModels = models?.slice(1) ?? [];
          const retryModel = retryModels.length > 1 ? `[${retryModels.join(", ")}]` : retryModels[0] || "…";
          const retry = key === "model" ? `model: ${retryModel}` : "effort: …";
          const migration = `For a step that already retries, use \`retry: {times: <existing retry count>, ${retry}}\` to change retries. If the step never retried, leave retries off.`;
          const message = key === REMOVED_OUTPUT_FIELD ? REMOVED_OUTPUT_WARNING
            : `${key}: on a flow line was removed (16 Dec 2026): set it on the agent, or in the flow's top for agents that set none. Delete this line. ${migration}`;
          push("config/removed-field", f.path, at, `config/removed-field ${lines[at - 1]}`, message);
        }, (at, problem) => {
          push(problem.rule, f.path, at, lines[at - 1], `retry: ${problem.message}`, "error");
        }, checkPath && ((step, key, line) => {
          const at = optionLines.get(step) ?? new Map<string, number>();
          at.set(key, line);
          optionLines.set(step, at);
        }));
        for (const step of parsedFlow.steps ?? []) {
          if (checkPath && !f.path.startsWith("library/")) {
            for (const { line, value, target, patterns } of stepPathReferences(step, key => optionLines.get(step)?.get(key))) {
              warnPath(f.path, line, value, target, patterns);
            }
          }
          for (const target of retiredFlowPaths(step)) {
            push("tool/scripts-field", f.path, step.line, target, `The step references ${target}. Move the helper and update the command to its new path.`);
          }
        }
      } catch {
        // Check reports flows that cannot be parsed.
      }
      if (parsedFlow && !f.path.startsWith("library/")) flows.push({ info: parsedFlow, file: f.path, content: f.content, lines });
    }
    // Frontmatter YAML cannot read. Until 2026-10-21 nothing reported it for
    // a skill or a library file: frontOf below reads it as "no frontmatter"
    // and moves on, and the deploy's own refusal covers only the workspace's
    // definition files. A customer's skill with `description: … (Markdown,
    // frontmatter, ::: directives) …` deployed clean, ran (the runtime quotes
    // the value and retries), and was refused by the source API on its next
    // save.
    if ((schema || SKILL_FILE.test(f.path)) && !STRICT_FRONTMATTER_PATH.test(f.path) && opensFrontmatter(f.content)) {
      let err: unknown = null;
      try {
        matter(f.content);
      } catch (e) {
        err = e;
      }
      if (err) {
        const isSkill = schema === "skill" || SKILL_FILE.test(f.path);
        const read = parseLenient(f.content);
        // .agents/skills and .claude/skills are coding tools' folders: a run
        // never reads them, so the warning must not say it does.
        const toolsOnly = /^\.(?:agents|claude)\/skills\//.test(f.path);
        const what = isSkill && toolsOnly
          ? "coding tools may not load it, and foldrun runs never read this folder (move the skill to skills/ for runs)"
          : isSkill && !read.failed
          ? "foldrun reads this skill anyway by quoting the value, but the dashboard editor and the source API refuse to save it, and other skills clients may not load it"
          : isSkill
            ? "the runtime reads it as empty, so the skill has no name or description and is never loaded"
            : "the runtime cannot read this file";
        push("config/invalid-frontmatter", f.path, frontmatterErrorLine(err), `config/invalid-frontmatter ${frontmatterErrorText(err)}`, `${frontmatterErrorText(err)} ${what === "the runtime cannot read this file" ? "The runtime cannot read this file" : what.replace(/^foldrun/, "foldrun").replace(/^the/, "The")}.`);
      }
    }
    const data = schema || docKind(f.path) ? scanFrontmatter(f.path, f.content, schema) : null;
    if (checkPath && (schema === "agent" || schema === "agents-md") && !f.path.startsWith("library/")) {
      const close = opensFrontmatter(f.content) ? lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line)) : -1;
      if (!opensFrontmatter(f.content) || close >= 0) {
        for (let i = close + 1; i < lines.length; i++) {
          for (const value of projectPathReferences(lines[i])) warnPath(f.path, i + 1, value, value.replace(/^(?:project|workspace)\//, ""));
        }
      }
    }
    if (!data) continue;
    if (schema === "hook" && typeof data.on === "string" && Object.hasOwn(RENAMED_EVENTS, data.on)) {
      push("hook/renamed-event", f.path, keyLine(lines, "on"), data.on, `Hook event "${data.on}" was renamed to "${RENAMED_EVENTS[data.on]}".`);
    }
    if (schema) {
      for (const { key, modelName } of FRONTMATTER[schema]) {
        const model = modelName ? settingWord(data[key])?.trim() : undefined;
        if (!model || retiredModelWord(model) || claudeFamily(model) || namedSupplyModel(model) || isPresetRef(model)) continue;
        // An endpoint chosen in frontmatter has its own model catalog.
        const provider = schema === "agent" ? data.provider ?? workspaceProvider : workspaceProvider;
        if (schema !== "eval" && parseProvider(provider)?.baseUrl) continue;
        const modelSteps = parsedFlow?.steps.filter(step => step.run === undefined);
        if (modelSteps?.length && modelSteps.every(step => {
          if (step.subflow) return false;
          const agent = byPath.get(`agents/${step.agent}/agent.md`);
          return agent && parseProvider(frontOf(agent.content, agent.path)?.provider)?.baseUrl;
        })) continue;
        const at = keyLine(lines, key);
        push("config/unknown-model", f.path, at, `config/unknown-model ${model}`,
          `${key}: unrecognized model name`);
      }
      // A Codex skill's agents/openai.yaml beside its SKILL.md: its policy
      // counts in who may start the skill (FOL-799).
      const sidecar = schema === "skill" && SKILL_FOLDER_FILE.test(f.path) ? byPath.get(f.path.replace(/SKILL\.md$/, "agents/openai.yaml")) : undefined;
      const codex = sidecar && isText(sidecar) ? readCodexSkillYaml(sidecar.content) : {};
      // A folder SKILL.md outside the runtime's skill roots (a doc example
      // under knowledge/) is not loaded: who may start it is not checked.
      const loaded = schema !== "skill" || SKILL_FOLDER_FILE.test(f.path) || SKILL_FLAT_FILE.test(f.path);
      if (schema === "skill" && SKILL_FLAT_FILE.test(f.path) && !(typeof data.description === "string" && data.description.trim())) {
        const at = keyLine(lines, "description");
        push("config/missing-field", f.path, at, `config/missing-field ${at ? lines[at - 1] : "description"}`, "no `description:` — a skill without one is never loaded; the model chooses a skill by it", "warn");
      }
      for (const p of frontmatterProblems(schema, data, nearestField, { codex, loaded, expectedName: documentName(f.path, options.scopeName), checkRequired: false })) {
        // Fingerprint the key's own line, not the parsed value: a YAML alias
        // can make the value circular, and JSON of it would throw.
        const at = keyLine(lines, p.key);
        push(p.rule, f.path, at, `${p.rule} ${at ? lines[at - 1] : p.key}`, p.message, p.level);
      }
    }
    if (!scanText) continue;
    const kind = docKind(f.path);
    if (!kind) continue;
    if (kind === "agent" || kind === "tool") scanSecretNames(f, data, lines, push);
    if (kind === "agent") {
      const rel = f.path.replace(/^library\//, "");
      const name = /^agents\/([^/]+)\//.exec(rel)?.[1] ?? rel.replace(/^.*\/|\.md$/g, "");
      agents.push({ name, file: f.path, line: 1, data, lines });
      for (const issue of retiredInlineMcpPaths(data.mcpServers)) push("tool/scripts-field", f.path, keyLine(lines, "mcpServers"), issue, issue);
      if (Object.hasOwn(data, "scripts")) for (const m of scriptsFieldProblems(data.scripts)) push("tool/scripts-field", f.path, keyLine(lines, "scripts"), `tool/scripts-field ${m.name}`, m.message);
    } else if (kind === "tool") {
      const retired = retiredToolPath(f.path, data, f.content);
      if (retired) push("tool/scripts-field", f.path, keyLine(lines, typeof data.command === "string" ? "command" : "run"), "tool/scripts-field " + retired, retired);
      const name = typeof data.name === "string" ? data.name : f.path.replace(/^(?:library\/)?tools\//, "").replace(/(?:\/tool)?\.md$/, "");
      if (data.outward === true) outward.add(name);
      toolDefs.set(f.path, { data, lines });
      // One shape for every tool (owner, 13 Dec 2026): a folder, and no
      // transport: line — what it is follows from its fields.
      const transportProblem = transportFieldProblem(data, f.content);
      if (transportProblem) {
        const key = typeof data.transport === "string" ? "transport" : "type";
        push("tool/transport-field", f.path, keyLine(lines, key), `tool/transport-field ${key}`, transportProblem);
      }
      const flat = /^((?:library\/)?tools\/)([^/]+)\.md$/.exec(f.path);
      if (flat) {
        const beside = [
          ...(isGraphqlTool(data) ? [".graphql files it names"] : []),
          ...(isGrpcTool(data) ? [".proto files it names"] : []),
        ];
        // openapi: is read from the project root, not from beside tool.md.
        const openapiNote = typeof data.openapi === "string" && !/^https?:\/\//i.test(data.openapi)
          ? ` Its openapi: path is read from the project root: leave ${data.openapi.trim()} where it is, or update openapi: to its new path if you move it.`
          : "";
        push(
          "tool/flat-file", f.path, undefined, "tool/flat-file",
          `${f.path} is one file — every tool is a folder now: move it to ${flat[1]}${flat[2]}/tool.md${beside.length ? `, with the ${beside.join(" and ")} beside it` : ""}. It still loads as it is.${openapiNote}`,
        );
      }
      // A GraphQL tool's operations, parsed as the runtime will (FOL-679),
      // its .graphql files read from beside it in this same set of files.
      // A WebSocket tool's address and secrets, read as the runtime will (FOL-681).
      if (isWebsocketTool(data)) {
        for (const p of websocketToolProblems(data)) {
          const key = /^url:|needs url:|not a WebSocket address/.test(p) ? "url" : /^protocols:/.test(p) ? "protocols" : /plain ws:/.test(p) ? "headers" : "transport";
          push("config/websocket", f.path, keyLine(lines, key) ?? keyLine(lines, "transport"), `config/websocket ${p}`, p);
        }
      }
      if (isGraphqlTool(data)) {
        const at = keyLine(lines, "operations") ?? keyLine(lines, "transport");
        for (const p of graphqlToolProblems(data, graphqlListReader(files, f.path, options.inventory))) {
          push("config/graphql-operations", f.path, /needs url:/.test(p) ? keyLine(lines, "transport") : at, `config/graphql-operations ${p}`, p);
        }
      }
      // A gRPC tool's .proto files, parsed as the runtime will (FOL-680).
      if (isGrpcTool(data)) {
        const keyOf = (p: string) => (/^(transport|target): |needs target:|not a host:port/.test(p) ? "target" : /^max_messages/.test(p) ? "max_messages" : /^(services|methods): /.test(p) ? (p.startsWith("services") ? "services" : "methods") : /list leaves no method/.test(p) ? (keyLine(lines, "methods") ? "methods" : "services") : "proto");
        for (const p of grpcToolProblems(data, graphqlListReader(files, f.path, options.inventory))) {
          const at = keyLine(lines, keyOf(p)) ?? keyLine(lines, "transport");
          push("config/grpc-proto", f.path, at, `config/grpc-proto ${p}`, p);
        }
      }
    }
  }
  for (const file of files) {
    const old = /^(library\/|agents\/[^/]+\/)?scripts\/(.+)$/.exec(file.path);
    if (!old) continue;
    if (path.posix.basename(file.path) === ".gitkeep") {
      push("tool/scripts-field", file.path, undefined, file.path, "Remove the empty directory placeholder from the retired scripts directory.");
      continue;
    }
    const program = old[2].split("/").pop()!;
    const name = program.replace(/\.[^.]+$/, "");
    const scope = old[1] === "library/" ? "library/" : "";
    push("tool/scripts-field", file.path, undefined, `tool/scripts-field ${file.path}`,
      old[2].includes("/")
        ? `Move the bundle containing ${file.path} together into a folder tool, keeping its relative paths. Set run: to its entry point.`
        : `Move ${file.path} into ${scope}tools/${name}/ and write ${scope}tools/${name}/tool.md with run: ${program}.`);
  }
  if (enabled("config/cap-raised")) {
    const team = { source: options.accountCapsFile ?? "organization AGENTS.md", front: options.accountCaps, period: "month" as const };
    const project = { source: workspaceMd?.path ?? "AGENTS.md", front: projectFront, period: "month" as const };
    const outer = [team, project];
    const byAgent = new Map(agents.map(a => [a.name, { source: a.file, front: a.data, scope: "agent" as const }]));
    type CapFile = { source: string; front?: Record<string, unknown>; period?: "month"; line?: number; scope?: "agent" };
    const warn = (layers: CapFile[]) => {
      const bySource = new Map(layers.map(l => [l.source, l]));
      const declared = layers.map(l => configCapLayer(l.source, l.front, l.period, l.scope));
      const report = (key: string, source: string, asked: string, ceilingSource: string, ceiling: string) => {
        const line = bySource.get(source)?.line;
        const file = source.replace(/#step-\d+$/, "");
        const ceilingFile = ceilingSource.replace(/#step-\d+$/, "");
        push("config/cap-raised", file, line, `${key} ${asked} ${ceilingSource} ${ceiling}`,
          `${file} sets ${key} to ${asked}; ${ceilingFile} sets the ceiling to ${ceiling}`);
      };
      for (const cap of resolveCaps(declared).raised) {
        const show = (n: number | null) => n === null ? "none" : cap.key === "size" ? SIZES[n - 1] : cap.key === "network_enforce" ? String(n === 0) : String(n);
        report(cap.key, cap.source, show(cap.requested), cap.ceilingSource, show(cap.ceiling));
      }
      const agentIndex = layers.findIndex(layer => layer.source.startsWith("agents/"));
      const agentFront = layers[agentIndex]?.front;
      const readsWeb = refNames(agentFront?.tools).includes("web") && !refNames(agentFront?.disallowedTools).includes("web");
      if (layers.some(layer => layer.front?.network !== undefined)) resolveNetwork({
        readsWeb,
        layers: layers.map(l => ({ source: l.source, network: l.front?.network })),
        onRaise: (source, asked, ceilingSource, ceiling) => report("network", source, asked, ceilingSource, ceiling),
      });
    };
    warn(outer);
    for (const agent of byAgent.values()) warn([...outer, agent]);
    const byFlow = new Map(flows.map(flow => [flow.info.name, flow]));
    const walk = (flow: FlowFacts, parents: CapFile[], seen: string[]) => {
      const chain = [...parents, { source: flow.file, front: frontOf(flow.content, flow.file) ?? undefined }];
      warn(chain);
      for (const step of flow.info.steps) {
        if (step.subflow) {
          const nested = byFlow.get(step.subflow);
          if (nested && seen.length <= 3 && !seen.includes(step.subflow)) walk(nested, chain, [...seen, step.subflow]);
          continue;
        }
        const line = { source: `${flow.file}#step-${step.line}`, line: step.line, front: { limits: step.limits, max_turns: step.maxTurns, timeout: step.timeout } };
        for (const name of stepAgents(step)) {
          const agent = byAgent.get(name);
          if (agent) warn([...chain, agent, line]);
        }
      }
    };
    for (const flow of flows) walk(flow, outer, [flow.info.name]);
  }
  // Hooks this scan can read that are start hooks: named on an agent, they do not gate its tools.
  // The project's hook of a name wins over the library's, as resolveHooks has it (Codex S3 r2).
  const hookOn = new Map<string, { project: boolean; on: unknown }>();
  for (const f of files.filter(isText)) {
    const m = /^(library\/)?hooks\/([^/]+)\/hook\.md$/.exec(f.path);
    if (!m) continue;
    const project = !m[1];
    if (hookOn.get(m[2]!)?.project && !project) continue;
    hookOn.set(m[2]!, { project, on: frontOf(f.content, f.path)?.on });
  }
  // The runner's and the platform's hooks (hooks.ts isRunHook): named on an agent, they do not gate its tools.
  const startHooks = new Set([...hookOn].filter(([, h]) => isRunHook(h.on)).map(([n]) => n));
  const legs = scanAgents(agents, outward, toolDefs, push, { account: options.accountNetwork, workspace: projectFront?.network }, startHooks);
  scanPublishedFlows(flows, legs, a2aTree(files.filter((f) => isText(f) && !RUNTIME_WRITTEN.test(f.path)), { accountNetwork: options.accountNetwork }), push);
  // A workspace that names its own provider: does not run on the account's
  // choice, so the account's models say nothing about its efforts.
  const ownWorkspaceProvider = Boolean(projectFront?.provider);
  // Own keys off on this platform (models.byok): every provider: is refused.
  if (options.ownModelKeys === false) {
    const lineOf = (content: string) => {
      const i = content.split("\n").findIndex((l) => /^provider\s*:/.test(l));
      return i >= 0 ? i + 1 : 1;
    };
    const say = (file: string, content: string) =>
      push("config/own-model-key", file, lineOf(content), `config/own-model-key ${file}`, "provider: names a model endpoint of its own, and this platform runs every model call on its own models (own keys are off) — remove it; the agent runs on the organization's choice in Settings → Models.");
    for (const a of agents) if (a.data.provider) say(a.file, files.find((f) => f.path === a.file)?.content ?? "");
    if (workspaceMd && ownWorkspaceProvider) say(workspaceMd.path, workspaceMd.content);
  }
  if (options.socketTriggerPriced === false) {
    for (const fl of flows) {
      const data = frontOf(fl.content, fl.file);
      if (data?.trigger !== "websocket") continue;
      push("config/socket-not-priced", fl.file, keyLine(fl.lines, "trigger") ?? 1, `config/socket-not-priced ${fl.file}`,
        "trigger: websocket — this platform has not priced a held connection yet, so it is not for sale here: the flow deploys, but its connection is not opened and no message starts a run.");
    }
  }
  scanAskWaits(agents, flows, push);
  const settings = new Map(agents.map(a => [a.file, a.data]));
  const checkRunBash = enabled("flow/run-without-bash");
  const bashAdvice = new Map<string, string | null>();
  const adviceForAgent = (path: string) => {
    const cached = bashAdvice.get(path);
    if (cached !== undefined) return cached;
    const file = byPath.get(path);
    const agent = settings.get(path) ?? (file && !opensFrontmatter(file.content) ? {} : undefined);
    let advice = null;
    if (agent && !canRunCommand([...grantedToolSet(agent)])) {
      if (agent.permissionMode === "plan") {
        advice = "Its permissionMode: plan prevents Bash commands. Run the command as another agent that can use Bash.";
      } else if (toolDenials(agent.disallowedTools).sdk.has("Bash")) {
        advice = "Its disallowedTools: setting denies Bash. Run the command as another agent that can use Bash.";
      } else {
        advice = "Give the agent `code` in tools:, or run the command as another agent that can use Bash.";
      }
    }
    bashAdvice.set(path, advice);
    return advice;
  };
  for (const fl of flows) {
    const { info } = fl;
    const warned = new Set<string>();
    for (const [index, step] of info.steps.entries()) {
      if (step.subflow) continue;
      if (checkRunBash && step.run !== undefined) {
        const advice = adviceForAgent(`agents/${step.agent}/agent.md`);
        if (advice) {
          const text = step.line === undefined ? `[[${step.agent}]] run: ${step.run}`
            : stepFingerprintText(fl.lines, step.line, info.steps[index + 1]?.line);
          push("flow/run-without-bash", fl.file, step.line, text,
            `Flow ${info.name}, step ${step.group} [[${step.agent}]] has a run: command, but the agent cannot use Bash. ${advice}`);
        }
      }
      for (const name of [step.run === undefined ? step.agent : undefined, step.onFail, ...(step.delegate ?? [])]) {
        if (!name || warned.has(name)) continue;
        const agent = settings.get(`agents/${name}/agent.md`);
        if (!agent) continue;
        const both = (["model", "effort"] as const).filter(k =>
          typeof agent[k] === "string" && agent[k].trim() && typeof info[k] === "string" && info[k].trim());
        if (!both.length) continue;
        warned.add(name);
        const why = both.map(k => `this agent's own ${k}: ${agent[k]} now wins over the flow's ${k}: ${info[k]}`).join("; ");
        push("config/agent-setting-wins", fl.file, step.line, `agent-setting-wins ${name} ${why}`, `[[${name}]] — ${why} (16 Dec 2026: agent before flow)`);
      }
    }
  }
  if (options.effortRunsAs && !ownWorkspaceProvider) {
    scanEfforts(agents, flows, {
      model: settingWord(projectFront?.model) ?? settingWord(options.accountCaps?.model),
      effort: settingWord(projectFront?.effort) ?? settingWord(options.accountCaps?.effort),
    }, options.effortRunsAs, push);
  }
  for (const m of more.values()) {
    findings.push({ rule: m.rule, level: m.level ?? scanRule(m.rule)?.level ?? "warn", file: m.file, message: `and ${m.n} more like this in this file, not listed`, fingerprint: m.hash.digest("hex").slice(0, 16), truncated: true });
  }

  return findings.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule));
}

/**
 * Drop the findings a `foldrun-ignore` comment (with a reason) covers — for
 * findings that did not come from scanFiles, such as check's own rules, so
 * one comment syntax works for every rule. Ignores without a reason are
 * reported by scanFiles itself, once.
 */
export function filterIgnored<T extends { rule: string; file: string; line?: number }>(findings: T[], files: ScanFile[]): T[] {
  const byFile = new Map<string, Ignores>();
  const quiet: Push = () => {};
  for (const f of files) {
    if (f.content.includes("foldrun-ignore")) byFile.set(f.path, readIgnores(f, f.content.split(/\r?\n/), quiet));
  }
  return findings.filter((x) => {
    const ig = byFile.get(x.file);
    return !ig || !ignored(ig, x.rule, x.line);
  });
}

// ── baseline ───────────────────────────────────────────────────────────────

export interface ScanBaseline {
  version: 1;
  /** When it was written — for a person reading the file, not for matching. */
  created?: string;
  findings: { rule: string; file: string; fingerprint: string }[];
}

/** A baseline that accepts every finding here as known. */
export function makeBaseline(findings: Pick<ScanFinding, "rule" | "file" | "fingerprint">[], created = new Date().toISOString()): ScanBaseline {
  const uniq = new Map(findings.map((f) => [`${f.rule}\0${f.file}\0${f.fingerprint}`, { rule: f.rule, file: f.file, fingerprint: f.fingerprint }]));
  return { version: 1, created, findings: [...uniq.values()].sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule)) };
}

/** Findings not in the baseline, and how many it hid. A baseline that does
 *  not parse hides nothing — failing open would hide every new finding. */
export function applyBaseline<T extends Pick<ScanFinding, "rule" | "file" | "fingerprint">>(findings: T[], baseline: unknown): { kept: T[]; baselined: number } {
  const b = baseline as ScanBaseline | null;
  if (!b || b.version !== 1 || !Array.isArray(b.findings)) return { kept: findings, baselined: 0 };
  // An entry that is not {rule, file, fingerprint} hides nothing.
  const entries = (b.findings as unknown[]).filter(
    (f): f is ScanBaseline["findings"][number] =>
      !!f && typeof f === "object" && typeof (f as any).rule === "string" && typeof (f as any).file === "string" && typeof (f as any).fingerprint === "string",
  );
  const key = (f: ScanBaseline["findings"][number]) => {
    const rule = f.rule === "paths/workspace-spelling" ? "paths/project-spelling" : f.rule;
    return `${rule}\0${f.file}\0${f.fingerprint}`;
  };
  const known = new Set(entries.map(key));
  const kept = findings.filter((f) => !known.has(key(f)));
  return { kept, baselined: findings.length - kept.length };
}

// ── SARIF 2.1.0, for GitHub code scanning and every CI that reads it ──────

export interface SarifFinding {
  rule: string;
  level: ScanLevel;
  file: string;
  line?: number;
  message: string;
  fingerprint: string;
}

export function toSarif(findings: SarifFinding[], opts: { version?: string; rules?: { id: string; title: string; help?: string }[]; root?: string } = {}) {
  const ids = [...new Set(findings.map((f) => f.rule))].sort();
  const extra = new Map((opts.rules ?? []).map((r) => [r.id, r]));
  const rules = ids.map((id) => {
    const r = scanRule(id) ?? extra.get(id);
    return {
      id,
      name: id.replace(/[/-](\w)/g, (_, c: string) => c.toUpperCase()),
      shortDescription: { text: r?.title ?? id },
      ...(r?.help ? { help: { text: r.help } } : {}),
      helpUri: ruleDocsUrl(id),
      properties: { tags: ["foldrun", id.split("/")[0], ...((scanRule(id)?.owasp ?? []).map((o) => `owasp-agentic/${o}`))] },
    };
  });
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: { driver: { name: "foldrun check", informationUri: "https://docs.foldrun.io/checks", ...(opts.version ? { version: opts.version } : {}), rules } },
        ...(opts.root ? { originalUriBaseIds: { SRCROOT: { uri: opts.root.endsWith("/") ? opts.root : `${opts.root}/` } } } : {}),
        results: findings.map((f) => ({
          ruleId: f.rule,
          ruleIndex: ids.indexOf(f.rule),
          level: f.level === "warn" ? "warning" : f.level === "info" ? "note" : "error",
          message: { text: f.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file, ...(opts.root ? { uriBaseId: "SRCROOT" } : {}) },
                ...(f.line ? { region: { startLine: f.line } } : {}),
              },
            },
          ],
          partialFingerprints: { "foldrun/v1": f.fingerprint },
        })),
      },
    ],
  };
}
