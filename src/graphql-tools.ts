// GraphQL as a tool (`transport: graphql`, FOL-679).
//
//   ---
//   transport: graphql
//   name: github
//   url: https://api.github.com/graphql
//   headers:
//     Authorization: Bearer ${GITHUB_TOKEN}
//   operations: [issues.graphql]     # or inline documents; absent: one generic query tool
//   ---
//
// A GraphQL tool is an HTTP API with one endpoint, so it rides the same
// ApiSpec the `apis:` path uses: the same `${SECRET}` resolution, the same
// egress grant for the endpoint's host (a bound secret never enters the
// sandbox), the same `rate:`, `timeout:` and `limits:` key (the tool's name),
// the same crossing into a run container as plain JSON. What differs is how
// a call becomes a request, and that is this file:
//
//   graphqlFromTool   — the tool file's own fields, as written (store.ts)
//   resolveGraphql    — pure: documents in, named operations out (one typed
//                       tool each), with a sentence for anything that cannot be
//   attachGraphql     — resolveGraphql for a list of ApiSpecs, host-side
//   checkQueryDocument — the generic tool's guard: a mutation is refused
//                       unless the file says `mutations: true`
//   graphqlExchange   — one call: body, persisted query (APQ), the answer
//
// graphql-js is loaded on first use (createRequire), never at import: a
// process that holds no GraphQL tool does not pay for the parser.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { readPlainText } from "./safe-open.ts";
import { toolSort } from "./tool-sort.ts";
import type * as GraphQL from "graphql";

/** One variable of an operation: what the typed tool takes as an argument. */
export interface GraphqlVariable {
  name: string;
  /** The type as written, `[String!]!`. */
  type: string;
  /** Non-null with no default: the call must give it. */
  required: boolean;
}

/** A named query or mutation, ready to send. Plain JSON: it crosses into
 *  the run container as a value. */
export interface GraphqlOperation {
  name: string;
  kind: "query" | "mutation";
  /** What is sent: the operation and the fragments it uses, printed. */
  document: string;
  /** The operation's own description (`"""…""" query x`), or "". */
  description: string;
  variables: GraphqlVariable[];
}

/** A document as the tool file gave it: inline text, or a file beside it. */
export interface GraphqlDocument {
  /** `inline #1`, or the file name as written. */
  from: string;
  text?: string;
  /** Why the text could not be had (a file missing, outside the tool's folder). */
  error?: string;
}

export interface GraphqlSpec {
  documents: GraphqlDocument[];
  /** `operations:` was written (even empty): only its operations, no
   *  generic tool. It fails closed, like an `openapi:` allowlist. */
  listed: boolean;
  /** The generic query tool may send a mutation. Default false. */
  mutations: boolean;
  /** `persisted: apq` — Automatic Persisted Queries: the hash first, the
   *  document only when the server asks for it. */
  persisted?: "apq";
  /** Filled by attachGraphql before the step is assembled. */
  operations?: GraphqlOperation[];
  /** What resolveGraphql could not turn into an operation, by document. */
  problems?: string[];
}

/** The most operations one tool turns into tools (as openapi.ts's cap). */
export const MAX_GRAPHQL_OPERATIONS = 60;
/** The most one `.graphql` file may be, read. */
export const MAX_GRAPHQL_FILE_BYTES = 1024 * 1024;

const req = createRequire(import.meta.url);
let lib: typeof GraphQL | null = null;
/** graphql-js, loaded the first time a GraphQL tool needs it. */
export function graphqlLib(): typeof GraphQL {
  lib ??= req("graphql") as typeof GraphQL;
  return lib;
}

/** A string in `operations:` that names a file rather than holding a document. */
export function isGraphqlFileRef(s: string): boolean {
  return /^[^\s{}()]+\.(graphql|gql)$/i.test(s.trim());
}

/**
 * A `.graphql` file named by a tool, read from the folder the tool file sits
 * in and never outside it (no absolute path, no `..`, no link that leaves).
 */
export function graphqlFileReader(dir: string): (rel: string) => { text: string } | { error: string } {
  return (rel) => {
    const name = rel.trim();
    if (path.isAbsolute(name) || name.split(/[\\/]/).includes("..")) {
      return { error: `${name}: a file beside the tool file, not a path outside its folder` };
    }
    try {
      const root = fs.realpathSync(dir);
      const real = fs.realpathSync(path.join(dir, name));
      if (real !== root && !real.startsWith(root + path.sep)) return { error: `${name} leaves the tool's folder` };
      // Read from the checked descriptor (safe-open.ts): a file swapped for a
      // link or a FIFO after the realpath above is refused, not followed or
      // waited on, and the size cap is on the open file (Codex r1).
      return { text: readPlainText(real, { root, maxBytes: MAX_GRAPHQL_FILE_BYTES }) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EUNSAFEFILE") return { error: `${name}: ${(err as Error).message.replace(/^[^:]*: /, "")}` };
      return { error: code === "ENOENT" ? `${name}: no such file beside the tool` : `${name}: ${(err as Error).message}` };
    }
  };
}

/**
 * The same rule as graphqlFileReader over files held in memory (a deploy's,
 * a check's): a `.graphql` file beside the tool file at `toolPath`, never a
 * path outside its folder.
 */
export function graphqlListReader(
  files: readonly { path: string; content: string }[],
  toolPath: string,
  inventory?: ReadonlySet<string>,
): (rel: string) => { text: string } | { error: string } {
  const dir = path.posix.dirname(toolPath);
  return (rel) => {
    const name = rel.trim();
    if (name.startsWith("/") || path.win32.isAbsolute(name) || name.split(/[\\/]/).includes("..")) {
      return { error: `${name}: a file beside the tool file, not a path outside its folder` };
    }
    const want = path.posix.normalize(`${dir}/${name.replace(/\\/g, "/")}`);
    const file = files.find((f) => f.path === want);
    if (!file && inventory?.has(want)) return { error: `${name} exists but its contents were not checked` };
    if (!file) return { error: `${name}: no such file beside the tool` };
    if (Buffer.byteLength(file.content) > MAX_GRAPHQL_FILE_BYTES) return { error: `${name} is larger than ${MAX_GRAPHQL_FILE_BYTES / 1024 / 1024} MiB` };
    return { text: file.content };
  };
}

/** Is this tool file's frontmatter a GraphQL tool (url: with operations:,
 *  mutations: or persisted:, or an old `transport: graphql`)? Read by toolSort. */
export function isGraphqlTool(data: Record<string, unknown>): boolean {
  return toolSort(data)?.protocol === "graphql";
}

/**
 * What `foldrun check` says about a GraphQL tool file (config/graphql-operations):
 * no `url:`, a document that does not parse or a file that is not there, an
 * operation that cannot be a tool, a list that leaves the tool with none.
 * Each a sentence; none of them stops a deploy (the runtime says the same,
 * and the tool fails closed).
 */
export function graphqlToolProblems(
  data: Record<string, unknown>,
  readFile?: (rel: string) => { text: string } | { error: string },
): string[] {
  const out: string[] = [];
  if (typeof data.url !== "string" || !data.url.trim()) out.push("transport: graphql needs url: — the endpoint every operation is sent to");
  const spec = graphqlFromTool(data, readFile);
  const { operations, problems } = resolveGraphql(spec);
  out.push(...problems);
  if (spec.listed && !operations.length) {
    out.push("its operations: list resolves no operation, so the tool gives an agent nothing — list a named query (inline or a .graphql file), or remove operations: for the generic query tool");
  }
  return out;
}

/**
 * The GraphQL half of a `transport: graphql` tool file: its documents as
 * written (files read through `readFile` when the caller has the folder),
 * and the switches. Never parses a document; resolveGraphql does.
 */
export function graphqlFromTool(
  data: Record<string, unknown>,
  readFile?: (rel: string) => { text: string } | { error: string },
): GraphqlSpec {
  const raw = data.operations;
  // The key written at all — even `operations:` with nothing after it, which
  // YAML reads as null — is a list: only its operations, no generic tool. An
  // allowlist that opened up because its value went missing is not one.
  const listed = Object.prototype.hasOwnProperty.call(data, "operations");
  const items = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const documents: GraphqlDocument[] = [];
  let inline = 0;
  for (const item of items) {
    if (typeof item !== "string" || !item.trim()) {
      documents.push({ from: `operations entry ${documents.length + 1}`, error: "is not a document or a .graphql file name" });
      continue;
    }
    if (isGraphqlFileRef(item)) {
      const name = item.trim();
      if (!readFile) {
        documents.push({ from: name, error: `${name}: not read here` });
        continue;
      }
      const got = readFile(name);
      documents.push("text" in got ? { from: name, text: got.text } : { from: name, error: got.error });
      continue;
    }
    documents.push({ from: `inline #${++inline}`, text: item });
  }
  const persisted = typeof data.persisted === "string" && data.persisted.trim().toLowerCase() === "apq" ? "apq" as const : undefined;
  return {
    documents,
    listed,
    mutations: data.mutations === true,
    ...(persisted ? { persisted } : {}),
  };
}

/** Every fragment an operation reaches, its own and theirs. */
function fragmentsUsed(
  G: typeof GraphQL,
  start: GraphQL.ASTNode,
  all: Map<string, GraphQL.FragmentDefinitionNode>,
): { used: GraphQL.FragmentDefinitionNode[]; missing: string[] } {
  const seen = new Set<string>();
  const missing: string[] = [];
  const queue: GraphQL.ASTNode[] = [start];
  while (queue.length) {
    const node = queue.shift()!;
    G.visit(node, {
      FragmentSpread(spread) {
        const name = spread.name.value;
        if (seen.has(name)) return;
        seen.add(name);
        const def = all.get(name);
        if (def) queue.push(def);
        else missing.push(name);
      },
    });
  }
  return { used: [...seen].map((n) => all.get(n)).filter((d): d is GraphQL.FragmentDefinitionNode => !!d), missing };
}

/**
 * Documents → named operations. Pure, apart from loading graphql-js.
 *
 * Each named query or mutation becomes one operation, sent as itself plus
 * the fragments it uses. An operation with no name cannot be a tool; a
 * subscription waits for streams (I4); a name used twice keeps its first.
 * Each is a sentence in `problems`, and the rest still resolve.
 */
export function resolveGraphql(spec: GraphqlSpec): { operations: GraphqlOperation[]; problems: string[] } {
  const operations: GraphqlOperation[] = [];
  const problems: string[] = [];
  if (!spec.documents.length) return { operations, problems };
  const G = graphqlLib();
  const names = new Set<string>();
  for (const doc of spec.documents) {
    if (doc.error || doc.text === undefined) {
      problems.push(`${doc.from}: ${(doc.error ?? "no text").replace(`${doc.from}: `, "")}`);
      continue;
    }
    let parsed: GraphQL.DocumentNode;
    try {
      parsed = G.parse(doc.text);
    } catch (err) {
      problems.push(`${doc.from}: ${(err as Error).message.split("\n")[0]}`);
      continue;
    }
    const fragments = new Map<string, GraphQL.FragmentDefinitionNode>();
    for (const def of parsed.definitions) {
      if (def.kind === G.Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
    }
    let found = 0;
    for (const def of parsed.definitions) {
      if (def.kind !== G.Kind.OPERATION_DEFINITION) continue;
      found++;
      const name = def.name?.value;
      if (!name) {
        problems.push(`${doc.from}: an operation needs a name to become a tool (\`query listIssues { … }\`)`);
        continue;
      }
      if (def.operation === "subscription") {
        problems.push(`${doc.from}: ${name} is a subscription — not offered yet (it needs a stream)`);
        continue;
      }
      if (names.has(name)) {
        problems.push(`${doc.from}: ${name} is named twice — the first is kept`);
        continue;
      }
      const { used, missing } = fragmentsUsed(G, def, fragments);
      if (missing.length) {
        problems.push(`${doc.from}: ${name} uses fragment${missing.length === 1 ? "" : "s"} ${missing.join(", ")}, not in the same document`);
        continue;
      }
      if (operations.length >= MAX_GRAPHQL_OPERATIONS) {
        problems.push(`${doc.from}: ${name} is past the first ${MAX_GRAPHQL_OPERATIONS} operations — left out`);
        continue;
      }
      names.add(name);
      // Sent without descriptions: `"""…""" query x` is newer GraphQL than
      // most servers read (graphql-js 16, graphql-ruby, …), and the
      // description is for the tool, not the server.
      const bare = <T extends GraphQL.DefinitionNode>(d: T): T => ({ ...d, description: undefined });
      const own: GraphQL.DocumentNode = { kind: G.Kind.DOCUMENT, definitions: [bare(def), ...used.map(bare)] };
      operations.push({
        name,
        kind: def.operation === "mutation" ? "mutation" : "query",
        document: G.print(own),
        description: def.description?.value.trim() ?? "",
        variables: (def.variableDefinitions ?? []).map((v) => ({
          name: v.variable.name.value,
          type: G.print(v.type),
          required: v.type.kind === G.Kind.NON_NULL_TYPE && !v.defaultValue,
        })),
      });
    }
    if (!found) problems.push(`${doc.from}: holds no query or mutation`);
  }
  return { operations, problems };
}

/**
 * Resolve every GraphQL spec's documents into `graphql.operations`. A spec
 * whose list resolves nothing keeps `operations: []` and gets no tools this
 * run (fails closed); the reasons land in the warnings, named by tool.
 */
export function attachGraphql<T extends { name: string; graphql?: GraphqlSpec }>(specs: T[]): { specs: T[]; warnings: string[] } {
  const warnings: string[] = [];
  const out = specs.map((spec) => {
    if (!spec.graphql) return spec;
    const { operations, problems } = resolveGraphql(spec.graphql);
    for (const p of problems) warnings.push(`graphql ${spec.name}: ${p}`);
    if (spec.graphql.listed && !operations.length) {
      warnings.push(`graphql ${spec.name}: its operations: list resolved no operations, so it has no tools this run`);
    }
    return { ...spec, graphql: { ...spec.graphql, operations, problems } };
  });
  return { specs: out, warnings };
}

/**
 * The generic query tool's guard, before anything is sent: the document must
 * parse, hold at least one operation, no subscription, and — unless the tool
 * file says `mutations: true` — no mutation anywhere in it. Any mutation,
 * not only the one `operationName` picks: what the server runs is the
 * server's choice once the text has left.
 */
export function checkQueryDocument(text: string, mutations: boolean): string | null {
  const G = graphqlLib();
  let parsed: GraphQL.DocumentNode;
  try {
    parsed = G.parse(text);
  } catch (err) {
    return `the document does not parse: ${(err as Error).message.split("\n")[0]} — nothing was sent`;
  }
  const ops = parsed.definitions.filter((d): d is GraphQL.OperationDefinitionNode => d.kind === G.Kind.OPERATION_DEFINITION);
  if (!ops.length) return "the document holds no operation (a query, or `{ … }`) — nothing was sent";
  if (ops.some((o) => o.operation === "subscription")) return "subscriptions are not offered (they need a stream) — nothing was sent";
  if (!mutations && ops.some((o) => o.operation === "mutation")) {
    return "this tool is read-only (its tool file does not say `mutations: true`), and the document holds a mutation — nothing was sent";
  }
  return null;
}

/** The introspection query the schema tool sends. */
export function introspectionQuery(): string {
  return graphqlLib().getIntrospectionQuery({ descriptions: true });
}

/** An introspection answer as SDL, whole or one type; null when it is not one. */
export function schemaText(body: string, type?: string): { sdl: string } | { error: string } | null {
  let data: unknown;
  try {
    data = (JSON.parse(body) as { data?: unknown }).data;
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || !("__schema" in data)) return null;
  const G = graphqlLib();
  try {
    const schema = G.buildClientSchema(data as GraphQL.IntrospectionQuery, { assumeValid: true });
    if (!type) return { sdl: G.printSchema(schema) };
    const named = schema.getType(type.trim());
    return named ? { sdl: G.printType(named) } : { error: `no type "${type}" in the schema` };
  } catch (err) {
    return { error: `the introspection answer could not be read as a schema: ${(err as Error).message}` };
  }
}

/** The named type under a variable's list and non-null marks. */
const baseType = (type: string) => type.replace(/[[\]!\s]/g, "");
const isList = (type: string) => type.trim().replace(/!$/, "").startsWith("[");

/** A variable typed from the command line or a form (always a string), read
 *  as its GraphQL type would have it: numbers, booleans, JSON for lists and
 *  input objects. A value that does not read stays the string it was. */
export function coerceVariable(type: string, value: string): unknown {
  const base = baseType(type);
  if (!isList(type)) {
    if (base === "Int" && /^-?\d+$/.test(value.trim())) return Number(value);
    if (base === "Float" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
    if (base === "Boolean" && /^(true|false)$/i.test(value.trim())) return value.trim().toLowerCase() === "true";
    if (base === "String" || base === "ID") return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** What one HTTP exchange answered. */
export interface SentAnswer {
  status: number;
  statusText: string;
  ok: boolean;
  text: string;
}

/** The headers every GraphQL call carries (GraphQL over HTTP). */
export const GRAPHQL_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  accept: "application/graphql-response+json, application/json;q=0.9",
};

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

/** The server's errors, read off a JSON answer. */
function errorsOf(text: string): { message: string; code?: string }[] {
  try {
    const body = JSON.parse(text) as { errors?: unknown };
    if (!Array.isArray(body.errors)) return [];
    return body.errors.map((e) => {
      const o = (e && typeof e === "object" ? e : {}) as { message?: unknown; extensions?: { code?: unknown } };
      return { message: String(o.message ?? ""), ...(typeof o.extensions?.code === "string" ? { code: o.extensions.code } : {}) };
    });
  } catch {
    return [];
  }
}

/** True when the answer carries errors and no data: the call failed, even
 *  under a 200 (a plain application/json server answers that way). */
export function failedAnswer(text: string): boolean {
  try {
    const body = JSON.parse(text) as { data?: unknown; errors?: unknown };
    return Array.isArray(body.errors) && body.errors.length > 0 && (body.data === undefined || body.data === null);
  } catch {
    return false;
  }
}

/** Why a body is not a GraphQL answer at all (a login page, a proxy's error,
 *  JSON with neither data nor errors), or null when it is one. */
export function notGraphqlAnswer(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return "the answer is not JSON — is url: the GraphQL endpoint?";
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || !("data" in body || "errors" in body)) {
    return "the answer is JSON but not a GraphQL answer (no data, no errors)";
  }
  // GraphQL over HTTP: data is an object or null; errors, when there, a
  // non-empty list; an answer without data carries errors.
  const { data, errors } = body as { data?: unknown; errors?: unknown };
  const dataOk = data === undefined || data === null || (typeof data === "object" && !Array.isArray(data));
  const errorsOk = errors === undefined || (Array.isArray(errors) && errors.length > 0);
  if (!dataOk || !errorsOk || ((data === undefined || data === null) && errors === undefined)) {
    return "the answer is JSON but not a GraphQL answer (data must be an object, errors a non-empty list)";
  }
  return null;
}

/** The first error a GraphQL answer carries, for a one-line summary. */
export function firstError(text: string): string | null {
  return errorsOf(text)[0]?.message || null;
}

// Only an answer with no `data` key at all is the handshake: data beside it,
// even `data: null` (a non-null error that reached the root after a write),
// means the operation ran, and sending it again would run a mutation twice.
function noDataKey(text: string): boolean {
  try {
    const body = JSON.parse(text) as unknown;
    return !!body && typeof body === "object" && !Array.isArray(body) && !("data" in body);
  } catch {
    return false;
  }
}
const notFound = (text: string) =>
  noDataKey(text) &&
  errorsOf(text).some((e) => e.message === "PersistedQueryNotFound" || e.code === "PERSISTED_QUERY_NOT_FOUND");
const notSupported = (text: string) =>
  noDataKey(text) &&
  errorsOf(text).some((e) => e.message === "PersistedQueryNotSupported" || e.code === "PERSISTED_QUERY_NOT_SUPPORTED");

/**
 * One GraphQL call over `send` (which owns the endpoint, the secrets, the
 * proxy, the timeout and the log). With `persisted: "apq"` the hash goes
 * first and the document follows only when the server says it has not got
 * it (Apollo's Automatic Persisted Queries); a server that does not support
 * them is asked plainly, and `noApq` remembers that for the rest of the step.
 */
export async function graphqlExchange(
  send: (body: string) => Promise<SentAnswer>,
  call: { document: string; operationName?: string; variables?: Record<string, unknown> },
  persisted?: "apq",
  memo?: { noApq?: boolean },
): Promise<SentAnswer> {
  const base = {
    ...(call.operationName ? { operationName: call.operationName } : {}),
    ...(call.variables && Object.keys(call.variables).length ? { variables: call.variables } : {}),
  };
  if (persisted === "apq" && !memo?.noApq) {
    const extensions = { persistedQuery: { version: 1, sha256Hash: sha256(call.document) } };
    const first = await send(JSON.stringify({ ...base, extensions }));
    if (notSupported(first.text)) {
      if (memo) memo.noApq = true;
      return send(JSON.stringify({ query: call.document, ...base }));
    }
    if (!notFound(first.text)) return first;
    return send(JSON.stringify({ query: call.document, ...base, extensions }));
  }
  return send(JSON.stringify({ query: call.document, ...base }));
}
