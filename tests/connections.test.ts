// A project's outward connections, read from its files (In/Out doors, 6 Dec 2026).
import test from "node:test";
import assert from "node:assert/strict";
import { projectConnections, shownProgram, shownUrl, readsConnections } from "../src/connections.ts";

const f = (path: string, front: string, body = "Work.\n") => ({ path, content: `---\n${front}\n---\n\n${body}` });

test("remotes, MCP servers, APIs and sites, each with the agents that name it; never a secret's value", () => {
  const c = projectConnections([
    f("agents/a/agent.md", [
      "name: a",
      "remotes: [{name: checker, card: \"https://agents.example.com/.well-known/agent-card.json\", secret: CHECKER_KEY}]",
      "mcpServers:",
      "  docs: {url: \"https://user:pw@mcp.example.com/mcp?token=abc\", headers: {Authorization: \"Bearer ${MCP_KEY}\"}}",
      "  local: {command: \"/usr/bin/npx -y @x/server --key sk-123\"}",
      "apis: [{name: crm, base: \"https://api.crm.test/v2?key=zzz\", methods: [GET, POST], headers: {X-Key: \"${CRM}\"}}]",
      "tools: [search-tool, \"[[gql]]\"]",
      "network: [api.extra.test]",
    ].join("\n")),
    f("agents/b/agent.md", "name: b\ntools: [gql]"),
    f("tools/gql/tool.md", "name: gql\ntransport: graphql\nurl: https://graph.example.com/graphql"),
    f("tools/mcp-tool/tool.md", "name: mcp-tool\ntransport: mcp\nurl: https://tools.example.com/mcp"),
    f("AGENTS.md", "name: desk\nnetwork: [shared.example.com]"),
    f("knowledge/x.md", "mcpServers: {nope: {url: https://no.example.com}}"),
  ]);
  assert.deepEqual(c.remotes.map((r) => [r.name, r.origin, r.secret, r.agents]), [["checker", "https://agents.example.com", "CHECKER_KEY", ["a"]]]);
  const docs = c.mcpServers.find((m) => m.name === "docs")!;
  assert.equal(docs.target, "https://mcp.example.com");
  assert.equal(docs.authenticated, true);
  const local = c.mcpServers.find((m) => m.name === "local")!;
  assert.deepEqual([local.transport, local.target], ["stdio", "npx"]);
  assert.deepEqual(c.mcpServers.find((m) => m.name === "mcp-tool")?.agents, [], "a tool nobody grants is listed with no agents");
  assert.ok(!c.mcpServers.some((m) => m.name === "nope"), "knowledge is not configuration");
  const crm = c.apis.find((a) => a.name === "crm")!;
  assert.deepEqual([crm.kind, crm.target, crm.methods, crm.authenticated, crm.agents], ["http", "https://api.crm.test", ["GET", "POST"], true, ["a"]]);
  assert.deepEqual(c.apis.find((a) => a.name === "gql")?.agents.sort(), ["a", "b"]);
  assert.equal(c.apis.find((a) => a.name === "gql")?.kind, "graphql");
  assert.deepEqual(c.sites, [{ host: "api.extra.test", from: ["a"] }, { host: "shared.example.com", from: ["project"] }]);
  const all = JSON.stringify(c);
  for (const leak of ["pw", "token=abc", "sk-123", "zzz", "Bearer", "${CRM}"]) assert.ok(!all.includes(leak), leak);
});

test("a project's tool shadows the team's; the team's own network is from team", () => {
  const c = projectConnections([
    f("library/tools/t/tool.md", "name: t\ntransport: mcp\nurl: https://team.example.com/mcp"),
    f("tools/t/tool.md", "name: t\ntransport: mcp\nurl: https://own.example.com/mcp"),
    f("agents/a/agent.md", "name: a\ntools: [t]"),
    f("team/AGENTS.md", "network: [team.example.com]"),
  ]);
  assert.deepEqual(c.mcpServers.map((m) => m.target), ["https://own.example.com"]);
  assert.deepEqual(c.sites, [{ host: "team.example.com", from: ["team"] }]);
});

test("a broken file is skipped, URLs are shown bare, and the files read are named", () => {
  assert.deepEqual(projectConnections([{ path: "agents/x/agent.md", content: "---\nname: [\n---\n" }]), { remotes: [], mcpServers: [], apis: [], sites: [] });
  assert.equal(shownUrl("https://a:b@h.test:8443/p/q?x=1#f"), "https://h.test:8443", "origin only: a path may hold a token");
  assert.equal(shownUrl("${BASE}/hooks/tok"), "${BASE}");
  assert.equal(shownUrl("javascript:alert(1)"), "");
  assert.ok(readsConnections("agents/a/agent.md") && readsConnections("tools/t/tool.md") && readsConnections("AGENTS.md"));
  assert.ok(!readsConnections("knowledge/AGENTS.md") && !readsConnections("storage/x.md"));
});

test("Codex round 1: origins only, no inline env, the runner's grants, declared names, odd YAML", () => {
  const c = projectConnections([
    { path: "agents/a/agent.md", content: "---\nname: a\ntools: [crm, read]\ndisallowedTools: [crm]\nmcpServers:\n  loc: {command: \"TOKEN=marker launcher --key x\"}\n  web: {url: \"https://u:p@mcp.example.com/hooks/marker?k=v\"}\n  bad: {url: \"user@host/marker\"}\n---\nx\n" },
    { path: "agents/b/agent.md", content: "---\nname: b\ntools: [\"[[crm]]\"]\nnetwork:\n  level: &a [*a]\n---\nx\n" },
    { path: "tools/client.md", content: "---\nname: crm\ntransport: http\nbase: https://api.crm.test/v1/secretpath\nnetwork: [not.a.script]\n---\n" },
  ]);
  const json = JSON.stringify(c);
  for (const leak of ["marker", "secretpath", "u:p", "k=v"]) assert.ok(!json.includes(leak), leak);
  assert.equal(c.mcpServers.find((m) => m.name === "loc")!.target, "launcher");
  assert.equal(c.mcpServers.find((m) => m.name === "web")!.target, "https://mcp.example.com");
  assert.equal(c.mcpServers.find((m) => m.name === "bad")!.target, "");
  const crm = c.apis.find((a) => a.name === "crm")!;
  assert.deepEqual(crm.agents, ["b"], "a denies it; b links it");
  assert.ok(!c.sites.some((s) => s.host === "not.a.script"), "only a script tool's network: opens sites");
  assert.equal(shownProgram('LABEL="one SAMPLE middle" launcher'), "program");
});

test("Codex round 2: a cyclic network level is a problem, not a throw; an inline MCP entry replaces the granted one", async () => {
  const { readNetwork } = await import("../src/network.ts");
  const cyc: unknown[] = []; cyc.push(cyc);
  assert.doesNotThrow(() => readNetwork({ level: cyc }));
  const c = projectConnections([
    { path: "agents/a/agent.md", content: "---\nname: a\ntools: [crm]\nmcpServers:\n  crm: {url: https://own.example.com/mcp}\n---\nx\n" },
    { path: "library/tools/crm/tool.md", content: "---\nname: crm\ntransport: mcp\nurl: https://team.example.com/mcp\n---\n" },
    { path: "tools/crm.md", content: "---\ndescription: unreadable, no transport\n---\n" },
  ]);
  const crm = c.mcpServers.filter((m) => m.name === "crm");
  assert.deepEqual(crm.map((m) => [m.target, m.agents]), [["https://own.example.com", ["a"]], ["https://team.example.com", []]].sort());
});

