// One title per tool: every name has a plain title, no name sits in two rows,
// a command is "Run" everywhere, and toolPlace says one of four places.
//
//   node --test tests/tool-titles.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { TOOL_TITLES, toolTitle, toolPlace, toolTag, toolRowsForGrant, grantTitles, nameInWords, validDisplay } from "../src/tool-titles.ts";

/** The pre-contract fields of a title (id, title, hue). */
const base = ({ id, title, hue }: { id: string; title: string; hue: string }) => ({ id, title, hue });

const KODER = ["Bash", "bash", "bash_outside", "Read", "Write", "Edit", "Glob", "Grep", "Symbols", "cloud_jobs", "web", "web_search", "web_fetch", "session_send", "agent", "ask_person", "todo_write", "todo_read", "file_extract", "model_debate", "code_review", "web_browse", "docs_read", "code_run"];
const PLATFORM = ["MultiEdit", "NotebookEdit", "LS", "install", "extract_text", "docs", "video", "file_generate", "mcp__foldrun_generate__generate", "debate", "review", "ask", "peers_list", "peers_message", "recall_runs", "read_run", "recall_desk_runs", "read_desk_run", "search_files", "TodoWrite", "Agent", "Task", "delegate", "WebSearch", "WebFetch", "a2a_send", "a2a_status", "a2a_reply", "a2a_cancel"];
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
  assert.deepEqual(base(toolTitle("mcp__github__create_issue")), { id: "other", title: "Create issue", hue: "other" });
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
  assert.equal(toolTitle("file_extract", { url: "https://x.io/a.mp3" }).title, "Transcribe");
  assert.equal(toolTitle("file_extract", { url: "https://x.io/a.pdf" }).title, "Extract");
});

test("consult_<name> and call_<api> name their target", () => {
  assert.deepEqual(base(toolTitle("consult_reviewer")), { id: "consult", title: "Consult reviewer", hue: "other" });
  assert.equal(toolTitle("call_stripe").title, "Call stripe");
});

test("names the runner builds resolve to their rows", async () => {
  const { buildConsultTools } = await import("../src/agent-tools.ts");
  const { buildApiTools, typedToolName } = await import("../src/api-tools.ts");
  const { delegateToolNames } = await import("../src/delegate-tools.ts");
  const consult = buildConsultTools([{ name: "reviewer", systemPrompt: "", model: "m", effort: null }], {}, () => {});
  assert.deepEqual(consult.toolNames, ["mcp__foldrun_agents__consult_reviewer"]);
  assert.deepEqual(base(toolTitle(consult.toolNames[0])), { id: "consult", title: "Consult reviewer", hue: "other" });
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
  assert.deepEqual(base(toolTitle(del[0])), { id: "delegate", title: "Delegate reviewer", hue: "other" });
});

test("a custom server's tool does not take a built-in title", () => {
  assert.deepEqual(base(toolTitle("mcp__foldrun_custom__ask")), { id: "other", title: "Ask", hue: "other" });
  assert.equal(toolTitle("mcp__foldrun_ask__ask_person").title, "Ask you");
});

test("cloud_jobs always shows the tag cloud; a2a_send names the remote; video is a Generate grant", () => {
  assert.equal(toolTag("cloud_jobs", { wait: true }), "cloud");
  assert.equal(toolPlace("cloud_jobs", { wait: true }, {}), "outside sandbox");
  assert.equal(toolTitle("cloud_jobs").title, "Run");
  assert.equal(toolTag("Bash", {}, { sandboxed: true }), "sandbox");
  assert.equal(toolTitle("a2a_send", { remote: "invoice-checker" }, { remotes: ["invoice-checker"] }).title, "Message invoice-checker");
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
  assert.deepEqual(base(toolTitle("mcp__foldrun_scripts__docs")), { id: "docs", title: "Read docs", hue: "read" });
});

test("gallery video under foldrun_scripts takes the generate row", () => {
  assert.deepEqual(base(toolTitle("mcp__foldrun_scripts__video")), { id: "generate", title: "Generate", hue: "other" });
});

test("a project's own script stays a plain readable title", () => {
  assert.deepEqual(base(toolTitle("mcp__foldrun_scripts__summarise")), { id: "other", title: "Summarise", hue: "other" });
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
  assert.equal(toolPlace("bash", {}, { sandboxed: true }), "sandbox", "lowercase bash is placed as Bash");
  assert.equal(toolPlace("bash", {}, { sandboxed: false }), "outside sandbox");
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
  assert.deepEqual(base(toolTitle("docs_read", { library: "next.js" })), { id: "docs", title: "Read docs", hue: "read" });
  assert.deepEqual(base(toolTitle("docs_read", { library: "foldrun" })), { id: "docs", title: "Read docs", hue: "read" });
  assert.equal(toolTag("docs_read", {}, { server: true }), "cloud");
  assert.equal(toolTitle("foldrun_docs").id, "other", "the old name has no row");
});

test("the resolver contract: id, variant, params, hue; screens never compare English", () => {
  const t = (n: string, i?: unknown, m?: { owner?: string; remotes?: string[] }) => { const r = toolTitle(n, i, m); return { id: r.id, variant: r.variant, params: r.params, title: r.title }; };
  assert.deepEqual(t("web_search"), { id: "web", variant: "search", params: {}, title: "Search the web" });
  assert.deepEqual(t("web_fetch"), { id: "web", variant: "fetch", params: {}, title: "Fetch" });
  assert.deepEqual(t("web", { action: "browse" }), { id: "web", variant: "browse", params: {}, title: "Browse" });
  assert.deepEqual(t("web", { query: "x" }), { id: "web", variant: "search", params: {}, title: "Search the web" });
  // An old event with no input and no action.
  assert.deepEqual(t("web"), { id: "web", variant: "any", params: {}, title: "Web" });
  assert.deepEqual(t("web", {}), { id: "web", variant: "any", params: {}, title: "Web" });
  assert.deepEqual(t("extract_text"), { id: "extract", variant: "text", params: {}, title: "Extract" });
  assert.deepEqual(t("file_extract", { url: "https://x.io/a.mp4" }), { id: "extract", variant: "transcribe", params: {}, title: "Transcribe" });
  assert.deepEqual(t("a2a_send", { remote: "billing" }, { remotes: ["billing"] }), { id: "a2a_send", variant: "to", params: { name: "billing" }, title: "Message billing" });
  assert.deepEqual(t("a2a_send"), { id: "a2a_send", variant: "any", params: {}, title: "Message" });
  assert.deepEqual(t("consult_reviewer"), { id: "consult", variant: "name", params: { name: "reviewer" }, title: "Consult reviewer" });
  assert.deepEqual(t("mcp__foldrun_delegate__delegate_writer"), { id: "delegate", variant: "name", params: { name: "writer" }, title: "Delegate writer" });
  assert.deepEqual(t("call_stripe"), { id: "call", variant: "name", params: { name: "stripe" }, title: "Call stripe" });
  assert.deepEqual(t("Bash"), { id: "run", variant: "default", params: {}, title: "Run" });
  assert.deepEqual(t("my_own_tool"), { id: "other", variant: "default", params: {}, title: "My own tool" });
});

test("a typed API operation is titled by its declared owner; without it, as before", () => {
  const op = "mcp__foldrun_apis__stripe_list_invoices";
  const r = toolTitle(op, {}, { owner: "stripe" });
  assert.deepEqual({ id: r.id, variant: r.variant, params: r.params, title: r.title }, { id: "api", variant: "owner", params: { name: "stripe" }, title: "Call stripe" });
  const bare = toolTitle(op);
  assert.equal(bare.id, "api");
  assert.equal(bare.title, "Call stripe list invoices");
  assert.equal(bare.variant, "name");
  // The owner never changes another tool.
  assert.equal(toolTitle("Bash", {}, { owner: "stripe" }).title, "Run");
});

test("LS is List; historical foldrun_code records are Run", () => {
  assert.deepEqual(base(toolTitle("LS")), { id: "list", title: "List", hue: "read" });
  assert.equal(toolTitle("Glob").title, "Find");
  assert.equal(toolTag("LS", {}), "");
  for (const n of ["foldrun_code", "mcp__foldrun_code__code_run", "mcp__foldrun_code__anything"]) assert.deepEqual(base(toolTitle(n)), { id: "run", title: "Run", hue: "run" }, n);
  assert.equal(toolTitle("mcp__other__foldrun_code").id, "other");
});

test("grantTitles lists a grant's variants as ids, not English", () => {
  const key = (g: string) => grantTitles(g).map((x) => `${x.id}:${x.variant}`);
  assert.deepEqual(key("web"), ["web:search", "web:fetch", "web:browse"]);
  assert.deepEqual(grantTitles("web").map((x) => x.title), ["Search the web", "Fetch", "Browse"]);
  assert.deepEqual(key("text"), ["extract:text", "extract:transcribe"]);
  assert.deepEqual(grantTitles("text").map((x) => x.title), ["Extract", "Transcribe"]);
  assert.deepEqual(key("read"), ["read:default", "find:default", "search:default"]);
  assert.deepEqual(grantTitles("nonsense"), []);
});

test("a recorded tool call carries only the resolver's id, variant and short names, never the input", async () => {
  const { toolDisplay } = await import("../src/step-exec.ts");
  assert.deepEqual(toolDisplay("web_fetch", { url: "https://x.io/?token=SECRET" }), { id: "web", variant: "fetch", params: {} });
  assert.deepEqual(toolDisplay("file_extract", { url: "https://x.io/a.mp3?sig=SECRET" }), { id: "extract", variant: "transcribe", params: {} });
  const d = toolDisplay("a2a_send", { remote: "r".repeat(500), message: "SECRET" }, { remoteNames: ["billing"] });
  assert.deepEqual(d, { id: "a2a_send", variant: "any", params: {} });
  assert.ok(!JSON.stringify(d).includes("SECRET"));
  assert.deepEqual(toolDisplay("a2a_send", { remote: "billing" }, { remoteNames: ["billing"] }), { id: "a2a_send", variant: "to", params: { name: "billing" } });
});

test("a2a_send with a remote the step did not declare has no name", () => {
  const r = toolTitle("a2a_send", { remote: "evil" }, { remotes: ["billing"] });
  assert.deepEqual({ v: r.variant, p: r.params, t: r.title }, { v: "any", p: {}, t: "Message" });
  assert.equal(toolTitle("a2a_send", { remote: "billing" }).title, "Message");
});

test("the declared API owner reaches the display, with no limits needed", async () => {
  const { toolDisplay } = await import("../src/step-exec.ts");
  const op = "mcp__foldrun_apis__stripe_list_invoices";
  assert.deepEqual(toolDisplay(op, { query: "x" }, { apiOwners: { [op]: "stripe" } }), { id: "api", variant: "owner", params: { name: "stripe" } });
  assert.equal(toolDisplay(op, {})!.variant, "any");
});

test("the container's display is validated at ingestion", async () => {
  const { parseDriverLine } = await import("../src/run-container.ts");
  const ev = (display: unknown) => { const r = parseDriverLine(JSON.stringify({ e: "event", type: "tool", text: "x", display }), { consults: ["reviewer"] }) as { display?: unknown } | null; return r?.display; };
  assert.deepEqual(ev({ id: "consult", variant: "name", params: { name: "reviewer" } }), { id: "consult", variant: "name", params: { name: "reviewer" } });
  assert.deepEqual(ev({ id: "web", variant: "fetch", params: {} }), { id: "web", variant: "fetch", params: {} });
  assert.equal(ev({ id: "web", variant: "fetch", params: { query: "secret" } }), undefined);
  assert.equal(ev({ id: "consult", variant: "name", params: { token: "abc" } }), undefined);
  assert.equal(ev({ id: "consult", variant: "name", params: { name: "has space and ?token=1" } }), undefined);
  assert.equal(ev({ id: "consult", variant: "name", params: { name: "a".repeat(81) } }), undefined);
  assert.equal(ev({ id: "nope", variant: "default", params: {} }), undefined);
  assert.equal(ev({ id: "web", variant: "weird", params: {} }), undefined);
});

test("the trace tree carries the opening event's display onto the tool span", async () => {
  const { buildTraceTree } = await import("../src/trace-tree.ts");
  const display = { id: "web", variant: "fetch", params: {} };
  const run = { id: "r", flow: "f", status: "completed", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:05Z", steps: [{ agent: "a", status: "completed", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:05Z", events: [{ t: "2026-01-01T00:00:01Z", type: "tool", text: "web_fetch", call: "c1", display }, { t: "2026-01-01T00:00:02Z", type: "tool", text: "web_fetch done", call: "c1", ms: 10 }] }] };
  const find = (s: { kind: string; children: unknown[]; display?: unknown }): unknown => (s.kind === "tool" ? s.display : (s.children as typeof s[]).map(find).find((x) => x !== undefined));
  assert.deepEqual(find(buildTraceTree(run as never) as never), display);
});

test("a consult, delegate or call name rides only when the step declared that wire name, as declared", async () => {
  const { toolDisplay } = await import("../src/step-exec.ts");
  const decl = { consultNames: ["invoice-checker"], delegateNames: ["data-miner"], apiOwners: { mcp__foldrun_apis__call_stripe: "stripe" } };
  assert.deepEqual(toolDisplay("mcp__foldrun_agents__consult_invoice_checker", {}, decl), { id: "consult", variant: "name", params: { name: "invoice-checker" } });
  assert.deepEqual(toolDisplay("mcp__foldrun_delegate__delegate_data_miner", {}, decl), { id: "delegate", variant: "name", params: { name: "data-miner" } });
  assert.deepEqual(toolDisplay("mcp__foldrun_apis__call_stripe", {}, decl), { id: "call", variant: "name", params: { name: "stripe" } });
  // Undeclared (the model made it up): variant any, no params.
  assert.deepEqual(toolDisplay("mcp__foldrun_agents__consult_evil", {}, decl), { id: "consult", variant: "any", params: {} });
  assert.deepEqual(toolDisplay("mcp__foldrun_agents__consult_evil", {}), { id: "consult", variant: "any", params: {} });
  assert.deepEqual(toolDisplay("mcp__foldrun_delegate__delegate_evil", {}, decl), { id: "delegate", variant: "any", params: {} });
  assert.deepEqual(toolDisplay("mcp__foldrun_apis__call_other", {}, decl), { id: "call", variant: "any", params: {} });
  assert.equal(toolDisplay("not_a_tool", {}, decl), null);
});

test("a multi-word declared name is the same in process and in the container's check", async () => {
  const { toolDisplay } = await import("../src/step-exec.ts");
  const { parseDriverLine } = await import("../src/run-container.ts");
  const d = toolDisplay("mcp__foldrun_agents__consult_invoice_checker", {}, { consultNames: ["invoice_checker"] });
  assert.deepEqual(d, { id: "consult", variant: "name", params: { name: "invoice_checker" } });
  assert.equal(toolTitle("mcp__foldrun_agents__consult_invoice_checker").title, "Consult invoice checker");
  const got = (parseDriverLine(JSON.stringify({ e: "event", type: "tool", text: "x", display: d }), { consults: ["invoice_checker"] }) as { display?: unknown }).display;
  assert.deepEqual(got, d);
  assert.equal(validDisplay({ id: "consult", variant: "name", params: { name: "invoice checker" } }), null);
});

test("the container keeps the event and drops a display it cannot trust", async () => {
  const { parseDriverLine } = await import("../src/run-container.ts");
  const line = (display: unknown, declared?: { remotes?: string[] }) => parseDriverLine(JSON.stringify({ e: "event", type: "tool", text: "x", call: "c", display }), declared) as { text: string; display?: unknown } | null;
  for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const r = line({ id, variant: "default", params: {} });
    assert.equal(r?.text, "x", `${id}: the event is kept`);
    assert.equal(r?.display, undefined, `${id}: no display`);
  }
  assert.equal(line({ id: "web", variant: "constructor", params: {} })?.display, undefined);
  assert.equal(line({ id: "consult", variant: "name" })?.display, undefined, "named variant without a name");
  assert.equal(line({ id: "consult", variant: "name", params: {} })?.display, undefined);
  assert.equal(line({ id: "a2a_send", variant: "to", params: { name: "billing" } })?.display, undefined, "no declared remotes");
  assert.equal(line({ id: "a2a_send", variant: "to", params: { name: "evil" } }, { remotes: ["billing"] })?.display, undefined, "undeclared remote");
  assert.deepEqual(line({ id: "a2a_send", variant: "to", params: { name: "billing" } }, { remotes: ["billing"] })?.display, { id: "a2a_send", variant: "to", params: { name: "billing" } });
  assert.equal(line({ id: "other", variant: "default", params: {} })?.display, undefined, "outside TOOL_TITLES");
  assert.equal(line({ id: "read", variant: "default", params: {} })?.display !== undefined, true);
});

test("container ingestion: every named variant names something the step declared — consult, delegate, call, api and a2a_send alike", async () => {
  const { parseDriverLine } = await import("../src/run-container.ts");
  const line = (display: unknown) => JSON.stringify({ e: "event", type: "tool", text: "x", display });
  const declared = { remotes: ["billing"], consults: ["reviewer"], delegates: ["helper"], owners: ["stripe"] };
  const cases: [string, string, string][] = [["a2a_send", "to", "billing"], ["consult", "name", "reviewer"], ["delegate", "name", "helper"], ["call", "name", "stripe"], ["api", "owner", "stripe"]];
  for (const [id, variant, name] of cases) {
    const ok = parseDriverLine(line({ id, variant, params: { name } }), declared) as { display?: unknown };
    assert.deepEqual(ok.display, { id, variant, params: { name } }, `${id}: a declared name is kept`);
    const bad = parseDriverLine(line({ id, variant, params: { name: "intruder" } }), declared) as { e: string; display?: unknown };
    assert.equal(bad.e, "event", `${id}: the event is kept`);
    assert.equal(bad.display, undefined, `${id}: an undeclared name drops the display`);
    const none = parseDriverLine(line({ id, variant, params: { name } })) as { display?: unknown };
    assert.equal(none.display, undefined, `${id}: nothing declared, no name`);
  }
});

test("code_run, the gateway's cloud sandbox (FOL-303), is Run, tagged cloud as a server tool", () => {
  assert.deepEqual(base(toolTitle("code_run", { command: "python3 x.py" })), { id: "run", title: "Run", hue: "run" });
  assert.deepEqual(base(toolTitle("bash_code_execution", { command: "python3 x.py" })), { id: "run", title: "Run", hue: "run" }); // what code_execution's bash is called (FOL-759)
  assert.equal(toolTag("code_run", {}, { server: true }), "cloud");
});
