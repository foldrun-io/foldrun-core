// One title per tool: every name has a plain title, no name sits in two rows,
// a command is "Run" everywhere, and toolPlace says one of four places.
//
//   node --test tests/tool-titles.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { TOOL_TITLES, toolTitle, toolPlace, toolTag, toolRowsForGrant, nameInWords } from "../src/tool-titles.ts";

const KODER = ["Bash", "bash", "bash_outside", "Read", "Write", "Edit", "Glob", "Grep", "Symbols", "cloud_jobs", "web", "web_search", "web_fetch", "session_send", "agent", "ask_person", "todo_write", "todo_read", "foldrun_extract", "foldrun_debate", "foldrun_review", "web_browse", "docs_read"];
const PLATFORM = ["MultiEdit", "NotebookEdit", "LS", "install", "extract_text", "docs", "video", "foldrun_generate", "debate", "review", "ask", "peers_list", "peers_message", "recall_runs", "read_run", "recall_desk_runs", "read_desk_run", "search_files", "TodoWrite", "Agent", "Task", "delegate", "WebSearch", "WebFetch", "a2a_send", "a2a_status", "a2a_reply", "a2a_cancel"];
const SERVER = ["mcp__foldrun_text__extract_text", "mcp__foldrun_ask__ask_person", "mcp__foldrun_peers__peers_list", "mcp__foldrun_peers__peers_message", "mcp__foldrun_history__recall_runs", "mcp__foldrun_history__read_run", "mcp__foldrun_desks__recall_desk_runs", "mcp__foldrun_desks__read_desk_run", "mcp__foldrun_search__search_files", "mcp__foldrun_install__install"];

test("every name has a plain title, never a code name", () => {
  for (const n of [...KODER, ...PLATFORM, ...SERVER]) {
    const t = toolTitle(n);
    assert.notEqual(t.id, "other", `${n} has no row`);
    assert.ok(t.title && !t.title.includes("_") && !t.title.includes("mcp__"), `${n} → ${t.title}`);
    if (n.includes("_") || n.startsWith("mcp__")) assert.notEqual(t.title, n);
  }
});

test("an unknown name is its name in words", () => {
  assert.deepEqual(toolTitle("mcp__github__create_issue"), { id: "other", title: "Create issue", hue: "other" });
  assert.equal(toolTitle("my_own_tool").title, "My own tool");
  assert.equal(toolTitle("").title, "Tool");
  assert.equal(toolTitle(undefined).title, "Tool");
  assert.equal(nameInWords("mcp__a_b__do_thing"), "Do thing");
  assert.equal(toolTitle("mcp__other__read_run").id, "other"); // another server's tool is its own
});

test("no name appears in two rows, no id twice", () => {
  const seen = new Set<string>();
  for (const r of TOOL_TITLES) for (const n of r.names) { assert.ok(!seen.has(n), `${n} twice`); seen.add(n); }
  assert.equal(new Set(TOOL_TITLES.map((r) => r.id)).size, TOOL_TITLES.length);
});

test("a command and a cloud job are Run", () => {
  for (const n of ["Bash", "bash", "bash_outside", "cloud_jobs"]) assert.equal(toolTitle(n).title, "Run");
});

test("web and extract take their action from the input", () => {
  assert.equal(toolTitle("web_search").title, "Search the web");
  assert.equal(toolTitle("web_fetch").title, "Fetch");
  assert.equal(toolTitle("web_browse").title, "Browse");
  assert.equal(toolTitle("web", { action: "fetch" }).title, "Fetch");
  assert.equal(toolTitle("web", { url: "https://x.io" }).title, "Browse");
  assert.equal(toolTitle("foldrun_extract", { url: "https://x.io/a.mp3" }).title, "Transcribe");
  assert.equal(toolTitle("foldrun_extract", { url: "https://x.io/a.pdf" }).title, "Extract");
});

test("consult_<name> and call_<api> name their target", () => {
  assert.deepEqual(toolTitle("consult_reviewer"), { id: "consult", title: "Consult reviewer", hue: "other" });
  assert.equal(toolTitle("call_stripe").title, "Call stripe");
});

test("names the runner builds resolve to their rows", async () => {
  const { buildConsultTools } = await import("../src/agent-tools.ts");
  const { buildApiTools, typedToolName } = await import("../src/api-tools.ts");
  const { delegateToolNames } = await import("../src/delegate-tools.ts");
  const consult = buildConsultTools([{ name: "reviewer", systemPrompt: "", model: "m", effort: null }], {}, () => {});
  assert.deepEqual(consult.toolNames, ["mcp__foldrun_agents__consult_reviewer"]);
  assert.deepEqual(toolTitle(consult.toolNames[0]), { id: "consult", title: "Consult reviewer", hue: "other" });
  const api = buildApiTools("t", [{
    name: "stripe", base: "https://api.stripe.com", description: "", headers: {}, query: {}, methods: ["GET"],
    resolvedOperations: [{ id: "list_invoices", method: "GET", path: "/v1/invoices", summary: "", params: [], hasBody: false, bodyDescription: "" }],
  }], undefined, { env: {}, missing: [] });
  assert.ok(api.toolNames.includes("mcp__foldrun_apis__call_stripe"));
  assert.ok(api.toolNames.includes(`mcp__foldrun_apis__${typedToolName("stripe", "list_invoices")}`));
  assert.equal(toolTitle("mcp__foldrun_apis__call_stripe").id, "call");
  assert.equal(toolTitle("mcp__foldrun_apis__stripe_list_invoices").id, "api");
  const del = delegateToolNames([{ name: "reviewer", description: "" }]);
  assert.deepEqual(del, ["mcp__foldrun_delegate__delegate_reviewer"]);
  assert.deepEqual(toolTitle(del[0]), { id: "delegate", title: "Delegate reviewer", hue: "other" });
});

test("a custom server's tool does not take a built-in title", () => {
  assert.deepEqual(toolTitle("mcp__foldrun_custom__ask"), { id: "other", title: "Ask", hue: "other" });
  assert.equal(toolTitle("mcp__foldrun_ask__ask_person").title, "Ask you");
});

test("cloud_jobs always shows the tag cloud; a2a_send names the remote; video is a Generate grant", () => {
  assert.equal(toolTag("cloud_jobs", { wait: true }), "cloud");
  assert.equal(toolPlace("cloud_jobs", { wait: true }, {}), "outside sandbox");
  assert.equal(toolTitle("cloud_jobs").title, "Run");
  assert.equal(toolTag("Bash", {}, { sandboxed: true }), "sandbox");
  assert.equal(toolTitle("a2a_send", { remote: "invoice-checker" }).title, "Message invoice-checker");
  assert.equal(toolTitle("a2a_send").title, "Message");
  assert.deepEqual(toolRowsForGrant("video").map((r) => r.id), ["generate"]);
  assert.deepEqual(toolRowsForGrant("read").map((r) => r.id), ["read", "find", "search"]);
  assert.deepEqual(toolRowsForGrant("peers").map((r) => r.id), ["peers_list", "peers_message"]);
  assert.deepEqual(toolRowsForGrant("code").map((r) => r.id), ["run"]);
});

test("toolRowsForGrant: every TOOL_MAP entry returns the rows of the tools it expands to", async () => {
  const { TOOL_MAP } = await import("../src/tool-names.ts");
  for (const [grant, tools] of Object.entries(TOOL_MAP)) {
    const want = TOOL_TITLES.filter((r) => tools.some((t) => r.names.includes(t))).map((r) => r.id);
    assert.deepEqual(toolRowsForGrant(grant).map((r) => r.id), want, grant);
  }
  assert.deepEqual(toolRowsForGrant("write").map((r) => r.id), ["read", "find", "search", "write", "edit"]);
  assert.deepEqual(toolRowsForGrant("files").map((r) => r.id), ["read", "find", "search", "write", "edit"]);
  assert.deepEqual(toolRowsForGrant("bash").map((r) => r.id), ["run"]);
});

test("toolRowsForGrant: an exact SDK name grants its own row; unknown and inherited names give []", async () => {
  const { BUILTIN_TOOLS } = await import("../src/tool-names.ts");
  for (const name of BUILTIN_TOOLS) {
    const rows = toolRowsForGrant(name);
    assert.ok(rows.length > 0, name);
    assert.ok(rows.every((r) => r.names.includes(name)), name);
  }
  assert.deepEqual(toolRowsForGrant("Bash").map((r) => r.id), ["run"]);
  assert.deepEqual(toolRowsForGrant("Glob").map((r) => r.id), ["find"]);
  for (const g of ["constructor", "toString", "__proto__", "hasOwnProperty", "nope"]) {
    assert.deepEqual(toolRowsForGrant(g), [], g);
  }
});

test("toolTag: suppressed rows and cloud turns show no tag", () => {
  assert.equal(toolTag("Read", {}, { sandboxed: true }), "");
  assert.equal(toolTag("Bash", {}, { cloud: true }), "");
  assert.equal(toolTag("cloud_jobs", {}, { cloud: true }), "");
  assert.equal(toolTag("cloud_jobs", {}, {}), "cloud");
});

test("gallery docs under foldrun_scripts takes the docs row", () => {
  assert.deepEqual(toolTitle("mcp__foldrun_scripts__docs"), { id: "docs", title: "Read docs", hue: "read" });
});

test("gallery video under foldrun_scripts takes the generate row", () => {
  assert.deepEqual(toolTitle("mcp__foldrun_scripts__video"), { id: "generate", title: "Generate", hue: "other" });
});

test("a project's own script stays a plain readable title", () => {
  assert.deepEqual(toolTitle("mcp__foldrun_scripts__summarise"), { id: "other", title: "Summarise", hue: "other" });
  assert.equal(toolTitle("mcp__foldrun_scripts__generate").id, "other");
});

test("colours: read blue, change amber, run violet, web pink", () => {
  assert.equal(toolTitle("Read").hue, "read");
  assert.equal(toolTitle("Edit").hue, "change");
  assert.equal(toolTitle("Bash").hue, "run");
  assert.equal(toolTitle("web_search").hue, "web");
});

test("toolPlace: each place", () => {
  assert.equal(toolPlace("Bash", {}, { sandboxed: true }), "sandbox");
  assert.equal(toolPlace("Edit", {}, { sandboxed: true }), "sandbox");
  assert.equal(toolPlace("Bash", {}, { sandboxed: false }), "outside sandbox");
  assert.equal(toolPlace("bash_outside", {}, { sandboxed: true }), "outside sandbox");
  assert.equal(toolPlace("cloud_jobs", {}, {}), "cloud");
  assert.equal(toolPlace("cloud_jobs", { wait: true }, {}), "outside sandbox");
  assert.equal(toolPlace("session_send", {}, {}), "cloud");
  assert.equal(toolPlace("web", {}, { web: "here" }), "outside sandbox");
  assert.equal(toolPlace("web", {}, { web: "cloud" }), "cloud");
  assert.equal(toolPlace("web_search", {}, {}), "outside sandbox");
  assert.equal(toolPlace("Bash", {}, { cloud: true }), "cloud");
  assert.equal(toolPlace("web_search", {}, { server: true }), "cloud");
  assert.equal(toolPlace("todo_write", {}, {}), "");
  assert.equal(toolPlace("ask_person", {}, {}), "");
  assert.equal(toolPlace("mcp__x__y", {}, { mcp: () => "sandbox" }), "sandbox");
  assert.equal(toolPlace("mcp__x__y", {}, {}), "");
  assert.equal(toolPlace("agent", { where: "cloud" }, {}), "cloud");
  assert.equal(toolPlace("agent", {}, { sandboxed: true }), "sandbox");
  assert.equal(toolPlace("agent", {}, { sandboxed: false }), "outside sandbox");
  assert.equal(toolPlace("agent", {}, { agent: () => ({ where: "here", own: true }) }), "sandbox");
  assert.equal(toolPlace("agent", {}, { agent: () => null }), "");
});

test("the subpath is public", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.foldrun.publicApi.includes("./tool-titles"));
});

// The guard: every name core can give a model has a row. The names come from
// core's own lists, so a new built-in without a row fails here.
test("every tool name core gives a model has a row", async () => {
  const { BUILTIN_TOOLS, TOOL_MAP, PLATFORM_GROUPS, SECOND_MODEL_TOOLS } = await import("../src/tool-names.ts");
  const { INSTALL_TOOL } = await import("../src/install-tool.ts");
  const { ASK_TOOL, PEER_TOOLS } = await import("../src/operator.ts");
  const { SECOND_TOOL_NAMES } = await import("../src/second-tool.ts");
  const { SYMBOLS_TOOL } = await import("../src/symbols-tool.ts");
  const { TEXT_TOOL } = await import("../src/text-tool.ts");
  const { DELEGATE_TOOLS, DELEGATE_TOOL } = await import("../src/subagents.ts");
  const names = [
    ...BUILTIN_TOOLS,
    ...Object.values(TOOL_MAP).flat(),
    ...Object.values(SECOND_MODEL_TOOLS).map((t) => t.name),
    ...Object.values(SECOND_TOOL_NAMES),
    INSTALL_TOOL, ASK_TOOL, ...PEER_TOOLS, SYMBOLS_TOOL, TEXT_TOOL, ...DELEGATE_TOOLS, DELEGATE_TOOL,
  ];
  for (const n of names) assert.notEqual(toolTitle(n).id, "other", `${n} has no row in TOOL_TITLES`);
  // A platform group is a grant word: some row must carry it.
  const grants = new Set(TOOL_TITLES.map((r) => r.grant));
  for (const g of PLATFORM_GROUPS) assert.ok(grants.has(g), `group ${g} has no row`);
});

test("docs_read, the gateway's docs tool (FOL-303; foldrun's own docs too, FOL-628), is Read docs on foldrun's servers; foldrun_docs is gone with no alias", () => {
  assert.deepEqual(toolTitle("docs_read", { library: "next.js" }), { id: "docs", title: "Read docs", hue: "read" });
  assert.deepEqual(toolTitle("docs_read", { library: "foldrun" }), { id: "docs", title: "Read docs", hue: "read" });
  assert.equal(toolTag("docs_read", {}, { server: true }), "cloud");
  assert.equal(toolTitle("foldrun_docs").id, "other", "the old name has no row");
});
