// Every door an outside caller reaches an agent or a flow by, and what each
// does about the five things a caller needs: start a run, follow it as it
// goes, read its result, cancel it, and send the same request twice without
// starting two runs. One row per door × aspect, with what it does for flows
// and for agents: supported (with the tests that prove it), planned,
// unsupported (with the reason), or not applicable. The single source the
// customer page `foldrun-docs/doors.md` is generated from (`node
// scripts/doors-doc.mjs`), the same pattern as oauth-capabilities.ts.
// tests/door-capabilities.test.ts fails when a row is missing, a supported
// row names a test that does not exist, or the page is stale (FOL-684,
// 3 Dec 2026).

export type DoorId = "rest" | "mcp" | "a2a" | "webhook" | "email" | "socket" | "messages";
export type Aspect = "start" | "stream" | "result" | "cancel" | "idempotency";
export type DoorStatus = "supported" | "planned" | "unsupported" | "not-applicable";

export const ASPECTS: readonly Aspect[] = ["start", "stream", "result", "cancel", "idempotency"];

/** A test that proves a row: the repo, the file in it, and the test's name
 *  as written (a substring of the title is enough). */
export interface DoorProof {
  repo: "foldrun-core" | "foldrun-platform" | "foldrun-web" | "foldrun-cli";
  file: string;
  test: string;
}

export interface Door {
  id: DoorId;
  /** What a person calls it. */
  title: string;
  /** Where it is, and what it takes. */
  where: string;
  /** The spec it follows. */
  spec: string;
  /** What it is for, or why it is not an agent door. */
  note: string;
}

export interface DoorCapability {
  door: DoorId;
  aspect: Aspect;
  flows: DoorStatus;
  agents: DoorStatus;
  /** How to use it (supported), what is coming (planned), or why not. */
  note: string;
  proof?: DoorProof[];
}

const core = (file: string, test: string): DoorProof => ({ repo: "foldrun-core", file, test });
const platform = (file: string, test: string): DoorProof => ({ repo: "foldrun-platform", file, test });
const web = (file: string, test: string): DoorProof => ({ repo: "foldrun-web", file, test });

export const DOORS: Door[] = [
  { id: "rest", title: "REST API", where: "`/v1/workspaces/<ws>/…`, an API key or an OAuth app's token", spec: "HTTP, OpenAPI 3.1 (`/v1/openapi.json`)", note: "The whole platform; every other door is a view on these routes." },
  { id: "mcp", title: "MCP", where: "`POST /v1/mcp` (Streamable HTTP), or `foldrun mcp` over stdio; an API key or an AI app's OAuth sign-in", spec: "Model Context Protocol 2025-11-25", note: "For AI apps: Claude Desktop, Claude Code, Cursor, Codex." },
  { id: "a2a", title: "A2A", where: "`/a2a/<account>/<ws>/flows/<flow>`, an A2A key", spec: "A2A 1.0 (JSON-RPC binding)", note: "For other agents. Serves flows published with `a2a:`." },
  { id: "webhook", title: "Webhook", where: "`POST /v1/hooks/<account>/<ws>/<flow>`, the flow's hook token", spec: "Standard Webhooks (signatures), HTTP", note: "For a system that sends events: GitHub, Stripe, a form. A flow with `trigger: webhook`." },
  { id: "email", title: "Email", where: "`POST /v1/inbox/<account>/<ws>/<flow>` from a mail provider's inbound parse, the flow's token", spec: "JSON or inbound-parse form", note: "A flow with `trigger: email`." },
  { id: "socket", title: "Run socket", where: "`/v1/workspaces/<ws>/socket` (subprotocol `foldrun.runs.v1`), an API key or an OAuth app's token", spec: "WebSocket (RFC 6455)", note: "For a program that keeps one connection open: start, follow, answer, approve and stop runs over it; each frame is the REST route it names, with that route's checks." },
  { id: "messages", title: "`/v1/messages`", where: "`POST /v1/messages`, an API key", spec: "Anthropic Messages API", note: "A model door, not an agent door (owner, 2 Dec 2026): an agent run is long, may wait on a person and runs tools in a sandbox, which one model reply cannot say honestly. Call agents through REST, MCP or A2A." },
];

const NOT_AN_AGENT_DOOR = "`/v1/messages` is a model door: it answers one model call, never an agent or a flow run.";
const FLOW_ONLY = (door: string) => `${door} starts a flow. To run one agent this way, give it a flow of one agent (\`1. [[agent]] — …\`).`;

export const DOOR_CAPABILITIES: DoorCapability[] = [
  // ------------------------------------------------------------------ REST
  {
    door: "rest", aspect: "start", flows: "supported", agents: "supported",
    note: "`POST …/flows/<flow>/run` and `POST …/agents/<agent>/run`, with `task`, `context`, `inputs`, `customer`, `test`.",
    proof: [web("tests/api-e2e.test.ts", "waiting on a run that fails answers 200, ok false"), web("tests/api-e2e.test.ts", "without wait, a run returns a receipt")],
  },
  {
    door: "rest", aspect: "stream", flows: "supported", agents: "supported",
    note: "`GET …/runs/<id>/stream`: server-sent events, the whole record then (`?delta=1`) only what changed; `Last-Event-ID` resumes.",
    proof: [web("tests/run-stream-reads.test.ts", "a change is sent; a finished run ends the stream"), web("tests/run-stream-reads.test.ts", "a reconnect with Last-Event-ID resumes from there")],
  },
  {
    door: "rest", aspect: "result", flows: "supported", agents: "supported",
    note: "`GET …/runs/<id>`, or `?wait=true` on the start or the run: the result, or a failure as `ok: false`.",
    proof: [web("tests/api-e2e.test.ts", "waiting on a run that fails answers 200, ok false"), web("tests/idempotency-wait.test.ts", "a waited start retried after its answer starts one run")],
  },
  {
    door: "rest", aspect: "cancel", flows: "supported", agents: "supported",
    note: "`POST …/runs/<id>/stop`: the run ends and its sandbox is destroyed.",
    proof: [web("tests/route-consistency.test.ts", "stop and rerun answer 404 for no run, 409 for the wrong state"), platform("tests/stop-scope.test.ts", "stopRun removes this workspace's queue files")],
  },
  {
    door: "rest", aspect: "idempotency", flows: "supported", agents: "supported",
    note: "An `Idempotency-Key` header replays the first answer for a day; an agent run also takes a `request` id that finds its run again.",
    proof: [web("tests/api-standards.test.ts", "Idempotency-Key: the same key and body replays the first answer"), web("tests/idempotency-wait.test.ts", "a waited start retried while the first is still waiting starts one run"), web("tests/run-request-scenarios.ts", "the same request id answers the same run")],
  },
  // ------------------------------------------------------------------- MCP
  {
    door: "mcp", aspect: "start", flows: "supported", agents: "supported",
    note: "Each flow and agent the key may run is a tool of its own, `flow__<ws>__<flow>` and `agent__<ws>__<agent>`, with its input schema (a flow's `a2a: input:` when it has one), 100 to a page. Left out: a name past 64 characters or not made of letters, digits, `-` and `_`, and anything past the first 2,000 in the account; `run_flow` and `run_agent` take any by name.",
    proof: [web("tests/mcp-route.test.ts", "tools/list offers every flow and agent the key may run as a tool"), web("tests/mcp-route.test.ts", "calling a flow's or an agent's own tool starts its run"), web("tests/api-e2e.test.ts", "MCP: tools/list offers a flow and an agent as tools")],
  },
  {
    door: "mcp", aspect: "stream", flows: "unsupported", agents: "unsupported",
    note: "foldrun's MCP endpoint is stateless (one JSON answer per request, no session), so a tool call cannot stream progress. Follow the run with `get_run`, or with the REST stream.",
  },
  {
    door: "mcp", aspect: "result", flows: "supported", agents: "supported",
    note: "`get_run`: the run, its result and why it failed, cut at 100,000 characters; `GET …/runs/<id>` over REST has it whole.",
    proof: [web("tests/mcp-route.test.ts", "the tools that act go through their routes")],
  },
  {
    door: "mcp", aspect: "cancel", flows: "supported", agents: "supported",
    note: "`stop_run`.",
    proof: [web("tests/mcp-route.test.ts", "the tools that act go through their routes")],
  },
  {
    door: "mcp", aspect: "idempotency", flows: "supported", agents: "supported",
    note: "The `Idempotency-Key` header of the MCP request reaches the run route: a retried tool call starts one run.",
    proof: [web("tests/mcp-route.test.ts", "the tools that act go through their routes")],
  },
  // ------------------------------------------------------------------- A2A
  {
    door: "a2a", aspect: "start", flows: "supported", agents: "unsupported",
    note: `\`SendMessage\` on a published flow (\`a2a: publish: true\`), text and JSON in. ${FLOW_ONLY("A2A")}`,
    proof: [web("tests/a2a-routes.test.ts", "SendMessage: the task is written first")],
  },
  {
    door: "a2a", aspect: "stream", flows: "supported", agents: "unsupported",
    note: "`SendStreamingMessage` and `SubscribeToTask`: server-sent events, the Task first, then the task's state and result as the stream reads them (two changes between reads arrive as the later one), closing at the end (`capabilities.streaming: true`). Access is checked again on every read: a revoked key or an unpublished flow ends the stream.",
    proof: [web("tests/a2a-routes.test.ts", "SendStreamingMessage: the Task first"), web("tests/a2a-routes.test.ts", "SubscribeToTask: the Task as it stands"), web("tests/api-e2e.test.ts", "A2A SendStreamingMessage follows a real run to its end")],
  },
  {
    door: "a2a", aspect: "result", flows: "supported", agents: "unsupported",
    note: "`GetTask`, or a blocking `SendMessage`: the result as an artifact (text, and JSON when the last agent answers `output: json`).",
    proof: [web("tests/a2a-routes.test.ts", "blocking SendMessage waits, bounded, and answers the finished task")],
  },
  {
    door: "a2a", aspect: "cancel", flows: "supported", agents: "unsupported",
    note: "`CancelTask` stops the run; cancelling twice is the same answer.",
    proof: [web("tests/a2a-routes.test.ts", "CancelTask stops the run and is idempotent")],
  },
  {
    door: "a2a", aspect: "idempotency", flows: "supported", agents: "unsupported",
    note: "The message's `messageId`: the same message again is the same task, one run; another message under it is refused.",
    proof: [web("tests/a2a-routes.test.ts", "dedupe on messageId: the same message is the same task")],
  },
  // --------------------------------------------------------------- webhook
  {
    door: "webhook", aspect: "start", flows: "supported", agents: "unsupported",
    note: `A delivery starts the flow (after its \`filter:\`, signature and webhook.before hooks) and is answered \`{ runId }\`. ${FLOW_ONLY("A webhook")}`,
    proof: [web("tests/doors.test.ts", "a webhook starts its flow and answers the run's id"), web("tests/hook-door.test.ts", "respond and start: the sender hears the hook's reply and a run starts")],
  },
  {
    door: "webhook", aspect: "stream", flows: "unsupported", agents: "unsupported",
    note: "The hook token opens nothing but the hook. Follow the run it answers with the REST stream, with an API key.",
  },
  {
    door: "webhook", aspect: "result", flows: "supported", agents: "unsupported",
    note: "`GET …/runs/<id>` with an API key has the whole run. The flow's `notify:` can tell your URL as well: a summary and the run id, on the events it names (failed and awaiting approval unless it lists `completed`), signed when a signing secret is set (Standard Webhooks).",
    proof: [core("tests/notify.test.ts", "an attempt carries the delivery id, the event and a signature")],
  },
  {
    door: "webhook", aspect: "cancel", flows: "unsupported", agents: "unsupported",
    note: "The hook token cannot stop a run; `POST …/runs/<id>/stop` with an API key can.",
  },
  {
    door: "webhook", aspect: "idempotency", flows: "supported", agents: "unsupported",
    note: "`idempotency: <header>` or `body:<field>` on the flow: a delivery sent twice starts one run.",
    proof: [web("tests/doors.test.ts", "the same delivery id twice is one run"), platform("tests/trigger-gate.test.ts", "the same delivery id is one run")],
  },
  // ----------------------------------------------------------------- email
  {
    door: "email", aspect: "start", flows: "supported", agents: "unsupported",
    note: `A message starts the flow, its sender, subject and text as the task, and is answered \`{ runId }\`. ${FLOW_ONLY("An email")}`,
    proof: [web("tests/doors.test.ts", "an email starts its flow and answers the run's id"), platform("tests/triggers.test.ts", "inbound email: JSON, Resend's data wrapper")],
  },
  {
    door: "email", aspect: "stream", flows: "unsupported", agents: "unsupported",
    note: "Mail has no live channel back. Follow the run with the REST stream, with an API key.",
  },
  {
    door: "email", aspect: "result", flows: "supported", agents: "unsupported",
    note: "`GET …/runs/<id>` with an API key has the whole run. The flow's `notify:` can tell a URL or an address too: a summary and the run id, on the events it names (failed and awaiting approval unless it lists `completed`).",
    proof: [core("tests/notify.test.ts", "notify: email is a destination like a URL is")],
  },
  {
    door: "email", aspect: "cancel", flows: "unsupported", agents: "unsupported",
    note: "Nothing in a mail can stop a run; `POST …/runs/<id>/stop` with an API key can.",
  },
  {
    door: "email", aspect: "idempotency", flows: "supported", agents: "unsupported",
    note: "`idempotency: body:message_id` on the flow: a message delivered twice starts one run.",
    proof: [web("tests/doors.test.ts", "the same message id twice is one run")],
  },
  // ------------------------------------------------------- run socket (FOL-687)
  {
    door: "socket", aspect: "start", flows: "supported", agents: "supported",
    note: "A `start` frame names a flow or an agent; it is the REST run route, and the run is followed at once.",
    proof: [web("tests/run-socket.test.ts", "start takes a flow or agent name as the REST route does (spaces, any script), and never a path"), web("tests/run-socket-e2e.test.ts", "start over the socket: the route's answer comes back, the run is followed to its end")],
  },
  {
    door: "socket", aspect: "stream", flows: "supported", agents: "supported",
    note: "A `follow` frame sends the run's events as they happen; `after` picks up from the last cursor after a reconnect.",
    proof: [web("tests/run-socket.test.ts", "a follow that is refused answers as the stream route did; one that ends without done is reopened from its cursor")],
  },
  {
    door: "socket", aspect: "result", flows: "supported", agents: "supported",
    note: "The followed run ends with `done`; a `get` frame reads the run's record at any time.",
    proof: [web("tests/run-socket.test.ts", "approve, answer and get pass the route's status and body through unchanged; a refusal keeps its Retry-After")],
  },
  {
    door: "socket", aspect: "cancel", flows: "supported", agents: "supported",
    note: "A `stop` frame stops the run, as `POST …/runs/<id>/stop` does.",
    proof: [web("tests/run-socket-e2e.test.ts", "a parked run: follow it, approve its gate, a wrong answer is the route's refusal, stop ends the follow")],
  },
  {
    door: "socket", aspect: "idempotency", flows: "supported", agents: "supported",
    note: "Every frame that changes something carries an `idempotencyKey`, sent as the route's `Idempotency-Key`: the same start twice is one run.",
    proof: [web("tests/run-socket.test.ts", "start is the flow's run route (body, Idempotency-Key, forwarding headers, never the cookie), then followed until done")],
  },
  // --------------------------------------------------------- /v1/messages
  { door: "messages", aspect: "start", flows: "not-applicable", agents: "not-applicable", note: NOT_AN_AGENT_DOOR },
  { door: "messages", aspect: "stream", flows: "not-applicable", agents: "not-applicable", note: NOT_AN_AGENT_DOOR },
  { door: "messages", aspect: "result", flows: "not-applicable", agents: "not-applicable", note: NOT_AN_AGENT_DOOR },
  { door: "messages", aspect: "cancel", flows: "not-applicable", agents: "not-applicable", note: NOT_AN_AGENT_DOOR },
  { door: "messages", aspect: "idempotency", flows: "not-applicable", agents: "not-applicable", note: NOT_AN_AGENT_DOOR },
];
