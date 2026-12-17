// GraphQL as a tool (`transport: graphql`, FOL-679).
//
// The parse (pure: documents → named operations), the tool file read
// (transport, files beside it, never outside), the generic tool's read-only
// guard, the check rule, and the built tools against a real GraphQL server
// spun up here (graphql-js + graphql-http): typed operations with their
// variables as arguments, the secret in the header, the schema by
// introspection, the persisted-query handshake, the limit key, and the Test
// button's answer.
//
//   node --test tests/graphql-tools.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildSchema } from "graphql";
import { createHandler } from "graphql-http";

import {
  attachGraphql,
  checkQueryDocument,
  coerceVariable,
  graphqlExchange,
  graphqlFileReader,
  graphqlFromTool,
  graphqlListReader,
  graphqlToolProblems,
  resolveGraphql,
  schemaText,
  introspectionQuery,
  notGraphqlAnswer,
} from "../src/graphql-tools.ts";
import { parseToolDef, type ApiSpec } from "../src/store.ts";
import { buildApiTools } from "../src/api-tools.ts";
import { limitKeysFor, readLimits } from "../src/limits.ts";
import { scanFiles } from "../src/scan.ts";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";
import { testTool } from "../src/tool-test.ts";
import { workspaceTools } from "../src/store.ts";

const ISSUES = `
"""List a repository's open issues."""
query listIssues($owner: String!, $first: Int = 10, $labels: [String!]) {
  repo(owner: $owner) { issues(first: $first, labels: $labels) { ...IssueBits } }
}
fragment IssueBits on Issue { id title }
fragment Unused on Issue { id }
mutation closeIssue($id: ID!) { closeIssue(id: $id) { id closed } }
`;

// ---- the parse ------------------------------------------------------------

test("resolveGraphql: each named operation with the fragments it uses, typed variables", () => {
  const { operations, problems } = resolveGraphql(graphqlFromTool({ operations: [ISSUES] }));
  assert.deepEqual(problems, []);
  assert.deepEqual(operations.map((o) => [o.name, o.kind]), [["listIssues", "query"], ["closeIssue", "mutation"]]);
  const list = operations[0];
  assert.equal(list.description, "List a repository's open issues.");
  assert.deepEqual(list.variables, [
    { name: "owner", type: "String!", required: true },
    { name: "first", type: "Int", required: false },
    { name: "labels", type: "[String!]", required: false },
  ]);
  assert.match(list.document, /fragment IssueBits/);
  assert.doesNotMatch(list.document, /"""/, "sent without its description: older servers refuse one");
  assert.doesNotMatch(list.document, /Unused/, "only the fragments it reaches");
  assert.doesNotMatch(operations[1].document, /fragment/);
});

test("resolveGraphql: what cannot be a tool is said, and the rest still resolve", () => {
  const { operations, problems } = resolveGraphql(
    graphqlFromTool({
      operations: [
        "query { a }",
        "subscription onIssue { issue { id } }",
        "query dup { a } query dup { b }",
        "query needsFrag { ...Missing }",
        "query broken {",
        "fragment F on X { a }",
        "query fine { a }",
        42,
      ],
    }),
  );
  assert.deepEqual(operations.map((o) => o.name), ["dup", "fine"]);
  const text = problems.join("\n");
  assert.match(text, /inline #1: an operation needs a name/);
  assert.match(text, /onIssue is a subscription/);
  assert.match(text, /dup is named twice/);
  assert.match(text, /needsFrag uses fragment Missing/);
  assert.match(text, /inline #5: Syntax Error/);
  assert.match(text, /inline #6: holds no query or mutation/);
  assert.match(text, /operations entry 8: is not a document/);
});

test("graphqlFromTool: an operations: key written with nothing is still a list (fails closed)", () => {
  assert.equal(graphqlFromTool({ operations: null }).listed, true);
  assert.equal(graphqlFromTool({}).listed, false);
  assert.equal(graphqlFromTool({}).mutations, false, "read-only by default");
  assert.equal(graphqlFromTool({ mutations: true }).mutations, true);
  assert.equal(graphqlFromTool({ persisted: "APQ" }).persisted, "apq");
  const spec = attachGraphql([{ name: "gh", graphql: graphqlFromTool({ operations: null }) }]);
  assert.deepEqual(spec.specs[0].graphql!.operations, []);
  assert.match(spec.warnings.join("\n"), /resolved no operations/);
});

test("graphqlFileReader: a .graphql file beside the tool, never outside its folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gql-"));
  try {
    const dir = path.join(root, "tools", "gh");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "q.graphql"), "query a { a }");
    fs.writeFileSync(path.join(root, "secret.graphql"), "query s { s }");
    fs.symlinkSync(path.join(root, "secret.graphql"), path.join(dir, "link.graphql"));
    const read = graphqlFileReader(dir);
    assert.deepEqual(read("q.graphql"), { text: "query a { a }" });
    assert.match(JSON.stringify(read("../../secret.graphql")), /not a path outside/);
    assert.match(JSON.stringify(read(path.join(root, "secret.graphql"))), /not a path outside/);
    assert.match(JSON.stringify(read("link.graphql")), /leaves the tool's folder/);
    assert.match(JSON.stringify(read("none.graphql")), /no such file/);
    const spec = graphqlFromTool({ operations: ["q.graphql", "../x.graphql"] }, read);
    const { operations, problems } = resolveGraphql(spec);
    assert.deepEqual(operations.map((o) => o.name), ["a"]);
    assert.match(problems.join("\n"), /\.\.\/x\.graphql: a file beside the tool file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("checkQueryDocument: the generic tool refuses a mutation unless the file allows it", () => {
  assert.equal(checkQueryDocument("{ viewer { login } }", false), null);
  assert.equal(checkQueryDocument("query a { x } mutation b { y }", true), null);
  assert.match(checkQueryDocument("query a { x } mutation b { y }", false)!, /read-only/);
  assert.match(checkQueryDocument("mutation { y }", false)!, /read-only/);
  assert.match(checkQueryDocument("subscription s { y }", true)!, /subscriptions are not offered/);
  assert.match(checkQueryDocument("query {", false)!, /does not parse/);
  assert.match(checkQueryDocument("fragment F on X { a }", false)!, /no operation/);
});

test("coerceVariable: a typed-in string read as its GraphQL type", () => {
  assert.equal(coerceVariable("Int!", "5"), 5);
  assert.equal(coerceVariable("Float", "2.5"), 2.5);
  assert.equal(coerceVariable("Boolean", "TRUE"), true);
  assert.equal(coerceVariable("String!", "42"), "42");
  assert.equal(coerceVariable("ID", "7"), "7");
  assert.deepEqual(coerceVariable("[String!]", '["a","b"]'), ["a", "b"]);
  assert.deepEqual(coerceVariable("IssueFilter", '{"open":true}'), { open: true });
  assert.equal(coerceVariable("Int", "five"), "five");
});

// ---- the tool file --------------------------------------------------------

test("parseToolDef: transport: graphql is an HTTP API with one endpoint, POST only", () => {
  const def = parseToolDef(
    {
      transport: "graphql",
      name: "gh",
      description: "GitHub",
      url: "https://api.github.com/graphql",
      headers: { Authorization: "Bearer ${GH_TOKEN}" },
      operations: ["query a { a }"],
      rate: "5/s",
    },
    "gh",
    "Use it for issues.",
  );
  assert.equal(def?.kind, "http");
  if (def?.kind !== "http") return;
  assert.equal(def.spec.base, "https://api.github.com/graphql");
  assert.deepEqual(def.spec.methods, ["POST"]);
  assert.equal(def.spec.operations, undefined, "not read as an openapi allowlist");
  assert.equal(def.spec.rate?.count, 5);
  assert.equal(def.spec.guide, "Use it for issues.");
  assert.equal(def.spec.graphql?.listed, true);
  assert.equal(def.spec.graphql?.documents[0].text, "query a { a }");
  // A url: alone would be an MCP server; transport: graphql says otherwise.
  assert.equal(parseToolDef({ url: "https://x.test/graphql" }, "x")?.kind, "mcp");
  assert.equal(parseToolDef({ transport: "graphql" }, "x"), null, "no url, no tool");
});

test("workspaceTools: a folder tool's .graphql files are read from beside it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gql-ws-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const dir = path.join(root, "acme/workspaces/desk/tools/gh");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "tool.md"), "---\ntransport: graphql\nname: gh\nurl: https://x.test/graphql\noperations: [issues.graphql]\n---\n");
    fs.writeFileSync(path.join(dir, "issues.graphql"), ISSUES);
    const def = workspaceTools("acme", "desk").gh;
    assert.equal(def?.kind, "http");
    const spec = (def as { spec: ApiSpec }).spec;
    assert.equal(spec.graphql?.documents[0].text, ISSUES);
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("frontmatter: transport: graphql, mutations: and persisted: are fields; persisted takes apq", () => {
  const ok = frontmatterProblems("tool", { description: "Look up a record", transport: "graphql", name: "gh", url: "https://x", operations: ["a.graphql"], mutations: false, persisted: "apq" });
  assert.deepEqual(ok, []);
  const bad = frontmatterProblems("tool", { description: "Look up a record", transport: "graphql", url: "https://x", persisted: "always", mutations: "yes" });
  assert.deepEqual(bad.map((p) => [p.key, p.rule]).sort(), [["mutations", "config/wrong-type"], ["persisted", "config/invalid-value"]]);
});

test("check: config/graphql-operations names what will not become a tool", () => {
  const tool = (ops: string) => `---\ntransport: graphql\nname: gh\nurl: https://x.test/graphql\n${ops}---\n`;
  const rule = (files: { path: string; content: string }[]) =>
    scanFiles(files).filter((f) => f.rule === "config/graphql-operations").map((f) => `${f.file}:${f.line} ${f.message}`);

  assert.deepEqual(rule([{ path: "tools/gh/tool.md", content: tool("operations: [q.graphql]\n") }, { path: "tools/gh/q.graphql", content: "query a { a }" }]), []);
  assert.deepEqual(rule([{ path: "tools/gh.md", content: tool("") }]), [], "the generic tool needs no list");

  const broken = rule([{ path: "tools/gh/tool.md", content: tool("operations: [q.graphql]\n") }, { path: "tools/gh/q.graphql", content: "query a {" }]);
  assert.equal(broken.length, 2);
  assert.match(broken[0], /^tools\/gh\/tool\.md:5 q\.graphql: Syntax Error/);
  assert.match(broken[1], /resolves no operation/);

  const missing = rule([{ path: "tools/gh.md", content: tool("operations:\n  - q.graphql\n  - |\n    query b { b }\n") }]);
  assert.equal(missing.length, 1);
  assert.match(missing[0], /q\.graphql: no such file beside the tool/);

  const flatBeside = rule([{ path: "tools/gh.md", content: tool("operations: [q.graphql]\n") }, { path: "tools/q.graphql", content: "query a { a }" }]);
  assert.deepEqual(flatBeside, [], "a flat tool's files sit in tools/");

  const nourl = rule([{ path: "tools/gh.md", content: "---\ntransport: graphql\nname: gh\n---\n" }]);
  assert.match(nourl.join("\n"), /tools\/gh\.md:2 transport: graphql needs url:/);
  // graphqlListReader keeps to the folder in a list of files too.
  const escaped = graphqlListReader([{ path: "secret.graphql", content: "query s { s }" }], "tools/gh/tool.md")("../../secret.graphql");
  assert.match(JSON.stringify(escaped), /not a path outside/);
  assert.match(graphqlToolProblems({ url: "x", operations: [] }).join("\n"), /resolves no operation/);
});

// ---- a real GraphQL server -----------------------------------------------

const SCHEMA = buildSchema(`
  type Issue { id: ID! title: String! closed: Boolean! }
  type Repo { issues(first: Int, labels: [String!]): [Issue!]! }
  type Query { repo(owner: String!): Repo viewer: String }
  type Mutation { closeIssue(id: ID!): Issue }
`);

const ROOT = {
  repo: ({ owner }: { owner: string }) => ({
    issues: ({ first }: { first?: number }) =>
      Array.from({ length: Math.min(first ?? 10, 3) }, (_, i) => ({ id: `${owner}-${i}`, title: `issue ${i}`, closed: false })),
  }),
  viewer: () => "octocat",
  closeIssue: ({ id }: { id: string }) => ({ id, title: "closed", closed: true }),
};

interface Hit {
  auth: string | undefined;
  body: Record<string, unknown>;
}

/** A GraphQL server: graphql-http over node:http, with Apollo's APQ in
 *  front when `apq` is on, and introspection refused when `noIntrospection`. */
async function startGraphql(opts: { apq?: boolean; noApq?: boolean; noIntrospection?: boolean } = {}) {
  const handler = createHandler({ schema: SCHEMA, rootValue: ROOT });
  const hits: Hit[] = [];
  const cache = new Map<string, string>();
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}") as Record<string, unknown>;
    hits.push({ auth: req.headers.authorization, body: JSON.parse(raw || "{}") });
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const pq = (body.extensions as { persistedQuery?: { sha256Hash: string } } | undefined)?.persistedQuery;
    if (pq && opts.noApq) return reply(200, { errors: [{ message: "PersistedQueryNotSupported" }] });
    if (pq && opts.apq) {
      if (typeof body.query === "string") {
        if (crypto.createHash("sha256").update(body.query).digest("hex") !== pq.sha256Hash) return reply(400, { errors: [{ message: "provided sha does not match query" }] });
        cache.set(pq.sha256Hash, body.query);
      } else {
        const known = cache.get(pq.sha256Hash);
        if (!known) return reply(200, { errors: [{ message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }] });
        body.query = known;
      }
    }
    delete body.extensions;
    if (opts.noIntrospection && typeof body.query === "string" && body.query.includes("__schema")) {
      return reply(400, { errors: [{ message: "introspection is disabled" }] });
    }
    const [out, init] = await handler({
      method: req.method ?? "POST",
      url: req.url ?? "/",
      headers: req.headers as Record<string, string>,
      body,
      raw: req,
      context: undefined,
    });
    res.writeHead(init.status, init.statusText, init.headers);
    res.end(out);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/graphql`, hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function connect(instance: { connect: (t: unknown) => Promise<void> }) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await instance.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

/** A GraphQL tool as a run gets it: parsed from frontmatter, operations attached. */
function graphqlApi(url: string, extra: Record<string, unknown> = {}): ApiSpec[] {
  const def = parseToolDef({ transport: "graphql", name: "gh", description: "Issues.", url, headers: { Authorization: "Bearer ${GH_TOKEN}" }, ...extra }, "gh");
  assert.equal(def?.kind, "http");
  return attachGraphql([(def as { spec: ApiSpec }).spec]).specs;
}

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

test("named operations: one typed tool each, variables as arguments, the secret in the header", async () => {
  const gql = await startGraphql();
  try {
    const built = buildApiTools("t", graphqlApi(gql.url, { operations: [ISSUES] }), undefined, { env: { GH_TOKEN: "sekrit" }, missing: [] });
    assert.deepEqual(built.toolNames, ["mcp__foldrun_apis__gh_listIssues", "mcp__foldrun_apis__gh_closeIssue"]);
    assert.deepEqual(built.methods, { "mcp__foldrun_apis__gh_listIssues": "GET", "mcp__foldrun_apis__gh_closeIssue": "POST" });
    assert.match(built.promptLines[0], /2 operations, each its own tool; nothing else on this API is reachable/);

    const client = await connect(built.server!.instance as never);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name), ["gh_listIssues", "gh_closeIssue"], "no generic tool beside a list");
    const list = listed.tools.find((t) => t.name === "gh_listIssues")!;
    const props = list.inputSchema.properties as Record<string, { type?: string }>;
    assert.equal(props.owner.type, "string");
    // first is a nullable Int: an integer, or null.
    assert.match(JSON.stringify(props.first), /"integer"/);
    assert.match(JSON.stringify(props.first), /"null"/);
    assert.deepEqual(list.inputSchema.required, ["owner"]);
    assert.match(list.description!, /List a repository's open issues/);

    const r = await client.callTool({ name: "gh_listIssues", arguments: { owner: "acme", first: 2 } });
    assert.equal(r.isError, false, text(r));
    assert.match(text(r), /^HTTP 200/);
    assert.match(text(r), /"acme-1"/);
    assert.doesNotMatch(text(r), /acme-2/, "first: 2 reached the server");
    assert.equal(gql.hits[0].auth, "Bearer sekrit");
    assert.deepEqual(gql.hits[0].body.variables, { owner: "acme", first: 2 });
    assert.equal(gql.hits[0].body.operationName, "listIssues");

    const m = await client.callTool({ name: "gh_closeIssue", arguments: { id: "acme-1" } });
    assert.equal(m.isError, false, "a mutation the file lists runs");
    assert.match(text(m), /"closed":true/);

    // A GraphQL error under 200 with no data is an error to the agent.
    const bad = buildApiTools("t", graphqlApi(gql.url, { operations: ["query nope($owner: String!) { repo(owner: $owner) { nothing } }"] }), undefined, { env: { GH_TOKEN: "x" }, missing: [] });
    const c2 = await connect(bad.server!.instance as never);
    const e = await c2.callTool({ name: "gh_nope", arguments: { owner: "a" } });
    assert.equal(e.isError, true);
    assert.match(text(e), /Cannot query field \\"nothing\\"/);
    assert.match(built.drainLog().join("\n"), /POST \/graphql listIssues → 200/);
  } finally {
    await gql.close();
  }
});

test("a list that resolves nothing gives no tools at all, never the generic one", async () => {
  const built = buildApiTools("t", graphqlApi("http://127.0.0.1:9/graphql", { operations: ["query {"] }), undefined, { env: { GH_TOKEN: "x" }, missing: [] });
  assert.deepEqual(built.toolNames, []);
  assert.match(built.promptLines.join("\n"), /unavailable this run/);
});

test("no list: a read-only query tool and the schema; mutations: true opens writes", async () => {
  const gql = await startGraphql();
  try {
    const built = buildApiTools("t", graphqlApi(gql.url), undefined, { env: { GH_TOKEN: "sekrit" }, missing: [] });
    assert.deepEqual(built.toolNames, ["mcp__foldrun_apis__gh_query", "mcp__foldrun_apis__gh_schema"]);
    assert.equal(built.methods["mcp__foldrun_apis__gh_query"], "GET", "read-only: a reading tool");
    assert.match(built.promptLines[0], /queries only/);
    const client = await connect(built.server!.instance as never);

    const q = await client.callTool({ name: "gh_query", arguments: { query: "query v { viewer }" } });
    assert.equal(q.isError, false);
    assert.match(text(q), /octocat/);

    const before = gql.hits.length;
    const w = await client.callTool({ name: "gh_query", arguments: { query: 'mutation { closeIssue(id: "1") { id } }' } });
    assert.equal(w.isError, true);
    assert.match(text(w), /read-only/);
    assert.equal(gql.hits.length, before, "refused before anything was sent");

    const s = await client.callTool({ name: "gh_schema", arguments: {} });
    assert.equal(s.isError, false, text(s));
    assert.match(text(s), /type Query \{/);
    const one = await client.callTool({ name: "gh_schema", arguments: { type: "Issue" } });
    assert.match(text(one), /^type Issue \{/);
    assert.doesNotMatch(text(one), /type Query/);
    const sends = gql.hits.length;
    const none = await client.callTool({ name: "gh_schema", arguments: { type: "Nope" } });
    assert.equal(none.isError, true);
    assert.equal(gql.hits.length, sends, "one introspection per step");

    const rw = buildApiTools("t", graphqlApi(gql.url, { mutations: true }), undefined, { env: { GH_TOKEN: "x" }, missing: [] });
    assert.equal(rw.methods["mcp__foldrun_apis__gh_query"], "POST");
    const c2 = await connect(rw.server!.instance as never);
    const ok = await c2.callTool({ name: "gh_query", arguments: { query: 'mutation c($id: ID!) { closeIssue(id: $id) { closed } }', variables: { id: "9" } } });
    assert.equal(ok.isError, false, text(ok));
    assert.match(text(ok), /"closed":true/);
  } finally {
    await gql.close();
  }
});

test("limits: a GraphQL tool's operations count under the tool's name", () => {
  const built = buildApiTools("t", graphqlApi("http://127.0.0.1:9/graphql", { operations: [ISSUES] }), undefined, { env: { GH_TOKEN: "x" }, missing: [] });
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__gh_closeIssue", {}, built.owners), ["calls", "gh"]);
  const generic = buildApiTools("t", graphqlApi("http://127.0.0.1:9/graphql"), undefined, { env: { GH_TOKEN: "x" }, missing: [] });
  assert.deepEqual(limitKeysFor("mcp__foldrun_apis__gh_schema", {}, generic.owners), ["calls", "gh"]);
  assert.deepEqual(readLimits({ gh: 20 }).problems, []);
});

test("persisted: apq — the hash first, the document only when the server asks", async () => {
  const gql = await startGraphql({ apq: true });
  try {
    const built = buildApiTools("t", graphqlApi(gql.url, { operations: [ISSUES], persisted: "apq" }), undefined, { env: { GH_TOKEN: "x" }, missing: [] });
    const client = await connect(built.server!.instance as never);
    const r1 = await client.callTool({ name: "gh_listIssues", arguments: { owner: "a" } });
    assert.equal(r1.isError, false, text(r1));
    assert.equal(gql.hits.length, 2, "not found, then sent whole");
    assert.equal(gql.hits[0].body.query, undefined, "the first send is the hash alone");
    assert.ok((gql.hits[0].body.extensions as { persistedQuery: unknown }).persistedQuery);
    assert.equal(typeof gql.hits[1].body.query, "string");
    const r2 = await client.callTool({ name: "gh_listIssues", arguments: { owner: "b" } });
    assert.equal(r2.isError, false);
    assert.equal(gql.hits.length, 3, "known now: the hash alone");
    assert.equal(gql.hits[2].body.query, undefined);
    assert.match(built.drainLog().join("\n"), /\[2 sends\]/);
  } finally {
    await gql.close();
  }
});

test("persisted: apq on a server without it: asked plainly, once per step", async () => {
  const gql = await startGraphql({ noApq: true });
  try {
    const memo: { noApq?: boolean } = {};
    const send = async (body: string) => {
      const res = await fetch(gql.url, { method: "POST", headers: { "content-type": "application/json" }, body });
      return { status: res.status, statusText: res.statusText, ok: res.ok, text: await res.text() };
    };
    const a = await graphqlExchange(send, { document: "query v { viewer }" }, "apq", memo);
    assert.match(a.text, /octocat/);
    assert.equal(memo.noApq, true);
    assert.equal(gql.hits.length, 2);
    await graphqlExchange(send, { document: "query v { viewer }" }, "apq", memo);
    assert.equal(gql.hits.length, 3, "no hash first once the server said it has no APQ");
  } finally {
    await gql.close();
  }
});

test("schemaText: an introspection answer as SDL; anything else is not one", () => {
  assert.equal(schemaText("not json"), null);
  assert.equal(schemaText(JSON.stringify({ data: { viewer: "x" } })), null);
  assert.ok(introspectionQuery().includes("__schema"));
});

// ---- the Test button ------------------------------------------------------

function withWorkspace(files: Record<string, string>, run: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gql-test-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  return (async () => {
    try {
      for (const [rel, content] of Object.entries(files)) {
        const file = path.join(root, "acme/workspaces/desk", rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
      await run();
    } finally {
      if (previous === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  })();
}

const toolFile = (url: string, extra = "") => `---\ntransport: graphql\nname: gh\ndescription: t\nurl: ${url}\n${extra}---\n`;

test("tool test: a named query runs with its variables read as their types; a mutation never does", async () => {
  const gql = await startGraphql();
  try {
    await withWorkspace({ "tools/gh/tool.md": toolFile(gql.url, "operations: [issues.graphql]\n"), "tools/gh/issues.graphql": ISSUES }, async () => {
      const def = workspaceTools("acme", "desk").gh!;
      const needs = await testTool("acme", "desk", def);
      assert.equal(needs.ok, false);
      assert.match(needs.summary, /every query needs variables; name one and give them, like listIssues owner=…/);

      const r = await testTool("acme", "desk", def, { args: { owner: "acme", first: "1" } });
      assert.equal(gql.hits.at(-1)!.body.operationName, "listIssues");
      assert.deepEqual(gql.hits.at(-1)!.body.variables, { owner: "acme", first: 1 }, "first read as an Int");
      assert.match(r.summary, /^query listIssues → 200/);
      assert.match(r.detail, /acme-0/);
      // Sent without GH_TOKEN (no secret set): not working, whatever came back.
      assert.equal(r.ok, true, "no secret is named by the file");

      const sends = gql.hits.length;
      const m = await testTool("acme", "desk", def, { operation: "closeIssue", args: { id: "1" } });
      assert.equal(m.ok, false);
      assert.match(m.summary, /closeIssue is a mutation, and a test never sends one/);
      assert.equal(gql.hits.length, sends);

      const typo = await testTool("acme", "desk", def, { operation: "listIssues", args: { owner: "a", ownr: "b" } });
      assert.match(typo.summary, /ownr is not a variable of listIssues/);
    });
  } finally {
    await gql.close();
  }
});

test("tool test: without a list it reads the schema; introspection off still proves the endpoint", async () => {
  const gql = await startGraphql();
  const closed = await startGraphql({ noIntrospection: true });
  try {
    await withWorkspace({ "tools/gh.md": toolFile(gql.url), "tools/shut.md": toolFile(closed.url).replace("name: gh", "name: shut") }, async () => {
      const r = await testTool("acme", "desk", workspaceTools("acme", "desk").gh!);
      assert.equal(r.ok, true, r.summary);
      assert.match(r.summary, /^schema read → \d+ types/);
      assert.match(r.detail, /type Issue/);

      const s = await testTool("acme", "desk", workspaceTools("acme", "desk").shut!);
      assert.equal(s.ok, true, s.summary);
      assert.match(s.summary, /introspection is refused \(introspection is disabled\)/);
    });
  } finally {
    await gql.close();
    await closed.close();
  }
});

test("tool test: a GraphQL tool whose secret is unset sends, and says it is not working", async () => {
  const gql = await startGraphql();
  try {
    await withWorkspace({ "tools/gh.md": `---\ntransport: graphql\nname: gh\nurl: ${gql.url}\nheaders:\n  Authorization: Bearer \${GH_TOKEN}\n---\n` }, async () => {
      const r = await testTool("acme", "desk", workspaceTools("acme", "desk").gh!);
      assert.equal(r.ok, false);
      assert.deepEqual(r.missingSecrets, ["GH_TOKEN"]);
      assert.match(r.summary, /but sent without GH_TOKEN/);
    });
  } finally {
    await gql.close();
  }
});

// ---- Codex r1 ---------------------------------------------------------------

test("a FIFO named as an operations file is refused at once, never waited on", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gql-fifo-"));
  try {
    execFileSync("mkfifo", [path.join(dir, "q.graphql")]);
    const r = graphqlFileReader(dir)("q.graphql");
    assert.ok("error" in r, "refused");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("persisted: apq — a not-found error beside data is no handshake: the operation ran, it is not sent again", async () => {
  const sent: string[] = [];
  const send = async (body: string) => {
    sent.push(body);
    return { status: 200, statusText: "OK", ok: true, text: JSON.stringify({ data: { closeIssue: { id: "1" } }, errors: [{ message: "PersistedQueryNotFound" }] }) };
  };
  await graphqlExchange(send, { document: "mutation m { closeIssue(id: 1) { id } }" }, "apq");
  assert.equal(sent.length, 1, "a mutation that ran is never replayed");
  // data: null is data too — a non-null error that reached the root after the write.
  const nulls: string[] = [];
  await graphqlExchange(
    async (body) => (nulls.push(body), { status: 200, statusText: "OK", ok: true, text: JSON.stringify({ data: null, errors: [{ message: "PersistedQueryNotFound" }] }) }),
    { document: "mutation m { closeIssue(id: 1) { id } }" },
    "apq",
  );
  assert.equal(nulls.length, 1);
});

test("notGraphqlAnswer: data an object or null, errors a non-empty list", () => {
  assert.equal(notGraphqlAnswer(JSON.stringify({ data: { a: 1 } })), null);
  assert.equal(notGraphqlAnswer(JSON.stringify({ errors: [{ message: "x" }] })), null);
  assert.equal(notGraphqlAnswer(JSON.stringify({ data: null, errors: [{ message: "x" }] })), null);
  assert.match(String(notGraphqlAnswer("<html>")), /not JSON/);
  assert.match(String(notGraphqlAnswer(JSON.stringify({ errors: [] }))), /not a GraphQL answer/);
  assert.match(String(notGraphqlAnswer(JSON.stringify({ data: "login" }))), /not a GraphQL answer/);
  assert.match(String(notGraphqlAnswer(JSON.stringify({ data: null }))), /not a GraphQL answer/);
});

test("typed variables: a nullable one takes an explicit null, an ID an integer", async () => {
  const gql = await startGraphql();
  try {
    const built = buildApiTools("t", graphqlApi(gql.url, { operations: [ISSUES] }), undefined, { env: { GH_TOKEN: "x" }, missing: [] });
    const client = await connect(built.server!.instance as never);
    const r = await client.callTool({ name: "gh_listIssues", arguments: { owner: "a", first: null } });
    assert.equal(r.isError, false, text(r));
    assert.equal(gql.hits.at(-1)!.body.variables && (gql.hits.at(-1)!.body.variables as Record<string, unknown>).first, null);
    const m = await client.callTool({ name: "gh_closeIssue", arguments: { id: 7 } });
    assert.equal(m.isError, false, text(m));
    const bad = await client.callTool({ name: "gh_listIssues", arguments: { owner: null } });
    assert.equal(bad.isError, true, "a non-null variable still refuses null");
  } finally {
    await gql.close();
  }
});

test("tool test: a site-bound secret is not sent over plain http", async () => {
  const gql = await startGraphql();
  try {
    await withWorkspace({ "tools/gh.md": `---\ntransport: graphql\nname: gh\nurl: ${gql.url}\nheaders:\n  Authorization: Bearer \${GH_TOKEN}\n---\n` }, async () => {
      const { setSecret, setSecretSites } = await import("../src/secrets.ts");
      setSecret("acme", "GH_TOKEN", "gh-test-value-not-a-key");
      setSecretSites("acme", "GH_TOKEN", ["127.0.0.1"]);
      const r = await testTool("acme", "desk", workspaceTools("acme", "desk").gh!);
      assert.equal(r.ok, false);
      assert.match(r.summary, /GH_TOKEN is bound to sites and go only over https/);
      assert.equal(gql.hits.length, 0, "nothing was sent");
    });
  } finally {
    await gql.close();
  }
});

test("tool test: an endpoint that echoes the key gets it masked; a 200 that is no GraphQL answer fails", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": req.url === "/html" ? "text/html" : "application/json" });
    if (req.url === "/html") return res.end("<html>sign in</html>");
    res.end(JSON.stringify({ data: { viewer: `you sent ${req.headers.authorization}` } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const head = "headers:\n  Authorization: Bearer ${GH_TOKEN}\noperations:\n  - |\n    query v { viewer }\n";
    await withWorkspace({ "tools/gh.md": toolFile(`${base}/graphql`, head), "tools/page.md": toolFile(`${base}/html`, head).replace("name: gh", "name: page") }, async () => {
      const { setSecret } = await import("../src/secrets.ts");
      setSecret("acme", "GH_TOKEN", "gh-echo-value-0123456789");
      const r = await testTool("acme", "desk", workspaceTools("acme", "desk").gh!);
      assert.equal(r.ok, true, r.summary);
      assert.doesNotMatch(r.detail + r.summary, /gh-echo-value-0123456789/);
      assert.match(r.detail, /redacted:GH_TOKEN/);

      const p = await testTool("acme", "desk", workspaceTools("acme", "desk").page!);
      assert.equal(p.ok, false);
      assert.match(p.summary, /not JSON/);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("library: a flat GraphQL tool's .graphql document beside it is a library file", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gql-lib-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const { writeLibraryFile, readLibraryFile } = await import("../src/library.ts");
    writeLibraryFile("acme", "tools", "issues.graphql", "query a { a }");
    assert.equal(readLibraryFile("acme", "tools", "issues.graphql"), "query a { a }");
    assert.throws(() => writeLibraryFile("acme", "tools", "run.py", "x"), /a tool is a \.md definition/);
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("library: a flat GraphQL tool naming .graphql files is not moved alone", async () => {
  await withWorkspace({ "tools/gh.md": toolFile("https://x.test/graphql", "operations: [issues.graphql]\n"), "tools/issues.graphql": "query a { a }", "tools/inline.md": toolFile("https://x.test/graphql", "operations:\n  - |\n    query b { b }\n").replace("name: gh", "name: inline") }, async () => {
    const { moveToLibrary } = await import("../src/library.ts");
    assert.throws(() => moveToLibrary("acme", "desk", "tools/gh.md", { dryRun: true }), /names \.graphql files beside it — make it a folder tool/);
    // Inline documents travel inside the file: that one moves.
    assert.equal(moveToLibrary("acme", "desk", "tools/inline.md", { dryRun: true }).kind, "tools");
  });
});

test("tool test: with introspection off, an empty data object is no proof the endpoint answers", async () => {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.writeHead(raw.includes("__schema") ? 400 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(raw.includes("__schema") ? { errors: [{ message: "introspection is disabled" }] } : { data: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/graphql`;
    await withWorkspace({ "tools/gh.md": toolFile(url) }, async () => {
      const r = await testTool("acme", "desk", workspaceTools("acme", "desk").gh!);
      assert.equal(r.ok, false, r.summary);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("tool test: a token endpoint that echoes the refresh token in its error gets it masked", async () => {
  const tokens = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const sent = new URLSearchParams(raw).get("refresh_token");
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant", error_description: `refresh token ${sent} is revoked (you sent ${raw})` }));
    });
  });
  await new Promise<void>((r) => tokens.listen(0, "127.0.0.1", r));
  try {
    const tokenUrl = `http://127.0.0.1:${(tokens.address() as { port: number }).port}/token`;
    await withWorkspace({ "tools/gh.md": `---\ntransport: graphql\nname: gh\nurl: https://x.test/graphql\nheaders:\n  Authorization: Bearer \${GH_OAUTH}\n---\n` }, async () => {
      const { setOAuth2Secret } = await import("../src/secrets.ts");
      setOAuth2Secret("acme", "GH_OAUTH", { token_url: tokenUrl, client_id: "client-id-x", refresh_token: "refresh~echo-0123456789" });
      const r = await testTool("acme", "desk", workspaceTools("acme", "desk").gh!);
      assert.equal(r.ok, false);
      assert.match(r.summary, /could not be refreshed/);
      // Echoed raw and as the form post sent it (`~` → %7E).
      assert.doesNotMatch(r.detail, /refresh~echo-0123456789|refresh%7Eecho-0123456789/, r.detail);
    });
  } finally {
    await new Promise<void>((r) => tokens.close(() => r()));
  }
});

test("runtime: a 200 that is no GraphQL answer is an error; an endpoint keeps its trailing slash", async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>sign in</html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/graphql/`;
    const specs = graphqlApi(url, { operations: ["mutation close($id: ID!) { closeIssue(id: $id) { id } }"] });
    assert.equal(specs[0].base, url, "posted to exactly as written");
    const built = buildApiTools("t", specs, undefined, { env: { GH_TOKEN: "x" }, missing: [] });
    const client = await connect(built.server!.instance as never);
    const r = await client.callTool({ name: "gh_close", arguments: { id: "1" } });
    assert.equal(r.isError, true, "a login page is not a mutation that ran");
    assert.deepEqual(seen, ["/graphql/"]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
