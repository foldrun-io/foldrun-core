// Tools in one shape, phase 1 (owner, 13 Dec 2026): what a tool is follows
// from its fields (toolSort), a flat tools/x.md and an agent's scripts: still
// work, and check says what to write instead.

import { test } from "node:test";
import assert from "node:assert/strict";
import { toolSort, toolLanguage, toolSortLabel, transportFieldProblem, declaredTransport } from "../src/tool-sort.ts";
import { parseToolDef, parseMcpDef } from "../src/store.ts";
import { scanFiles } from "../src/scan.ts";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";
import { toolStarter, graphqlToolStarter, websocketToolStarter, grpcToolStarter, KINDS } from "../src/kinds.ts";
import { completionsAt } from "../src/completions.ts";
import { retiredFlowPaths, retiredInlineMcpPaths, retiredToolPath } from "../src/retired-tool-path.ts";
import matter from "gray-matter";

test("toolSort: the fields say what a tool is", () => {
  assert.deepEqual(toolSort({ run: "run.py" }), { sort: "code", language: "python" });
  assert.deepEqual(toolSort({ run: "run.mjs" }), { sort: "code", language: "node" });
  assert.deepEqual(toolSort({ run: "go.sh" }), { sort: "code", language: "shell" });
  assert.deepEqual(toolSort({ run: "x.rb" }), { sort: "code", language: "ruby" });
  assert.deepEqual(toolSort({ run: "tool", interpreter: "python3" }), { sort: "code", language: "python" });
  assert.deepEqual(toolSort({ run: "tool", interpreter: "/usr/bin/env python3" }), { sort: "code", language: "python" });
  assert.deepEqual(toolSort({ run: "tool.bin" }), { sort: "code" });
  assert.deepEqual(toolSort({ base: "https://api.example.com" }), { sort: "api", protocol: "http" });
  // openapi: alone supplies no base: parseApis drops it, so it is not an API (Codex P2).
  assert.equal(toolSort({ openapi: "spec.json" }), null);
  assert.equal(parseToolDef({ openapi: "spec.json" }, "t"), null);
  assert.deepEqual(toolSort({ base: "https://api.example.com", openapi: "spec.json" }), { sort: "api", protocol: "http" });
  assert.deepEqual(toolSort({ url: "wss://s.example.com" }), { sort: "api", protocol: "websocket" });
  assert.deepEqual(toolSort({ url: "ws://localhost:8080" }), { sort: "api", protocol: "websocket" });
  assert.deepEqual(toolSort({ url: "https://x/graphql", operations: ["q.graphql"] }), { sort: "api", protocol: "graphql" });
  assert.deepEqual(toolSort({ url: "https://x/graphql", mutations: false }), { sort: "api", protocol: "graphql" });
  assert.deepEqual(toolSort({ url: "https://x/graphql", persisted: "apq" }), { sort: "api", protocol: "graphql" });
  assert.deepEqual(toolSort({ url: "https://x/graphql", operations: null }), { sort: "api", protocol: "graphql" }, "operations: written empty is still a list");
  assert.deepEqual(toolSort({ target: "api.example.com:443" }), { sort: "api", protocol: "grpc" });
  assert.deepEqual(toolSort({ reflection: true }), { sort: "api", protocol: "grpc" });
  assert.deepEqual(toolSort({ command: "npx", args: ["-y", "x@1"] }), { sort: "mcp" });
  assert.deepEqual(toolSort({ url: "https://mcp.example.com/mcp" }), { sort: "mcp" });
  assert.equal(toolSort({ description: "nothing to call" }), null);
});

test("toolSort: an old transport: decides only where the fields cannot", () => {
  // The fields cannot tell a GraphQL url: alone from an MCP server's.
  assert.deepEqual(toolSort({ transport: "graphql", url: "https://x/graphql" }), { sort: "api", protocol: "graphql" });
  assert.deepEqual(toolSort({ transport: "mcp", url: "https://x/mcp" }), { sort: "mcp" });
  // A single-file program: only transport: script says it, as before.
  assert.deepEqual(toolSort({ transport: "script" }, "```python\nprint(1)\n```"), { sort: "code", language: "python" });
  assert.deepEqual(toolSort({}, "```python\nprint(1)\n```"), null, "no transport: a fenced block alone is not a program");
  assert.deepEqual(toolSort({ type: "script" }, "```bash\necho\n```"), { sort: "code", language: "shell" });
  // A WebSocket tool whose url: is not ws:// still reads as one (and is refused there).
  assert.deepEqual(toolSort({ transport: "websocket", url: "https://x" }), { sort: "api", protocol: "websocket" });
  // Where the fields decide, they win.
  assert.deepEqual(toolSort({ transport: "http", run: "run.py" }), { sort: "code", language: "python" });
  assert.deepEqual(toolSort({ transport: "mcp", url: "wss://x" }), { sort: "api", protocol: "websocket" });
  assert.deepEqual(toolSort({ transport: "graphql", target: "h:443" }), { sort: "api", protocol: "grpc" });
  // An unknown transport is not one; a document type: is not one.
  assert.equal(declaredTransport({ transport: "rest" }), null);
  // Own keys only (Codex P3): an Object.prototype name is no transport.
  for (const t of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(declaredTransport({ transport: t }), null, t);
    assert.equal(toolSort({ transport: t }), null, t);
    assert.equal(transportFieldProblem({ transport: t }), null, t);
  }
  assert.equal(declaredTransport({ type: "Tool" }), null);
  assert.deepEqual(declaredTransport({ type: "http" }), { key: "type", value: "http" });
});

test("parseMcpDef: a null or non-map entry is no server", () => {
  for (const raw of [null, undefined, "x", 3, ["a"]]) assert.equal(parseMcpDef(raw, "docs"), null);
  assert.equal(parseMcpDef({ command: "node" }, "fs")?.kind, "mcp");
});

test("check: transport: http with only openapi: says base: is needed", () => {
  const m = transportFieldProblem({ transport: "http", openapi: "spec.json" });
  assert.match(m!, /still decides.*give it base:.*openapi: document does not supply one/);
});

test("toolLanguage and toolSortLabel", () => {
  assert.equal(toolLanguage("a.ts"), "node");
  assert.equal(toolLanguage(undefined, "python3.12"), "python");
  assert.equal(toolLanguage(undefined, "bash"), "shell");
  assert.equal(toolLanguage("x.py", "ruby"), "ruby", "interpreter: wins over the extension, as the runner does");
  assert.equal(toolLanguage("x"), undefined);
  assert.equal(toolSortLabel({ sort: "code", language: "python" }), "Your code · Python");
  assert.equal(toolSortLabel({ sort: "code" }), "Your code");
  assert.equal(toolSortLabel({ sort: "api", protocol: "graphql" }), "An API · GraphQL");
  assert.equal(toolSortLabel({ sort: "mcp" }), "An MCP server");
  assert.equal(toolSortLabel(null), "Nothing to call");
});

test("parseToolDef: a tool with no transport: loads as its fields say", () => {
  assert.equal(parseToolDef({ run: "run.py" }, "t")?.kind, "script");
  assert.equal(parseToolDef({ command: "npx" }, "t")?.kind, "mcp");
  assert.equal(parseToolDef({ base: "https://api.example.com" }, "t")?.kind, "http");
  const gql = parseToolDef({ url: "https://api.example.com/graphql", mutations: false }, "t");
  assert.equal(gql?.kind, "http");
  assert.ok(gql?.kind === "http" && gql.spec.graphql, "url: with mutations: false is GraphQL");
  const ws = parseToolDef({ url: "wss://s.example.com/v1" }, "t");
  assert.ok(ws?.kind === "http" && ws.spec.websocket && !ws.spec.websocket.refused, "a wss:// url: is a WebSocket");
  const grpc = parseToolDef({ target: "api.example.com:443", reflection: true }, "t");
  assert.ok(grpc?.kind === "http" && grpc.spec.grpc, "target: is gRPC");
  // Still working with the old line.
  assert.equal(parseToolDef({ transport: "script", run: "run.py" }, "t")?.kind, "script");
  assert.equal(parseToolDef({ transport: "mcp", url: "https://x/mcp" }, "t")?.kind, "mcp");
  const old = parseToolDef({ transport: "graphql", url: "https://x/graphql" }, "t");
  assert.ok(old?.kind === "http" && old.spec.graphql);
});

const toolFile = (front: string, body = "") => `---\n${front}\n---\n${body}`;
const agent = (extra = "") => ({ path: "agents/a/agent.md", content: `---\nname: a\n${extra}\n---\nYou do things.\n` });

test("check: tool/transport-field says to delete the line, and which wins", () => {
  const findings = scanFiles([
    agent(),
    { path: "tools/same/tool.md", content: toolFile("transport: script\nname: same\nrun: run.py") },
    { path: "tools/clash/tool.md", content: toolFile("name: clash\ntransport: http\nrun: run.py") },
    { path: "tools/gql/tool.md", content: toolFile("name: gql\ntransport: graphql\nurl: https://x/graphql") },
    { path: "tools/inline/tool.md", content: toolFile("name: inline\ntransport: script", "```python\nprint(1)\n```\n") },
    { path: "tools/legacy/tool.md", content: toolFile("name: legacy\ntype: http\nbase: https://api.example.com") },
    { path: "tools/clean/tool.md", content: toolFile("name: clean\nrun: run.py") },
  ]);
  const by = (file: string) => findings.filter((f) => f.rule === "tool/transport-field" && f.file === file);
  const same = by("tools/same/tool.md");
  assert.equal(same.length, 1);
  assert.equal(same[0]!.level, "warn");
  assert.equal(same[0]!.line, 2, "the transport: line");
  assert.match(same[0]!.message, /no longer needed.*run:.*delete the line/);
  assert.match(by("tools/clash/tool.md")[0]!.message, /disagrees.*run: makes it code, and the fields win/);
  assert.match(by("tools/gql/tool.md")[0]!.message, /still decides.*mutations: false/);
  assert.match(by("tools/inline/tool.md")[0]!.message, /move the program into a file beside tool\.md/);
  const legacy = by("tools/legacy/tool.md");
  assert.equal(legacy.length, 1);
  assert.match(legacy[0]!.message, /^type: http is no longer needed/);
  assert.equal(by("tools/clean/tool.md").length, 0);
});

test("check: the schema still knows transport:, so it is not called unknown", () => {
  const problems = frontmatterProblems("tool", { description: "Look up a record", transport: "http", base: "https://x" }, () => null);
  assert.deepEqual(problems.filter((p) => p.key === "transport"), []);
  const bad = frontmatterProblems("tool", { description: "Look up a record", transport: "rest" }, () => null);
  assert.equal(bad.filter((p) => p.key === "transport" && p.rule === "config/invalid-value").length, 1);
});

test("check: tool/flat-file names the folder to move it to", () => {
  const findings = scanFiles([
    agent(),
    { path: "tools/crm.md", content: toolFile("name: crm\nbase: https://api.example.com") },
    { path: "library/tools/q.md", content: toolFile("name: q\nurl: https://x/graphql\noperations: [q.graphql]") },
    { path: "tools/folder/tool.md", content: toolFile("name: folder\nbase: https://api.example.com") },
  ]);
  const flat = findings.filter((f) => f.rule === "tool/flat-file");
  assert.deepEqual(flat.map((f) => f.file).sort(), ["library/tools/q.md", "tools/crm.md"]);
  assert.ok(flat.every((f) => f.level === "warn"));
  assert.match(flat.find((f) => f.file === "tools/crm.md")!.message, /move it to tools\/crm\/tool\.md/);
  assert.match(flat.find((f) => f.file === "library/tools/q.md")!.message, /library\/tools\/q\/tool\.md, with the \.graphql files it names beside it/);
  assert.doesNotMatch(flat.find((f) => f.file === "tools/crm.md")!.message, /openapi/);
});

test("check: tool/flat-file never tells you to move an openapi: document beside tool.md (Codex P2)", () => {
  const [f] = scanFiles([
    agent(),
    { path: "tools/crm.md", content: toolFile("name: crm\nbase: https://api.example.com\nopenapi: specs/crm.json") },
  ]).filter((x) => x.rule === "tool/flat-file");
  assert.match(f!.message, /move it to tools\/crm\/tool\.md\. It still loads as it is\. Its openapi: path is read from the project root: leave specs\/crm\.json where it is, or update openapi:/);
  assert.doesNotMatch(f!.message, /OpenAPI document beside/);
});

test("check: tool/scripts-field names the folder tool to write", () => {
  const findings = scanFiles([
    agent("scripts:\n  - name: ads_summary\n    run: scripts/summary.py\n    description: Pull numbers"),
    { path: "library/scripts/clean.py", content: "print(1)\n" },
    { path: "library/scripts/kit/run.mjs", content: "1\n" },
    { path: "library/scripts/kit/lib.mjs", content: "1\n" },
    { path: "agents/b/agent.md", content: "---\nname: b\n---\nNo scripts.\n" },
  ]);
  const f = findings.filter((x) => x.rule === "tool/scripts-field");
  const own = f.filter((x) => x.file === "agents/a/agent.md");
  assert.equal(own.length, 1);
  assert.equal(own[0]!.level, "error");
  assert.equal(own[0]!.line, 3, "the scripts: line");
  assert.match(own[0]!.message, /tools\/ads_summary\/tool\.md.*move scripts\/summary\.py beside it and write run: summary\.py.*list ads_summary in tools:/);
  const lib = f.filter((x) => x.file.startsWith("library/scripts/"));
  assert.equal(lib.length, 3, "one per loose file");
  assert.match(lib.find((x) => x.file === "library/scripts/clean.py")!.message, /library\/tools\/clean\/tool\.md with run: clean\.py/);
  assert.equal(f.filter((x) => x.file === "agents/b/agent.md").length, 0);
});

test("every starter core ships is a folder with no transport: line, and reads as what it is", () => {
  const starters = [
    ...toolStarter("crm", "http"),
    ...toolStarter("job", "script", "python"),
    ...toolStarter("srv", "mcp"),
    ...graphqlToolStarter("gql"),
    ...websocketToolStarter("ws"),
    ...grpcToolStarter("rpc"),
  ].filter((f) => f.file.endsWith(".md"));
  const want: Record<string, string> = {
    crm: "An API · HTTP", job: "Your code · Python", srv: "An MCP server",
    gql: "An API · GraphQL", ws: "An API · WebSocket", rpc: "An API · gRPC",
  };
  assert.equal(starters.length, 6);
  for (const f of starters) {
    const name = /^tools\/([^/]+)\/tool\.md$/.exec(f.file)?.[1];
    assert.ok(name, `${f.file} is a folder tool`);
    const { data, content } = matter(f.content);
    assert.equal("transport" in data, false, `${f.file} writes no transport:`);
    assert.equal(toolSortLabel(toolSort(data, content)), want[name!], f.file);
    assert.ok(parseToolDef(data, name!, content), `${f.file} loads`);
    const found = scanFiles([agent(), { path: f.file, content: f.content }]).filter((x) => x.rule.startsWith("tool/"));
    assert.deepEqual(found.map((x) => x.rule), [], `${f.file} draws no tool/ finding`);
  }
  assert.equal(KINDS.tools.file("x"), "tools/x/tool.md");
});

test("the editor no longer offers transport:", () => {
  const vocab = { agents: [], flows: [], tools: [], skills: [], secrets: [], types: [] };
  const text = "---\nname: x\n";
  const offered = (completionsAt("tools/t/tool.md", text, text.length, vocab)?.items ?? []).map((c) => c.label);
  assert.equal(offered.includes("transport"), false);
  assert.ok(offered.includes("run"));
});

test("a url: beside run: stays an MCP server, as the runner reads it; an old transport: still decides (13 Dec 2026)", () => {
  assert.equal(toolSort({ url: "https://x/mcp", run: "run.py" })?.sort, "mcp");
  assert.equal(toolSort({ transport: "script", url: "https://x/mcp", run: "run.py" })?.sort, "code");
  assert.equal(toolSort({ run: "run.py" })?.sort, "code");
});

test("flow migration checks distinguish stdin text, pattern text and file operands", () => {
  assert.deepEqual(retiredFlowPaths({ run: "cat <<< 'scripts/example.py'" }), []);
  assert.deepEqual(retiredFlowPaths({ run: "cat < 'scripts/example.py'" }), ["scripts/example.py"]);
  for (const option of ["-f scripts/list", "--file scripts/list", "--file=scripts/list"]) {
    assert.deepEqual(retiredFlowPaths({ verify: "grep -q " + option + " results" }), ["scripts/list"]);
  }
  assert.deepEqual(retiredFlowPaths({ verify: "grep -e scripts/pattern results" }), []);
});

test("inline and folder MCP migration checks find interpreter entry points after flags", () => {
  const server = { command: "node", args: ["--enable-source-maps", "--conditions", "dev", "scripts/server.mjs"] };
  assert.equal(retiredInlineMcpPaths({ server }).length, 1);
  assert.match(retiredToolPath("tools/server/tool.md", server, "")!, /scripts\/server.mjs/);
  assert.deepEqual(retiredInlineMcpPaths({ server: { command: "node", args: ["-e", "scripts/literal"] } }), []);
});
