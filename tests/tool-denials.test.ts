// disallowedTools: takes away what it names, read the way tools: grants
// (owner, 5 Dec 2026: "fix it"). Before, only exact SDK names, install, text
// and symbols were removed: a group name (code, write, search, history,
// desks, ask, peers) or an own tool by name matched nothing and stayed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolDenials, deniedRef } from "../src/tool-names.ts";
import { agentReach, reachWidening } from "../src/a2a-reach.ts";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "denials-"));
process.env.FOLDRUN_DATA = data;
const ws = path.join(data, "acme", "workspaces", "desk");
fs.mkdirSync(path.join(ws, "tools"), { recursive: true });
fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
// An own script tool that needs a secret, and one named like a platform group.
fs.writeFileSync(path.join(ws, "tools", "send.md"), "---\ntransport: script\nname: send\ndescription: Sends one email.\nrun: send.mjs\ninterpreter: node\nsecrets: [SEND_KEY]\n---\n");
fs.writeFileSync(path.join(ws, "tools", "send.mjs"), "console.log('sent')\n");
fs.writeFileSync(path.join(ws, "tools", "search.md"), "---\ntransport: script\nname: search\ndescription: Our own search.\nrun: search.mjs\ninterpreter: node\n---\n");
fs.writeFileSync(path.join(ws, "tools", "search.mjs"), "console.log('x')\n");
const mk = (name: string, front: string) => {
  const d = path.join(ws, "agents", name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "agent.md"), `---\nname: ${name}\n${front}---\n\nWork.\n`);
  return d;
};
type Ctx = { allowed: string[]; missingSecrets: string[]; peers: boolean };
const ctx = async (d: string) => {
  const { agentContext } = await import("../src/runner.ts");
  return agentContext(d, "acme", [], {}, null, true) as unknown as Ctx;
};
const GRANT = "tools: [write, code, search, history, desks, ask, peers, text, symbols]\n";

test("toolDenials: a group by its bare name, what it adds; an own tool by link or name", () => {
  const d = toolDenials(["code", "write", "read", "files", "search", "[[crm]]", "slugify", "Bash"]);
  assert.deepEqual([...d.sdk].sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Write", "slugify"].sort());
  assert.deepEqual([...d.platform].sort(), ["search"]);
  assert.deepEqual([...d.own].sort(), ["crm", "slugify"]);
  assert.deepEqual([...toolDenials(["write"]).sdk].sort(), ["Edit", "Write"], "write takes writing away, reading stays");
});

test("each group named in disallowedTools: is taken away, and only it", async () => {
  const all = (await ctx(mk("all", GRANT))).allowed;
  const expect: Record<string, RegExp> = {
    code: /^Bash$/, write: /^(Write|Edit)$/, search: /foldrun_search__/, history: /foldrun_history__/,
    desks: /foldrun_desks__/, ask: /foldrun_ask__/, peers: /foldrun_peers__/, text: /foldrun_text__/, symbols: /foldrun_symbols__/,
  };
  for (const [group, re] of Object.entries(expect)) {
    const left = (await ctx(mk(`no-${group}`, `${GRANT}disallowedTools: [${group}]\n`))).allowed;
    const gone = all.filter((t) => !left.includes(t));
    assert.ok(gone.length > 0, `${group} took nothing away`);
    assert.ok(gone.every((t) => re.test(t)), `${group} took ${gone.join(", ")}`);
  }
});

test("an own tool denied by name or link is never set up: not allowed, its secret not wanted", async () => {
  const granted = await ctx(mk("send-on", "tools: [send]\n"));
  assert.ok(granted.allowed.some((t) => /send/.test(t)));
  assert.ok(granted.missingSecrets.includes("SEND_KEY"), "granted, it wants its secret");
  for (const deny of ["send", "\"[[send]]\""]) {
    const off = await ctx(mk(`send-off-${deny.length}`, `tools: [send]\ndisallowedTools: [${deny}]\n`));
    assert.ok(!off.allowed.some((t) => /send/.test(t)), `${deny}: ${off.allowed.join(" ")}`);
    assert.ok(!off.missingSecrets.includes("SEND_KEY"), `${deny}: its secret is not asked for`);
  }
});

test("bare search denies the platform's search; [[search]] denies the project's own", async () => {
  const both = "tools: [search, \"[[search]]\"]\n";
  const on = (await ctx(mk("both", both))).allowed;
  const ownName = on.find((t) => /search/.test(t) && !/foldrun_search__/.test(t));
  assert.ok(ownName && on.some((t) => /foldrun_search__/.test(t)), on.join(" "));
  const noPlatform = (await ctx(mk("no-platform", `${both}disallowedTools: [search]\n`))).allowed;
  assert.ok(!noPlatform.some((t) => /foldrun_search__/.test(t)) && noPlatform.includes(ownName!));
  const noOwn = (await ctx(mk("no-own", `${both}disallowedTools: ["[[search]]"]\n`))).allowed;
  assert.ok(noOwn.some((t) => /foldrun_search__/.test(t)) && !noOwn.includes(ownName!));
});

test("A2A reach reads denials as the runner does: loosening one is a widening", () => {
  const before = agentReach({ tools: ["search", "code"], disallowedTools: ["search", "code"] });
  assert.ok(!before.tools.includes("search") && !before.runsCode);
  const after = agentReach({ tools: ["search", "code"], disallowedTools: ["[[search]]", "Bash"] });
  assert.ok(after.tools.includes("search"), "bare search is granted again");
  assert.ok(reachWidening(before, after).length > 0, "and that is reported");
  assert.equal(agentReach({ tools: ["code"], disallowedTools: ["code"] }).runsCode, false);
  assert.ok(!agentReach({ tools: ["read"], disallowedTools: ["install"] }).tools.includes("install"));
});

test("web denied: its provider's key is not wanted; [[x]] and x are different reach", async () => {
  const on = await ctx(mk("web-on", "tools: [web]\nweb: {search: exa}\n"));
  assert.ok(on.missingSecrets.includes("EXA_API_KEY"), on.missingSecrets.join(" "));
  const off = await ctx(mk("web-off", "tools: [web]\nweb: {search: exa}\ndisallowedTools: [web]\n"));
  assert.ok(!off.missingSecrets.includes("EXA_API_KEY"), off.missingSecrets.join(" "));
  const own = agentReach({ tools: ["search", "[[search]]"], disallowedTools: ["search"] });
  const both = agentReach({ tools: ["search", "[[search]]"] });
  assert.deepEqual(reachWidening(own, both), ["tools search"], "platform search added is a widening");
});

test("a subagent's denials reach the SDK as SDK names only", async () => {
  const { toolDenials: td } = await import("../src/tool-names.ts");
  assert.deepEqual([...td(["[[Bash]]", "code"]).sdk], ["Bash"]);
  assert.deepEqual([...td(["[[Bash]]"]).sdk], [], "a link denies the own tool, not the SDK's");
});

test("grantedOwnToolNames: what is set up, built, prefetched and given network", async () => {
  const { grantedOwnToolNames } = await import("../src/tool-names.ts");
  assert.deepEqual(grantedOwnToolNames({ tools: ["send", { crm: "ask" }, "[[search]]", "search"], disallowedTools: ["send"] }), ["crm", "search"], "denied out; ask-mode stays; [[search]] is own");
  assert.deepEqual(grantedOwnToolNames({ tools: ["[[search]]"], disallowedTools: ["search"] }), ["search"], "bare search denies the platform's, not the link");
  assert.deepEqual(grantedOwnToolNames({ tools: ["[[search]]"], disallowedTools: ["[[search]]"] }), []);
});

test("reach: [[mailer]] is mailer, [[web]] reads the web; a denied tool is not listed or reused", async () => {
  assert.deepEqual(reachWidening(agentReach({ tools: ["mailer"] }), agentReach({ tools: ["[[mailer]]"] })), [], "a spelling is no widening");
  assert.deepEqual(agentReach({ tools: ["[[web]]"] }).network, agentReach({ tools: ["web"] }).network, "[[web]] reads the web as web does");
  const { reuseAgentProblem } = await import("../src/step-reuse.ts");
  assert.equal(reuseAgentProblem({ tools: ["read", "[[mailer]]"], disallowedTools: ["install", "[[mailer]]"] }), null, "a denied own tool is no capability");
  assert.match(reuseAgentProblem({ tools: ["read", "[[mailer]]"], disallowedTools: ["install"] }) ?? "", /own tools/);
  const { listAgents } = await import("../src/store.ts");
  mk("lists", "tools: [send, web]\ndisallowedTools: [send, web]\n");
  const row = listAgents("acme", "desk").find((a) => a.name === "lists")!;
  assert.deepEqual(row.ownTools, [], "denied tools are not the agent's");
});

test("[[Bash]] denied leaves the SDK's Bash; reach sees bare Bash and bare web's extras", async () => {
  const left = (await ctx(mk("own-bash-denied", "tools: [Bash]\ndisallowedTools: [\"[[Bash]]\"]\n"))).allowed;
  assert.ok(left.includes("Bash"), left.join(" "));
  assert.ok(reachWidening(agentReach({ tools: ["[[Bash]]"] }), agentReach({ tools: ["[[Bash]]", "Bash"] })).length > 0, "bare Bash added is a widening");
  assert.ok(reachWidening(agentReach({ tools: ["[[web]]"] }), agentReach({ tools: ["web"] })).some((w) => /Read/.test(w)), "bare web adds Read");
  const { reuseAgentProblem } = await import("../src/step-reuse.ts");
  assert.match(reuseAgentProblem({ tools: ["read", { "[[mailer]]": "ask" }], disallowedTools: ["install"] }) ?? "", /own tools/);
});

test("a web provider's own tool is reach only when set; a denied web keeps its action limits", async () => {
  const plain = agentReach({ tools: ["web"] });
  assert.ok(plain.tools.includes("Read") && !plain.tools.includes("WebSearch (provider)"));
  assert.ok(reachWidening(plain, agentReach({ tools: ["web"], web: { search: "zai" } })).some((w) => /WebSearch/.test(w)), "a provider's search added widens");
  const { agentContext } = await import("../src/runner.ts");
  const d = mk("web-denied-actions", "tools: [web]\nweb: {actions: [search], search: exa}\ndisallowedTools: [web]\n");
  const c = agentContext(d, "acme", [], {}, null, true) as unknown as { web: { actions: string[] | null }; missingSecrets: string[] };
  assert.deepEqual(c.web.actions, ["search"], "a denied web keeps web.actions");
  assert.ok(!c.missingSecrets.includes("EXA_API_KEY"), "and drops its provider's key");
});

test("round 5: a lifted denial on an ask-mode tool widens; the Tools page counts only what is granted", async () => {
  const toolDefs = new Map<string, Record<string, unknown>>([["mailer", { transport: "script", run: "m.mjs" }]]);
  const before = agentReach({ tools: [{ mailer: "ask" }], disallowedTools: ["mailer"] }, { toolDefs });
  const after = agentReach({ tools: [{ mailer: "ask" }] }, { toolDefs });
  assert.ok(reachWidening(before, after).some((w) => /mailer/.test(w)), reachWidening(before, after).join(" | "));
  assert.ok(!agentReach({ tools: ["web"], web: { search: { name: "zai", safesearch: "invalid" } } }).tools.includes("WebSearch (provider)"), "a settings error withholds the provider tool");
  const { grantedBuiltinNames } = await import("../src/tool-names.ts");
  assert.deepEqual(grantedBuiltinNames({ tools: ["search", "code", "write", "read"], disallowedTools: ["search", "Bash", "write"] }), ["read"]);
  const { listAgents } = await import("../src/store.ts");
  const script = "scripts:\n  - name: web\n    run: web.mjs\n";
  mk("inline-web-on", script);
  mk("inline-web-off", `${script}disallowedTools: [web]\n`);
  const level = (n: string) => (listAgents("acme", "desk").find((a) => a.name === n)! as unknown as { network: { level: string } }).network.level;
  assert.notEqual(level("inline-web-on"), "open", "a retired scripts: grant cannot open the network");
  assert.notEqual(level("inline-web-off"), "open", "denied, it does not");
  const { agentContext } = await import("../src/runner.ts");
  assert.throws(() => agentContext(path.join(ws, "agents", "inline-web-off"), "acme", [], {}, null, true), /tool\/scripts-field/);
  const { reuseAgentProblem } = await import("../src/step-reuse.ts");
  assert.match(reuseAgentProblem({ tools: ["read", { mailer: "ask" }], disallowedTools: ["install"] }) ?? "", /own tools/, "a bare ask-mode own tool counts");
  assert.equal(reuseAgentProblem({ tools: ["read", { mailer: "ask" }], disallowedTools: ["install", "mailer"] }), null);
});

test("round 7: a script denied as written; [[read]] is own; a guardrail denial plans no runtime", async () => {
  const { reuseAgentProblem } = await import("../src/step-reuse.ts");
  assert.match(reuseAgentProblem({ tools: ["read", "[[read]]"], disallowedTools: ["install"] }) ?? "", /own tools \(read\)/);
  assert.equal(reuseAgentProblem({ tools: ["read"], scripts: [{ name: "x", run: "x.mjs" }], disallowedTools: ["install", "x"] }), null, "a denied inline script is no capability");
  fs.writeFileSync(path.join(ws, "tools", "pkg.md"), "---\ntransport: script\nname: pkg\ndescription: Needs a package.\nrun: pkg.py\ninterpreter: python\nruntime:\n  packages: [requests]\n---\n");
  fs.writeFileSync(path.join(ws, "tools", "pkg.py"), "print(1)\n");
  const { agentRuntimeSpec } = await import("../src/runner.ts");
  const on = agentRuntimeSpec("acme", "desk", mk("pkg-on", "tools: [pkg]\n"));
  const off = agentRuntimeSpec("acme", "desk", mk("pkg-off", "tools: [pkg]\nguardrail:\n  disallowedTools: [pkg]\n"));
  assert.ok(JSON.stringify(on).includes("requests"), JSON.stringify(on));
  assert.ok(!JSON.stringify(off ?? {}).includes("requests"), JSON.stringify(off));
});

test("round 8: an unseen ask-mode tool restored widens; a provider tool is not the project's; a broken agent does not stop the plan", async () => {
  const before = agentReach({ tools: [{ docs: "ask" }], disallowedTools: ["docs"] });
  assert.ok(reachWidening(before, agentReach({ tools: [{ docs: "ask" }] })).some((w) => /docs/.test(w)));
  const proj = agentReach({ tools: ["web", "[[WebSearch]]"] });
  assert.ok(reachWidening(proj, agentReach({ tools: ["web", "[[WebSearch]]"], web: { search: "zai" } })).some((w) => /WebSearch \(provider\)/.test(w)));
  const { agentRuntimeSpec } = await import("../src/runner.ts");
  assert.doesNotThrow(() => agentRuntimeSpec("acme", "desk", mk("broken-yaml", "tools: [\n")));
});

test("round 9: an SDK denial of WebSearch is reach; a denied outward tool or ask raises no warning", async () => {
  const off = agentReach({ tools: ["web"], web: { search: "zai" }, disallowedTools: ["WebSearch"] });
  assert.ok(reachWidening(off, agentReach({ tools: ["web"], web: { search: "zai" } })).some((w) => /WebSearch \(provider\)/.test(w)));
  const { grantedBuiltinNames } = await import("../src/tool-names.ts");
  assert.deepEqual(grantedBuiltinNames({ tools: ["ask"], disallowedTools: ["ask"] }), []);
});

test("round 10: a label is not a denial; [[search]] added is said once", () => {
  const r = agentReach({ tools: ["web"], web: { search: "zai" }, disallowedTools: ["WebSearch (provider)"] });
  assert.ok(r.tools.includes("WebSearch (provider)"));
  const toolDefs = new Map<string, Record<string, unknown>>([["search", { transport: "script", run: "s.mjs" }]]);
  const w = reachWidening(agentReach({ tools: [] }, { toolDefs }), agentReach({ tools: ["[[search]]"] }, { toolDefs }));
  assert.deepEqual(w.filter((x) => x.startsWith("tools")), ["tools [[search]]"], w.join(" | "));
});

test("WebSearch denied leaves [[WebSearch]]", () => {
  const d = toolDenials(["WebSearch"]);
  assert.ok(d.sdk.has("WebSearch") && !d.own.has("WebSearch"));
  assert.equal(deniedRef({ name: "WebSearch", linked: true }, d), false);
});

test("round 12: an ask-mode web tool's actions are reach; WebSearch denied keeps [[WebSearch]] in reach", () => {
  const a = agentReach({ tools: [{ web: "ask" }], web: { actions: ["search"] } });
  const b = agentReach({ tools: [{ web: "ask" }], web: { actions: ["search", "fetch"] } });
  assert.ok(reachWidening(a, b).some((w) => /network/.test(w)), reachWidening(a, b).join(" | "));
  assert.deepEqual(reachWidening(agentReach({ tools: ["[[WebSearch]]"], disallowedTools: ["WebSearch"] }), agentReach({ tools: ["[[WebSearch]]"] })), []);
});

test("round 13: Bash named and denied runs no code; grantedToolSet expands groups", async () => {
  assert.equal(agentReach({ tools: ["Bash"], disallowedTools: ["Bash"] }).runsCode, false);
  assert.equal(agentReach({ tools: ["code"], disallowedTools: ["code"] }).runsCode, false);
  assert.ok(reachWidening(agentReach({ tools: ["Bash"], disallowedTools: ["Bash"] }), agentReach({ tools: ["Bash"] })).length > 0);
  const { grantedToolSet } = await import("../src/tool-names.ts");
  assert.deepEqual([...grantedToolSet({ tools: ["write"], disallowedTools: ["read", "install"] })].sort(), ["Edit", "Write"]);
  assert.deepEqual([...grantedToolSet({ tools: ["write"], disallowedTools: ["write", "install"] })].sort(), ["Glob", "Grep", "Read"]);
  assert.deepEqual([...grantedToolSet({ tools: ["[[read]]", "search"], disallowedTools: ["install"] })].sort(), ["[[read]]", "search"]);
});

test("round 14: the own-sandbox comparison counts install and plan mode", async () => {
  const { grantedToolSet } = await import("../src/tool-names.ts");
  assert.ok(grantedToolSet({ tools: ["read"] }).has("install"));
  assert.ok(!grantedToolSet({ tools: ["read"], disallowedTools: ["install"] }).has("install"));
  assert.deepEqual([...grantedToolSet({ tools: ["code", "search"], permissionMode: "plan" })].sort(), ["Glob", "Grep", "Read"], "plan resets to reading");
  assert.ok(!grantedToolSet({ tools: ["read"], disallowedTools: ["mcp__foldrun_install__install"] }).has("install"));
  assert.ok(grantedToolSet({ tools: ["web"] }).has("Read") && !grantedToolSet({ tools: ["web"], disallowedTools: ["Read"] }).has("Read"));
});

test("round 16: a direct provider's host and install's exact denial are reach; ask-mode web adds no Read", async () => {
  const off = agentReach({ web: { search: "exa" }, secrets: ["EXA_API_KEY"], disallowedTools: ["web"] });
  const on = agentReach({ web: { search: "exa" }, secrets: ["EXA_API_KEY"] });
  assert.ok(on.network.hosts.length > off.network.hosts.length || on.network.level !== off.network.level, JSON.stringify([off.network, on.network]));
  const x = agentReach({ tools: ["read", "install"], disallowedTools: ["mcp__foldrun_install__install"] });
  assert.ok(!x.tools.includes("install"), x.tools.join(" "));
  const { grantedToolSet } = await import("../src/tool-names.ts");
  assert.ok(!grantedToolSet({ tools: [{ web: "ask" }] }).has("Read"));
});

test("round 17: a browser vendor is not leased; an MCP tool named web opens nothing; install's exact denial holds in the scan", async () => {
  const b = agentReach({ web: { browse: "browserbase" } });
  assert.deepEqual(b.network.hosts, agentReach({}).network.hosts);
  const toolDefs = new Map<string, Record<string, unknown>>([["web", { transport: "mcp", url: "https://mcp.example.com/x" }]]);
  assert.notEqual(agentReach({ tools: [{ web: "ask" }] }, { toolDefs }).network.level, "open");
  const { grantedToolSet } = await import("../src/tool-names.ts");
  assert.ok(!grantedToolSet({ tools: ["install"], disallowedTools: ["mcp__foldrun_install__install"] }).has("install"));
});

test("round 18: a transport is read as the runner reads it; an exactly denied group member is reach", async () => {
  const sc = new Map<string, Record<string, unknown>>([["web", { transport: "Script", run: "w.mjs" }]]);
  const a = agentReach({ tools: ["web"], web: { actions: ["search"] } }, { toolDefs: sc });
  const b = agentReach({ tools: ["web"], web: { actions: ["search", "fetch"] } }, { toolDefs: sc });
  assert.ok(reachWidening(a, b).some((w) => /network/.test(w)), reachWidening(a, b).join(" | "));
  const urlOnly = new Map<string, Record<string, unknown>>([["web", { url: "https://mcp.example.com/x" }]]);
  assert.notEqual(agentReach({ tools: ["web"], web: { actions: ["fetch"] } }, { toolDefs: urlOnly }).network.level, "open");
  const off = agentReach({ tools: ["symbols"], disallowedTools: ["mcp__foldrun_symbols__symbols"] });
  assert.ok(reachWidening(off, agentReach({ tools: ["symbols"] })).some((w) => /symbols/.test(w)), "lifting an exact denial widens");
  assert.deepEqual(reachWidening(agentReach({ tools: ["peers"] }), agentReach({ tools: ["peers"], disallowedTools: ["mcp__foldrun_peers__session_send"] })), [], "adding one narrows");
  const rv = agentReach({ tools: ["review"], disallowedTools: ["code_review"] });
  assert.ok(reachWidening(rv, agentReach({ tools: ["review"] })).length > 0, "the second-model spelling too");
  const { grantedBuiltinNames } = await import("../src/tool-names.ts");
  assert.deepEqual(grantedBuiltinNames({ tools: ["ask"], disallowedTools: ["mcp__foldrun_ask__ask_person"] }), []);
  const files = [
    { path: "agents/boss/agent.md", content: "---\nname: boss\ntools: [peers]\ndisallowedTools: [mcp__foldrun_peers__session_send]\nsubagents: [kid]\n---\nB.\n" },
    { path: "agents/kid/agent.md", content: "---\nname: kid\ntools: [peers]\nsandbox: own\n---\nK.\n" },
  ];
  const { scanFiles } = await import("../src/scan.ts");
  assert.ok(scanFiles(files).some((f) => f.rule === "security/subagent-own-sandbox"), "the child keeps what the parent denies");
  const narrower = [files[1], { ...files[0], path: "agents/boss/agent.md" }].map((f) => f.path.includes("kid") ? { ...f, content: f.content.replace("sandbox: own", "sandbox: own\ndisallowedTools: [mcp__foldrun_peers__session_send]") } : f);
  assert.ok(!scanFiles(narrower).some((f) => f.rule === "security/subagent-own-sandbox"), "a child as narrow is not wider");
});

test("round 20: a denial reworded is no widening; install's exact denial lets a step be reused", async () => {
  const a = agentReach({ tools: ["symbols"], disallowedTools: ["mcp__foldrun_symbols__symbols"] });
  assert.deepEqual(reachWidening(a, agentReach({ tools: ["symbols"], disallowedTools: ["symbols"] })), []);
  const { reuseAgentProblem } = await import("../src/step-reuse.ts");
  assert.equal(reuseAgentProblem({ tools: ["read"], disallowedTools: ["mcp__foldrun_install__install"] }), null);
});

test("round 21: a web.md the runner would drop counts as the gallery's script", () => {
  const bad = new Map<string, Record<string, unknown>>([["web", { name: "web" }]]);
  const a = agentReach({ tools: ["web"], web: { actions: ["search"] } }, { toolDefs: bad });
  const b = agentReach({ tools: ["web"], web: { actions: ["search", "fetch"] } }, { toolDefs: bad });
  assert.ok(reachWidening(a, b).some((w) => /network/.test(w)), reachWidening(a, b).join(" | "));
});

test("old second-model names deny the renamed tools only as bare restrictions", async () => {
  const { scanFiles } = await import("../src/scan.ts");
  for (const [old, current] of [["foldrun_debate", "model_debate"], ["foldrun_review", "code_review"]] as const) {
    assert.ok(toolDenials(old).sdk.has(current));
    assert.ok(!toolDenials(`[[${old}]]`).sdk.has(current));
    const findings = scanFiles([{ path: "agents/test/agent.md", content: `---\nname: test\ndisallowedTools: [${old}]\nlimits: {${old}: 1}\n---\nWork.\n` }]);
    for (const key of ["disallowedTools", "limits"]) {
      assert.ok(findings.some((f) => f.message.includes(key) && f.message.includes(old) && f.message.includes(current)));
    }
  }
});

test("an exact Generate denial removes the group from both effective grants", async () => {
  const { grantedBuiltinNames, grantedToolSet } = await import("../src/tool-names.ts");
  const agent = { tools: ["generate"], disallowedTools: ["mcp__foldrun_generate__generate"] };
  assert.deepEqual(grantedBuiltinNames(agent), []);
  assert.ok(!grantedToolSet(agent).has("generate"));
});
