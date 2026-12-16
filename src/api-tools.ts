// Turns an agent's `apis:` declarations into real tools it can call.
//
// One generic tool per API, named `call_<api>`: the agent supplies a method,
// path, optional query and body. When the API declares an `openapi:`
// document, each of its operations becomes a typed tool of its own,
// `<api>_<operationId>`, whose arguments are the parameters the document
// declares — path parameters filled into the template by the platform,
// query and header parameters routed to where they belong.
//
// A `transport: graphql` tool is an API too, with one endpoint: its named
// operations become typed tools, or a generic query tool and the schema
// stand in for them (graphqlTools below, graphql-tools.ts). A
// `transport: websocket` tool is one too: a send and a read tool sharing one
// socket for the step (websocket-tools.ts).
//
// Either way the platform resolves ${SECRET} placeholders from the encrypted
// store, enforces the declared base URL and method allowlist, and returns
// status + body. Credentials never enter the agent's context — it sees the
// tool, not the token. A `rate:` on the API is a token bucket per step:
// a call over the limit waits for its turn rather than failing.

import crypto from "node:crypto";
import { EGRESS_ENV, viaEgress } from "./egress.ts";
import { z } from "zod";
import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { ApiSpec } from "./store.ts";
import { previewOrKeep, RESULT_KEEP_CHARS, type KeepIn } from "./tool-output.ts";
import type { OperationSpec } from "./openapi.ts";
import { resolveSecrets, materializeCurrent, secretSites } from "./secrets.ts";
import {
  checkQueryDocument,
  failedAnswer,
  notGraphqlAnswer,
  graphqlExchange,
  GRAPHQL_HEADERS,
  introspectionQuery,
  schemaText,
  type GraphqlSpec,
  type GraphqlVariable,
} from "./graphql-tools.ts";
import { websocketTools, type WebsocketSpec } from "./websocket-tools.ts";
import { shownAddress } from "./websocket-spec.ts";
import { grpcTools } from "./grpc-tools.ts";

/** Whose vault the secrets came from, on a host step: the account (and
 *  workspace) they are made live in. Null inside a sandbox, where the values
 *  crossed already resolved and there is no vault. */
type VaultScope = { tenant: string; workspace?: string } | null;

// Collected whole up to this; the model sees a preview and where the rest is
// kept (tool-output.ts), not a cut with the rest gone.
const MAX_BODY_CHARS = RESULT_KEEP_CHARS;
/** MCP tool names are capped; ours also carry the server prefix on the wire. */
const MAX_TOOL_NAME = 64;
/** How many typed tools the prompt lists by name before summarising. */
const PROMPT_LIST_CAP = 40;
/** A wait shorter than this is not worth a word in the log. */
const LOG_WAIT_MS = 1000;

function substitute(value: string, env: Record<string, string>) {
  return value.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, name: string) => env[name] ?? whole);
}

// Which secret names does this API's config reference?
export function secretsUsedByApi(api: ApiSpec): string[] {
  const found = new Set<string>();
  for (const value of [...Object.values(api.headers), ...Object.values(api.query)]) {
    for (const m of value.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)) found.add(m[1]);
  }
  return [...found];
}

/**
 * A token bucket: `count` tokens, refilled at `perSec`. `take()` resolves
 * when a token is available, in arrival order — a caller never learns "no",
 * only "not yet". Lives as long as the tool set does, which is one step.
 */
/** A rate-bucket turn given up at its caller's deadline: no token taken. */
export class BucketExpired extends Error {
  constructor() {
    super("the call's deadline would pass before the rate limit lets it start");
  }
}

export class TokenBucket {
  private readonly count: number;
  private readonly perSec: number;
  private tokens: number;
  private last = Date.now();
  private chain: Promise<void> = Promise.resolve();

  constructor(count: number, perSec: number) {
    this.count = count;
    this.perSec = perSec;
    this.tokens = count;
  }

  private refill() {
    const now = Date.now();
    this.tokens = Math.min(this.count, this.tokens + ((now - this.last) / 1000) * this.perSec);
    this.last = now;
  }

  /** Resolves with the milliseconds waited. With a `deadline` (epoch ms),
   *  a turn that could not start by then rejects with BucketExpired and
   *  takes no token, so it never delays the calls behind it (FOL-680). */
  take(deadline?: number): Promise<number> {
    const started = Date.now();
    // The deadline runs from now, not from this caller's turn: a caller
    // queued behind another is given up on time, and its turn, when it
    // comes, takes nothing (Codex r5).
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const gaveUp =
      deadline === undefined
        ? null
        : new Promise<never>((_, reject) => {
            // Node's timers hold at most ~24.8 days: a later deadline is
            // waited on in steps, rechecked each time (Codex r6).
            const arm = () => {
              const left = deadline - Date.now();
              timer = setTimeout(() => {
                if (deadline - Date.now() > 0) return arm();
                expired = true;
                reject(new BucketExpired());
              }, Math.min(Math.max(0, left), 2_147_483_647));
              timer.unref?.();
            };
            arm();
          });
    const turn = this.chain.then(async () => {
      for (;;) {
        if (expired || (deadline !== undefined && Date.now() >= deadline)) throw new BucketExpired();
        this.refill();
        if (this.tokens >= 1) {
          this.tokens -= 1;
          return;
        }
        const wait = Math.ceil(((1 - this.tokens) / this.perSec) * 1000);
        if (deadline !== undefined && Date.now() + wait > deadline) throw new BucketExpired();
        await new Promise((r) => setTimeout(r, Math.max(1, wait)));
      }
    });
    // The queue must survive one caller's failure (there is none today, but
    // a rejected link would freeze every later call behind it).
    this.chain = turn.catch(() => {});
    const waited = turn.then(() => Date.now() - started);
    if (!gaveUp) return waited;
    gaveUp.catch(() => {});
    return Promise.race([waited, gaveUp]).finally(() => clearTimeout(timer));
  }
}

/** `<api>_<operation>`, held under the MCP cap: a long name keeps its head
 *  and gains a hash tail, so two long names never collapse into one. */
export function typedToolName(apiName: string, opId: string): string {
  const full = `${apiName}_${opId}`;
  if (full.length <= MAX_TOOL_NAME) return full;
  const hash = crypto.createHash("sha256").update(full).digest("hex").slice(0, 8);
  return `${full.slice(0, MAX_TOOL_NAME - hash.length - 1)}_${hash}`;
}

export interface ApiToolResult {
  /** Passed to the SDK as an in-process MCP server (the agent just sees tools). */
  server: ReturnType<typeof createSdkMcpServer> | null;
  /** SDK tool metadata is fixed at registration. Build it for this attempt. */
  serverForStep?: (alwaysLoad: boolean) => ReturnType<typeof createSdkMcpServer>;
  /** Tool names to allow, e.g. mcp__foldrun_apis__call_google_ads. */
  toolNames: string[];
  /** SDK tool name → the API it was built for, recorded as each tool is
   *  made: `crm`'s operation `admin_list` is `crm_admin_list` beside an API
   *  named `crm_admin`, so the name alone cannot say whose it is. */
  owners: Record<string, string>;
  /** SDK tool name → the HTTP method of a typed operation. A generic
   *  call_<api> carries its method in each call's input instead. Read by the
   *  browser-pod fallback (browser-pod.ts) to tell a GET from a write. */
  methods: Record<string, string>;
  /** Secrets referenced but not set — surfaced as run warnings. */
  missingSecrets: string[];
  /** Human-readable lines describing each API, appended to the system prompt. */
  promptLines: string[];
  /** Called after the run to collect a log of every request made. It also
   *  closes what the step's tools still hold open (a WebSocket tool's
   *  socket): the run is over when its log is read. */
  drainLog: () => string[];
  /** Close what the tools hold open, without reading the log (a step that
   *  ended by throwing). Safe to call more than once. */
  close: () => void;
  /** Tell the tools this step is a test run: a WebSocket tool then sends no
   *  message (they are built before the runner knows). */
  setTestRun?: (on: boolean) => void;
}

interface Request {
  method: string;
  /** Path after the base URL, already templated. */
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body?: string;
}

type ToolReply = { content: { type: "text"; text: string }[]; isError: boolean };

/** What one request answered, before it is said to the model. */
interface Answer {
  status: number;
  statusText: string;
  ok: boolean;
  text: string;
  /** The URL as sent, for the log line. */
  url: URL;
}

/**
 * The one request path every tool shape shares: rate limit, secrets made
 * live, base-URL confinement, the API's own headers and query, the timeout,
 * the egress proxy. Typed, generic and GraphQL tools differ only in how they
 * arrive at a Request and what they say about the answer. Throws on a
 * request that could not be made.
 */
async function sendRequest(
  api: ApiSpec,
  env: Record<string, string>,
  bucket: TokenBucket | null,
  req: Request,
  scope: VaultScope = null,
): Promise<Answer & { waited: number }> {
  const waited = bucket ? await bucket.take() : 0;
  // Per call, not per build: an oauth2 secret's recipe becomes a
  // live access token here, so a step that runs for an hour keeps
  // getting fresh tokens (the exchange is cached until near expiry)
  // — and a recipe can never end up inside a header. On a host, the
  // vault's recipe as it is now, made live in the account's scope: a
  // rotating refresh token the runner (or an earlier call) spent is never
  // sent again (secrets.ts materializeCurrent).
  const live = await materializeCurrent(env, scope);
  // A GraphQL endpoint is the base itself: no path is appended, not even "/".
  const path = req.path === "" && api.graphql ? "" : req.path.startsWith("/") ? req.path : `/${req.path}`;
  const url = new URL(api.base + path);
  // Base-URL confinement: a path can't escape the declared host.
  if (!url.href.startsWith(api.base)) {
    throw new Error(`path escapes the declared base URL (${api.base})`);
  }
  for (const [k, v] of Object.entries(api.query)) {
    url.searchParams.set(k, substitute(v, live));
  }
  for (const [k, v] of Object.entries(req.query)) url.searchParams.set(k, v);

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(api.headers)) headers[k] = substitute(v, live);
  for (const [k, v] of Object.entries(req.headers)) headers[k] = v;
  if (req.body && !headers["content-type"] && !headers["Content-Type"]) {
    headers["content-type"] = "application/json";
  }

  // Through the egress proxy when this sandbox was given one: the header
  // still says ${NAME}, and the worker fills it for this host. Without
  // one, straight to the API with the value the env held — the CLI, tests,
  // and an install with no proxy.
  const res = await fetch(viaEgress(env[EGRESS_ENV], url.href), {
    method: req.method,
    headers,
    body: req.body,
    // The tool.md's `timeout:` is the only clock; none set, none applied.
    ...(api.timeout ? { signal: AbortSignal.timeout(api.timeout * 1000) } : {}),
  });
  return { status: res.status, statusText: res.statusText, ok: res.ok, text: await res.text(), url, waited };
}

/** An answer as the model reads it: the status line, then the body, long
 *  bodies kept where the agent can read them back (tool-output.ts). */
function answerText(api: ApiSpec, label: string, answer: { status: number; statusText: string; text: string }, keepIn?: KeepIn): string {
  const text = answer.text;
  const body =
    text.length > MAX_BODY_CHARS
      ? `${text.slice(0, MAX_BODY_CHARS)}\n…[truncated ${text.length - MAX_BODY_CHARS} chars]`
      : text;
  return `HTTP ${answer.status} ${answer.statusText}\n\n${previewOrKeep(body, keepIn, `${api.name}-${label}`)}`;
}

const waitNoteOf = (waited: number) => (waited >= LOG_WAIT_MS ? ` [waited ${(waited / 1000).toFixed(1)}s for rate limit]` : "");

/** The REST tools' call: one request, said as status + body. */
async function performRequest(
  api: ApiSpec,
  env: Record<string, string>,
  bucket: TokenBucket | null,
  log: string[],
  req: Request,
  /** Where a long body is kept, when the agent can read it back (tool-output.ts). */
  keepIn?: KeepIn,
  scope: VaultScope = null,
): Promise<ToolReply> {
  const started = Date.now();
  try {
    const answer = await sendRequest(api, env, bucket, req, scope);
    log.push(
      `${req.method} ${answer.url.pathname}${answer.url.search ? "?…" : ""} → ${answer.status} (${Date.now() - started}ms)${waitNoteOf(answer.waited)}`,
    );
    return {
      content: [{ type: "text" as const, text: answerText(api, req.method.toLowerCase(), answer, keepIn) }],
      isError: !answer.ok,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.push(`${req.method} ${req.path} → error: ${message}`);
    return { content: [{ type: "text" as const, text: `Request failed: ${message}` }], isError: true };
  }
}

const rateSentence = (api: ApiSpec) =>
  api.rate
    ? ` Rate limit: ${api.rate.count} call${api.rate.count === 1 ? "" : "s"} per ` +
      `${api.rate.perSec === api.rate.count ? "second" : `${Math.round(api.rate.count / api.rate.perSec)}s`}, ` +
      `shared by every call this agent makes to ${api.name} in this run; a call over the limit waits its turn.`
    : "";

/** Zod for one declared parameter, typed as the document says. */
function paramSchema(p: OperationSpec["params"][number]) {
  const base =
    p.type === "integer" ? z.number().int() : p.type === "number" ? z.number() : p.type === "boolean" ? z.boolean() : z.string();
  const described = base.describe(p.description || `${p.in} parameter ${p.name}`);
  return p.required ? described : described.optional();
}

/** Argument keys must be identifiers the model can write; parameter names
 *  need not be (`filter[status]`). Map one to the other, keeping a
 *  collision between locations apart with a suffix. */
function argKeys(op: OperationSpec): Map<string, OperationSpec["params"][number]> {
  const out = new Map<string, OperationSpec["params"][number]>();
  for (const p of op.params) {
    let key = p.name.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || p.in;
    if (/^\d/.test(key)) key = `_${key}`;
    if (out.has(key)) key = `${key}_${p.in}`;
    let n = 2;
    while (out.has(key)) key = `${key}_${n++}`;
    out.set(key, p);
  }
  return out;
}

function typedTool(
  api: ApiSpec,
  op: OperationSpec,
  env: Record<string, string>,
  bucket: TokenBucket | null,
  log: string[],
  keepIn?: KeepIn,
  scope: VaultScope = null,
) {
  const keys = argKeys(op);
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, p] of keys) shape[key] = paramSchema(p);
  if (op.hasBody) {
    shape.body = z
      .string()
      .optional()
      .describe(`Request body as a JSON string. ${op.bodyDescription}`.trim());
  }
  const description =
    `${op.summary} — ${op.method} ${op.path} on the ${api.name} API. ` +
    `Authentication is added automatically — never ask the user for credentials.` +
    rateSentence(api);

  return tool(typedToolName(api.name, op.id), description, shape, async (args) => {
    const values = args as Record<string, unknown>;
    const query: Record<string, string> = {};
    const headers: Record<string, string> = {};
    const pathValues: Record<string, string> = {};
    for (const [key, p] of keys) {
      const v = values[key];
      if (v === undefined || v === null) continue;
      const s = String(v);
      if (p.in === "path") pathValues[p.name] = s;
      else if (p.in === "query") query[p.name] = s;
      else headers[p.name] = s;
    }
    let missing: string | null = null;
    const path = op.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      if (!(name in pathValues)) {
        missing ??= name;
        return "";
      }
      return encodeURIComponent(pathValues[name]);
    });
    if (missing) {
      log.push(`${op.method} ${op.path} → error: path parameter ${missing} not supplied`);
      return {
        content: [{ type: "text" as const, text: `Request failed: path parameter "${missing}" is required` }],
        isError: true,
      };
    }
    return performRequest(api, env, bucket, log, {
      method: op.method,
      path,
      query,
      headers,
      body: typeof values.body === "string" ? values.body : undefined,
    }, keepIn, scope);
  });
}

function genericTool(api: ApiSpec, env: Record<string, string>, bucket: TokenBucket | null, log: string[], keepIn?: KeepIn, scope: VaultScope = null) {
  const typed = api.resolvedOperations?.length
    ? ` Prefer the typed ${api.name}_* tools; this one is the escape hatch for operations they do not cover.`
    : "";
  return tool(
    `call_${api.name}`,
    `Call the ${api.name} API. ${api.description} Base URL: ${api.base}. ` +
      `Allowed methods: ${api.methods.join(", ")}. Provide only the path after the base URL. ` +
      `Authentication is added automatically — never ask the user for credentials.` +
      typed +
      rateSentence(api) +
      (api.guide ? `\n\nHow to use it (from its tool.md):\n${api.guide}` : ""),
    {
      method: z.enum(api.methods as [string, ...string[]]).describe("HTTP method"),
      path: z.string().describe("Path appended to the base URL, e.g. /customers/123/campaigns"),
      query: z.record(z.string(), z.string()).optional().describe("Query parameters"),
      body: z.string().optional().describe("Request body — JSON string for JSON APIs"),
    },
    (args) =>
      performRequest(api, env, bucket, log, {
        method: args.method,
        path: args.path,
        query: args.query ?? {},
        headers: {},
        body: args.body,
      }, keepIn, scope),
  );
}

/** Zod for one GraphQL variable: the scalars typed, anything else (a list,
 *  an input object, an enum, a custom scalar) as the JSON value it is. */
function variableSchema(v: GraphqlVariable) {
  const type = v.type.replace(/\s/g, "");
  const named = type.replace(/!/g, "");
  // ID takes a string or an integer, as GraphQL's input coercion does.
  const scalar =
    named === "Int" ? z.number().int()
    : named === "Float" ? z.number()
    : named === "Boolean" ? z.boolean()
    : named === "String" ? z.string()
    : named === "ID" ? z.union([z.string(), z.number().int()])
    : null;
  if (!scalar) {
    const any = z.unknown().describe(`GraphQL ${v.type}`);
    return v.required ? any : any.optional();
  }
  // A nullable type takes an explicit null, which a mutation reads apart
  // from leaving the variable out (Codex r1).
  const typed = (type.endsWith("!") ? scalar : scalar.nullable()).describe(`GraphQL ${v.type}`);
  return v.required ? typed : typed.optional();
}

/** How much of an operation's document its tool description carries. */
const DOC_IN_DESCRIPTION = 1500;

/**
 * The tools of one `transport: graphql` tool (graphql-tools.ts):
 *   - with `operations:`, one typed tool per named operation, its variables
 *     as arguments — and nothing else, ever (fails closed);
 *   - without, `<tool>_query` (a document of the agent's own; read-only
 *     unless `mutations: true`) and `<tool>_schema` (introspection, as SDL).
 * Every one is the same POST to the one endpoint, through sendRequest.
 */
function graphqlTools(
  api: ApiSpec & { graphql: GraphqlSpec },
  env: Record<string, string>,
  bucket: TokenBucket | null,
  log: string[],
  keepIn?: KeepIn,
  scope: VaultScope = null,
): { tools: { def: SdkMcpToolDefinition<any>; name: string; method: string }[]; promptLines: string[] } { // eslint-disable-line @typescript-eslint/no-explicit-any
  const gql = api.graphql;
  const memo: { noApq?: boolean } = {};
  const auth = "Authentication is added automatically — never ask the user for credentials.";
  const call = async (label: string, payload: { document: string; operationName?: string; variables?: Record<string, unknown> }): Promise<ToolReply> =>
    (await exchange(label, payload)).reply;
  const exchange = async (
    label: string,
    payload: { document: string; operationName?: string; variables?: Record<string, unknown> },
  ): Promise<{ reply: ToolReply; body?: string }> => {
    const started = Date.now();
    let sends = 0;
    let waited = 0;
    try {
      const answer = await graphqlExchange(async (body) => {
        sends++;
        const a = await sendRequest(api, env, bucket, { method: "POST", path: "", query: {}, headers: { ...GRAPHQL_HEADERS }, body }, scope);
        waited += a.waited;
        return a;
      }, payload, gql.persisted, memo);
      // A 200 that is no GraphQL answer (a login page, `{}`) did not run the
      // operation: an error, so a flow never takes a mutation as done.
      const failed = !answer.ok || failedAnswer(answer.text) || notGraphqlAnswer(answer.text) !== null;
      log.push(
        `POST ${new URL(api.base).pathname} ${label} → ${answer.status}${failed ? " (errors)" : ""}${sends > 1 ? ` [${sends} sends]` : ""} (${Date.now() - started}ms)${waitNoteOf(waited)}`,
      );
      return { reply: { content: [{ type: "text" as const, text: answerText(api, label, answer, keepIn) }], isError: failed }, body: answer.text };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.push(`POST ${label} → error: ${message}`);
      return { reply: { content: [{ type: "text" as const, text: `Request failed: ${message}` }], isError: true } };
    }
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK types its own list this way
  const tools: { def: SdkMcpToolDefinition<any>; name: string; method: string }[] = [];
  const ops = gql.operations ?? [];

  if (gql.listed) {
    for (const op of ops) {
      const shape: Record<string, z.ZodTypeAny> = {};
      for (const v of op.variables) shape[v.name] = variableSchema(v);
      const doc = op.document.length > DOC_IN_DESCRIPTION ? `${op.document.slice(0, DOC_IN_DESCRIPTION)}\n…` : op.document;
      const name = typedToolName(api.name, op.name);
      const description =
        `${op.description || `The ${op.name} ${op.kind}`} — a GraphQL ${op.kind} on the ${api.name} API. ${auth}` +
        rateSentence(api) + `\n\nIt sends:\n${doc}`;
      tools.push({
        name,
        // A query reads; a mutation the file listed writes (browser-pod.ts reads this).
        method: op.kind === "query" ? "GET" : "POST",
        def: tool(name, description, shape, async (args) => {
          const variables: Record<string, unknown> = {};
          for (const v of op.variables) {
            const value = (args as Record<string, unknown>)[v.name];
            if (value !== undefined) variables[v.name] = value;
          }
          return call(op.name, { document: op.document, operationName: op.name, variables });
        }),
      });
    }
    const listedNames = ops.slice(0, PROMPT_LIST_CAP).map((op) => `  - \`${typedToolName(api.name, op.name)}\` — ${op.description || `${op.kind} ${op.name}`}`);
    const more = ops.length > PROMPT_LIST_CAP ? [`  - …and ${ops.length - PROMPT_LIST_CAP} more`] : [];
    const promptLines = ops.length
      ? [
          `- **${api.name}** — ${api.description} GraphQL at \`${api.base}\`. ${ops.length} operation${ops.length === 1 ? "" : "s"}, ` +
            `each its own tool; nothing else on this API is reachable. Credentials are injected for you.`,
          ...listedNames,
          ...more,
          ...(api.guide ? [`  How to use it (from its tool.md):\n${api.guide}`] : []),
        ]
      : [
          `- **${api.name}** — unavailable this run: its \`operations:\` list resolved no operations, ` +
            `so no tool is exposed. Report it as blocked; do not reach this API another way.`,
        ];
    return { tools, promptLines };
  }

  const queryName = typedToolName(api.name, "query");
  const schemaName = typedToolName(api.name, "schema");
  const readOnly = !gql.mutations;
  tools.push({
    name: queryName,
    method: readOnly ? "GET" : "POST",
    def: tool(
      queryName,
      `Send a GraphQL document to the ${api.name} API. ${api.description} ` +
        (readOnly ? "Read-only: a document holding a mutation is refused before it is sent. " : "Queries and mutations. ") +
        `Read the schema with \`${schemaName}\` first if you do not know it. ${auth}` +
        rateSentence(api) +
        (api.guide ? `\n\nHow to use it (from its tool.md):\n${api.guide}` : ""),
      {
        query: z.string().describe("The GraphQL document"),
        variables: z.record(z.string(), z.unknown()).optional().describe("Variables, by name"),
        operationName: z.string().optional().describe("Which operation to run, when the document holds more than one"),
      },
      async (args) => {
        const refused = checkQueryDocument(args.query, gql.mutations);
        if (refused) {
          log.push(`POST query → refused: ${refused}`);
          return { content: [{ type: "text" as const, text: `Refused: ${refused}` }], isError: true };
        }
        return call("query", { document: args.query, operationName: args.operationName, variables: args.variables });
      },
    ),
  });
  // One introspection per step: the schema does not move under a step.
  let introspected: string | null = null;
  tools.push({
    name: schemaName,
    method: "GET",
    def: tool(
      schemaName,
      `The ${api.name} GraphQL API's schema, read by introspection and given as SDL. ` +
        `Name a \`type\` for that type alone; a large schema is kept in a file you can read in parts.`,
      { type: z.string().optional().describe("One type's name, e.g. Repository") },
      async (args) => {
        if (introspected === null) {
          const got = await exchange("schema", { document: introspectionQuery(), operationName: "IntrospectionQuery" });
          if (got.reply.isError || got.body === undefined) return got.reply;
          introspected = got.body;
        }
        const read = schemaText(introspected, args.type);
        if (!read) {
          introspected = null;
          return { content: [{ type: "text" as const, text: "The answer was not an introspection result — the server may have introspection turned off." }], isError: true };
        }
        if ("error" in read) return { content: [{ type: "text" as const, text: read.error }], isError: true };
        return { content: [{ type: "text" as const, text: previewOrKeep(read.sdl, keepIn, `${api.name}-schema`) }], isError: false };
      },
    ),
  });
  return {
    tools,
    promptLines: [
      `- **${api.name}** — ${api.description} GraphQL at \`${api.base}\`: \`${queryName}\` sends a document` +
        (readOnly ? " (queries only — the tool file does not allow mutations)" : " (queries and mutations)") +
        `, \`${schemaName}\` reads the schema. Credentials are injected for you.` +
        (api.rate ? ` Rate limit ${api.rate.count}/${Math.round(api.rate.count / api.rate.perSec)}s — over it, calls wait.` : ""),
    ],
  };
}

export function buildApiTools(
  tenant: string,
  apis: ApiSpec[],
  workspace?: string,
  // The runner container passes this: secrets were resolved before the specs
  // crossed the boundary, and there is no vault in there to ask.
  resolved?: { env: Record<string, string | undefined>; missing: string[] },
  /** Where a body too long to send whole is kept and previewed, when the
   *  agent can read it back (tool-output.ts). Without it, the old 20k cut. */
  keepIn?: KeepIn,
): ApiToolResult {
  if (apis.length === 0) {
    return { server: null, toolNames: [], owners: {}, methods: {}, missingSecrets: [], promptLines: [], drainLog: () => [], close: () => {} };
  }

  const neededSecrets = [...new Set(apis.flatMap(secretsUsedByApi))];
  const { env, missing } = resolved
    ? {
        env: Object.fromEntries(
          Object.entries(resolved.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
        missing: resolved.missing,
      }
    : resolveSecrets(tenant, neededSecrets, workspace);
  // Read from the vault here: made live per call in its account's scope.
  const scope: VaultScope = !resolved && tenant ? { tenant, ...(workspace ? { workspace } : {}) } : null;
  const log: string[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK types its own list this way
  const tools: SdkMcpToolDefinition<any>[] = [];
  const toolNames: string[] = [];
  const owners: Record<string, string> = {};
  const methods: Record<string, string> = {};
  // One door for every tool of the step: a name another tool already has
  // (crm's admin_list and crm_admin's list are both crm_admin_list) is left
  // out and said, never registered twice — the SDK refuses the whole server
  // then — nor counted under the wrong owner (FOL-680, Codex r3/r4).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK types its own list this way
  const register = (name: string, def: SdkMcpToolDefinition<any>, owner: string, method?: string): boolean => {
    const sdkName = `mcp__foldrun_apis__${name}`;
    if (owners[sdkName] !== undefined) {
      log.push(`${owner}: ${name} is already a tool of ${owners[sdkName]} — left out`);
      return false;
    }
    tools.push(def);
    toolNames.push(sdkName);
    owners[sdkName] = owner;
    if (method) methods[sdkName] = method;
    return true;
  };
  /** A tool's prompt lines without the tools it lost, and a line saying so. */
  const withoutLost = (lines: string[], lost: string[], owner: string): string[] =>
    lost.length
      ? [...lines.filter((l) => !lost.some((n) => l.includes(`\`${n}\``))), `  - ${lost.map((n) => `\`${n}\``).join(", ")} of ${owner} ${lost.length === 1 ? "is" : "are"} not offered: another tool has that name`]
      : lines;
  const promptLines: string[] = [];
  const closers: (() => void)[] = [];
  const testSetters: ((on: boolean) => void)[] = [];

  for (const api of apis) {
    // One bucket per API per step: the limit is the vendor's, the scope is
    // this process. Two steps on two workers each get their own.
    const bucket = api.rate ? new TokenBucket(api.rate.count, api.rate.perSec) : null;
    const ops = api.resolvedOperations ?? [];
    // An explicit `operations:` list means "only these": no escape hatch,
    // ever. It fails closed. If the document did not load, or yielded none of
    // the listed operations, the API gets no tools this run rather than the
    // generic one: an allowlist that opens when a vendor renames an
    // operation or a URL moves is not an allowlist.
    const allowlisted = !!api.operations?.length;
    const withGeneric = !allowlisted;
    if (allowlisted && !ops.length) {
      promptLines.push(
        `- **${api.name}** — unavailable this run: its \`operations:\` allowlist resolved no operations, ` +
          `so no tool is exposed. Report it as blocked; do not reach this API another way.`,
      );
      continue;
    }

    // A base still holding `${FOLDRUN_API_URL}` was not filled: this install
    // has no public address configured (a laptop, usually). Say so rather
    // than hand the model a URL that cannot resolve.
    if (/\$\{[A-Z_]+\}/.test(api.base)) {
      promptLines.push(
        `- **${api.name}** — unavailable this run: its base \`${api.websocket ? shownAddress(api.base) : api.base}\` names a variable this ` +
          `install does not set (FOLDRUN_API_URL or FOLDRUN_PUBLIC_URL). Report it as blocked.`,
      );
      continue;
    }

    // `transport: websocket`: one socket for the step, a send and a read.
    if (api.websocket?.refused) {
      promptLines.push(`- **${api.name}** — unavailable this run: ${api.websocket.refused}. Report it as blocked; do not reach it another way.`);
      continue;
    }
    if (api.websocket) {
      const built = websocketTools(
        api as ApiSpec & { websocket: WebsocketSpec },
        env,
        () => (bucket ? bucket.take() : Promise.resolve(0)),
        log,
        { send: typedToolName(api.name, "send"), read: typedToolName(api.name, "read") },
        keepIn,
        scope,
      );
      closers.push(built.close);
      testSetters.push(built.setTestRun);
      // Its send and read go together, through the step's one name check
      // (FOL-680): a taken name leaves the whole tool out, said once.
      const taken = built.tools.filter((t) => owners[`mcp__foldrun_apis__${t.name}`] !== undefined);
      if (taken.length) {
        log.push(`${api.name}: ${taken.map((t) => t.name).join(", ")} already a tool of this agent — ${api.name} left out`);
        promptLines.push(`- **${api.name}** — not offered: ${taken.map((t) => `\`${t.name}\``).join(", ")} ${taken.length === 1 ? "is" : "are"} already another tool's name`);
        continue;
      }
      for (const t of built.tools) register(t.name, t.def, api.name, t.method);
      promptLines.push(...built.promptLines);
      continue;
    }

    // `transport: grpc` (FOL-680): HTTP/2, its own wire and tool shapes; the
    // rate bucket, secrets, keep-in and tool names are the HTTP tools' own.
    if (api.grpc) {
      const built = grpcTools(
        {
          api,
          grpc: api.grpc,
          env,
          live: () => materializeCurrent(env, scope),
          take: (deadline) => (bucket ? bucket.take(deadline) : Promise.resolve(0)),
          log,
          rateSentence: rateSentence(api),
          toolName: (m) => typedToolName(api.name, m),
          keep: (text, label) => previewOrKeep(text, keepIn, label),
          // On a host the vault's values are filled here: each bound one
          // goes only to its sites (in a sandbox the proxy holds that rule).
          ...(scope ? { bound: secretSites(scope.tenant, secretsUsedByApi(api), scope.workspace) } : {}),
        },
        z,
        tool,
      );
      // Its tools refer to each other (a list tool names its call tool) and
      // its prompt lines describe them together: one taken name, and none of
      // this API's tools is offered, said once (Codex r5).
      const taken = built.tools.filter((t) => owners[`mcp__foldrun_apis__${t.name}`] !== undefined || built.tools.filter((u) => u.name === t.name).length > 1);
      if (taken.length) {
        log.push(`${api.name}: ${taken.map((t) => t.name).join(", ")} already a tool of this agent — ${api.name} left out`);
        promptLines.push(`- **${api.name}** — not offered: ${taken.map((t) => `\`${t.name}\``).join(", ")} ${taken.length === 1 ? "is" : "are"} already another tool's name`);
        continue;
      }
      for (const t of built.tools) register(t.name, t.def, api.name, t.method);
      promptLines.push(...built.promptLines);
      continue;
    }

    // `transport: graphql`: one endpoint, its own tool shapes.
    if (api.graphql) {
      const built = graphqlTools(api as ApiSpec & { graphql: GraphqlSpec }, env, bucket, log, keepIn, scope);
      // Its tools refer to each other (a list tool names its call tool) and
      // its prompt lines describe them together: one taken name, and none of
      // this API's tools is offered, said once (Codex r5).
      const taken = built.tools.filter((t) => owners[`mcp__foldrun_apis__${t.name}`] !== undefined || built.tools.filter((u) => u.name === t.name).length > 1);
      if (taken.length) {
        log.push(`${api.name}: ${taken.map((t) => t.name).join(", ")} already a tool of this agent — ${api.name} left out`);
        promptLines.push(`- **${api.name}** — not offered: ${taken.map((t) => `\`${t.name}\``).join(", ")} ${taken.length === 1 ? "is" : "are"} already another tool's name`);
        continue;
      }
      for (const t of built.tools) register(t.name, t.def, api.name, t.method);
      promptLines.push(...built.promptLines);
      continue;
    }

    const accepted = ops.filter((op) => register(typedToolName(api.name, op.id), typedTool(api, op, env, bucket, log, keepIn, scope), api.name, String(op.method ?? "").toUpperCase()));
    const lostOps = ops.filter((op) => !accepted.includes(op)).map((op) => typedToolName(api.name, op.id));
    const genericOk = withGeneric && register(`call_${api.name}`, genericTool(api, env, bucket, log, keepIn, scope), api.name);
    const lost = [...lostOps, ...(withGeneric && !genericOk ? [`call_${api.name}`] : [])];

    const rateLine = api.rate ? ` Rate limit ${api.rate.count}/${Math.round(api.rate.count / api.rate.perSec)}s — over it, calls wait.` : "";
    if (ops.length) {
      const listed = accepted.slice(0, PROMPT_LIST_CAP).map((op) => `  - \`${typedToolName(api.name, op.id)}\` — ${op.summary}`);
      const more = accepted.length > PROMPT_LIST_CAP ? [`  - …and ${accepted.length - PROMPT_LIST_CAP} more`] : [];
      promptLines.push(
        `- **${api.name}** — ${api.description} Base URL \`${api.base}\`. ` +
          `${accepted.length} typed tool${accepted.length === 1 ? "" : "s"}` +
          (genericOk ? `, plus \`call_${api.name}\` for anything they do not cover` : "") +
          `. Credentials are injected for you.${rateLine}`,
        ...listed,
        ...more,
        // Typed-only (an `operations:` allowlist) has no generic tool whose
        // description could carry the guide, so it rides here.
        ...(!withGeneric && api.guide ? [`  How to use it (from its tool.md):\n${api.guide}`] : []),
        ...withoutLost([], lost, api.name),
      );
    } else if (genericOk) {
      promptLines.push(
        `- **${api.name}** — call with the \`call_${api.name}\` tool. ${api.description} ` +
          `Base URL \`${api.base}\`; allowed methods ${api.methods.join(", ")}. Credentials are injected for you.${rateLine}`,
      );
    } else {
      promptLines.push(`- **${api.name}** — not offered: another tool has the name \`call_${api.name}\``);
    }
  }

  const serverForStep = (alwaysLoad: boolean) => createSdkMcpServer({
    name: "foldrun_apis", version: "1.0.0", tools, ...(alwaysLoad ? { alwaysLoad: true } : {}),
  });
  let server: ReturnType<typeof createSdkMcpServer> | undefined;
  const close = () => {
    for (const c of closers) c();
  };

  return {
    get server() { return server ??= serverForStep(false); },
    serverForStep,
    toolNames,
    owners,
    methods,
    missingSecrets: missing,
    promptLines,
    drainLog: () => {
      close();
      return log.splice(0, log.length);
    },
    close,
    setTestRun: (on: boolean) => {
      for (const f of testSetters) f(on);
    },
  };
}
