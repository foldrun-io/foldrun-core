// The frontmatter schema is the one list of fields — and these tests are what
// keep it the one list. Each reads the code that actually consumes a kind of
// file, so a field the runtime starts reading fails here until the schema
// (and so check, the Checks page and the editor's completions) knows it.
// foldrun-web's consistency test holds the other end: every field here is
// in the docs.
//
//   node --test tests/frontmatter-schema.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FRONTMATTER, frontmatterProblems, schemaKindOf, type SchemaKind } from "../src/frontmatter-schema.ts";
import { FLOW_TRIGGERS as STORE_TRIGGERS, EFFORT_LEVELS as STORE_EFFORTS } from "../src/store.ts";
import { FLOW_TRIGGERS, EFFORT_LEVELS, STEP_OPTIONS } from "../src/frontmatter-fields.ts";
import { parseFlow, STEP_OPTION_KEYS } from "../src/store.ts";
import { completionsAt, type Vocabulary } from "../src/completions.ts";
import { cronProblem, parseCron } from "../src/cron.ts";
import { nearestField } from "../src/scan.ts";
import { documentName, metadataOf, resolveOwner } from "../src/document-header.ts";
import { manifestRequiredProblems, scanFiles } from "../src/scan.ts";
import { frontmatterJsonSchema } from "../src/frontmatter-json-schema.ts";
import { configMatter } from "../src/matter.ts";
import { checkFiles, deployIssues } from "../src/deploy.ts";

const src = (f: string) => fs.readFileSync(path.join(import.meta.dirname, "..", "src", f), "utf8");
const keys = (kind: SchemaKind) => new Set(FRONTMATTER[kind].map((f) => f.key));
const reads = (text: string, obj: string) => new Set([...text.matchAll(new RegExp(`\\b${obj}\\.([A-Za-z_][A-Za-z0-9_]*)`, "g"))].map((m) => m[1]!));
const missing = (read: Set<string>, kinds: SchemaKind[]) => [...read].filter((k) => !kinds.some((kind) => keys(kind).has(k))).sort();

test("blank AGENTS.md effort inherits and invalid levels are still reported", () => {
  for (const effort of ["", " \t "]) assert.deepEqual(frontmatterProblems("agents-md", { effort }), []);
  assert.equal(frontmatterProblems("agents-md", { effort: "huge" })[0]?.rule, "config/invalid-value");
});

test("every agent field the runner reads is in the schema", () => {
  const read = reads(src("runner.ts"), "front");
  assert.ok(read.size >= 15, `expected the runner's reads, found ${[...read]}`);
  assert.deepEqual(missing(read, ["agent", "agents-md"]), []);
});

test("every agent and AGENTS.md field any core file reads is in its own schema, not only the runner's (FOL-791)", () => {
  // A local merely named `front` that is not frontmatter: the raw text
  // (context-tools, network), a derived set (package), the lines (store).
  const NOT_FIELDS = new Set(["matchAll", "splice", "inline", "filter"]);
  // deploy.ts checks every config file, agent and AGENTS.md alike: what it
  // reads must be in both schemas, but for these, which only AGENTS.md takes.
  const WORKSPACE_ONLY = new Set(["alerts", "telemetry", "judge"]);
  const dir = path.join(import.meta.dirname, "..", "src");
  const agent = new Set<string>(), workspace = new Set<string>();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    for (const m of fs.readFileSync(path.join(dir, f), "utf8").matchAll(/\b(front|agentFront|accountFront|accountKeys|wsFront|workspaceFront)\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const [, obj, key] = m as unknown as [string, string, string];
      if (NOT_FIELDS.has(key)) continue;
      if (obj === "accountFront" || obj === "accountKeys" || obj === "wsFront" || obj === "workspaceFront") workspace.add(key);
      else if (f === "deploy.ts") { workspace.add(key); if (!WORKSPACE_ONLY.has(key)) agent.add(key); }
      else agent.add(key);
    }
  }
  // AGENTS.md read through its readers: readAgentsMd(…)?.data?.x,
  // readAgentsMdKeys(…).x, the merged workspaceFrontmatter(…).x, any
  // variable holding one, and the locale fields agentLocaleOverrides picks.
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    // A call's arguments, one level of parentheses deep: never a definition's body.
    const args = String.raw`\((?:[^()]|\([^()]*\))*\)`;
    const reader = String.raw`(?:readAgentsMd${args}\??\.data|readAgentsMdKeys${args}|workspaceFrontmatter${args})`;
    for (const m of text.matchAll(new RegExp(reader + String.raw`\??\.([A-Za-z_][A-Za-z0-9_]*)`, "g"))) workspace.add(m[1]!);
    for (const v of text.matchAll(new RegExp(String.raw`(?:const|let)\s+([A-Za-z_]\w*)\s*=\s*(?:[^;=]*?\?\s*\{\}\s*:\s*)?` + reader + String.raw`\s*;`, "g"))) {
      for (const m of text.matchAll(new RegExp(String.raw`\b${v[1]}\??\.([A-Za-z_][A-Za-z0-9_]*)`, "g"))) workspace.add(m[1]!);
    }
  }
  const runner = src("runner.ts");
  const locale = runner.slice(runner.indexOf("export function agentLocaleOverrides"));
  for (const m of locale.slice(0, locale.indexOf("\nexport function")).matchAll(/pick\("([A-Za-z_]+)"\)/g)) { workspace.add(m[1]!); agent.add(m[1]!); }
  const store = src("store.ts");
  // listWorkspaces reads each project's AGENTS.md as `….data`.
  const projects = store.slice(store.indexOf("export function listWorkspaces"));
  for (const m of projects.slice(0, projects.indexOf("\n// ---------- file management")).matchAll(/\.data\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) workspace.add(m[1]!);
  // A key list walked as front[k] (step-reuse): every literal in a `for … of [ … ]` beside one.
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    for (const m of fs.readFileSync(path.join(dir, f), "utf8").matchAll(/for \(const (\w+) of \[([^\]]*)\][^\n]*\n(?:[^\n]*\n){0,3}?[^\n]*\bfront\[\1\]/g)) {
      for (const k of m[2]!.matchAll(/"([A-Za-z_]\w*)"/g)) agent.add(k[1]!);
    }
  }
  // listAgents reads an agent.md as `data`.
  const list = store.slice(store.indexOf("export function listAgents"));
  for (const k of reads(list.slice(0, list.indexOf("\nexport function")), "data")) agent.add(k);
  assert.ok(agent.has("language") && agent.has("region") && agent.has("owner") && agent.has("mcpServers") && agent.has("remotes") && workspace.has("language") && workspace.has("region") && workspace.has("provider") && workspace.has("notify") && workspace.has("web") && workspace.has("runtime") && workspace.has("capture") && workspace.has("judge") && workspace.has("owner") && workspace.has("currency") && workspace.has("deploy_block") && workspace.has("description"), `expected reads across core, found ${[...agent]} / ${[...workspace]}`);
  assert.deepEqual(missing(agent, ["agent"]), [], "an agent field core reads that the agent schema lacks");
  assert.deepEqual(missing(workspace, ["agents-md"]), [], "an AGENTS.md field core reads that its schema lacks");
});

test("step options: parseFlow takes exactly the schema's, and handles each one (FOL-791)", () => {
  assert.deepEqual([...STEP_OPTION_KEYS].sort(), STEP_OPTIONS.map((o) => o.key).sort());
  const store = src("store.ts");
  const body = store.slice(store.indexOf("export function parseFlow"));
  const handled = new Set([...body.slice(0, body.indexOf("\nexport function")).matchAll(/\bkey === "([a-z_-]+)"/g)].map((m) => m[1]!));
  assert.deepEqual(STEP_OPTIONS.map((o) => o.key).filter((k) => !handled.has(k)), [], "a schema option parseFlow never reads");
  assert.deepEqual([...handled].filter((k) => !STEP_OPTION_KEYS.has(k)), [], "an option parseFlow reads that the schema lacks");
  for (const o of STEP_OPTIONS) assert.ok(o.help.length > 10, `${o.key} has a help line`);
});

test("every flow field parseFlow reads is in the schema", () => {
  const store = src("store.ts");
  const body = store.slice(store.indexOf("export function parseFlow"));
  const read = reads(body.slice(0, body.indexOf("\nexport function")), "data");
  assert.ok(read.has("trigger") && read.has("schedule"), [...read].join());
  assert.deepEqual(missing(read, ["flow"]), []);
});

test("every tool, hook and eval field their parsers read is in the schema", () => {
  const store = src("store.ts");
  const tool = store.slice(store.indexOf("export function parseToolDef"));
  assert.deepEqual(missing(reads(tool.slice(0, tool.indexOf("\nexport function")), "data"), ["tool"]), []);
  assert.deepEqual(missing(reads(src("hooks.ts"), "data"), ["hook"]), []);
  const evals = src("evals.ts");
  const evalRead = new Set([...reads(evals, "data")].filter((k) => !["cases", "content"].includes(k)));
  assert.deepEqual(missing(evalRead, ["eval"]), []);
});

test("the trigger and effort lists are the schema's — store re-exports them", () => {
  assert.equal(STORE_TRIGGERS, FLOW_TRIGGERS);
  assert.equal(STORE_EFFORTS, EFFORT_LEVELS);
  assert.deepEqual(FRONTMATTER.flow.find((f) => f.key === "trigger")!.values, FLOW_TRIGGERS);
});

const VOCAB: Vocabulary = { agents: [], flows: [], skills: [], tools: [], secrets: [], types: [] };
/** Everything the editor would ever offer at the start of a frontmatter
 *  line: the list shows 16 at a time and narrows as you type, so ask with
 *  every letter and with each field's own name. */
const offeredFor = (file: string, q: string) =>
  (completionsAt(file, `---\n${q}`, 4 + q.length, VOCAB)?.items ?? []).map((c) => c.label.split(".")[0]!);
const offered = (file: string, extra: string[] = []) =>
  new Set([..."abcdefghijklmnopqrstuvwxyz_", ...extra].flatMap((q) => offeredFor(file, q)));

test("the editor offers exactly the schema's fields for each kind of file, and AGENTS.md its own", () => {
  const cases: [string, SchemaKind][] = [
    ["agents/a/agent.md", "agent"],
    ["AGENTS.md", "agents-md"],
    ["flows/f.md", "flow"],
    ["tools/t/tool.md", "tool"],
    ["skills/s/SKILL.md", "skill"],
    ["evals/e.md", "eval"],
    ["hooks/h/hook.md", "hook"],
  ];
  for (const [file, kind] of cases) {
    const want = new Set(FRONTMATTER[kind].filter((f) => !f.legacy).map((f) => f.key));
    assert.deepEqual([...offered(file, [...want])].sort(), [...want].sort(), `${file} offers what the ${kind} schema takes`);
    for (const key of want) assert.ok(offeredFor(file, key).includes(key), `${file}: typing ${key} offers it`);
  }
  assert.ok(!offered("flows/f.md").has("language"), "no run reads language: on a flow");
  assert.ok(offered("AGENTS.md").has("model"), "AGENTS.md can set an inherited model");
  assert.ok(offered("flows/AGENTS.md").has("trigger"), "a flow named AGENTS.md is a flow");
});

test("the editor offers every step option under a flow step, from the schema (FOL-791)", () => {
  const flow = "---\ntrigger: manual\n---\n\n1. [[a]] — do it.\n   ";
  const atIn = (file: string, q: string) => (completionsAt(file, flow + q, flow.length + q.length, VOCAB)?.items ?? []).map((c) => c.label);
  const at = (q: string) => atIn("flows/f.md", q);
  assert.ok(atIn("library/flows/f.md", "on-f").includes("on-fail"), "a library flow takes the same step options");
  assert.ok(atIn("library/flows/agent.md", "on-f").includes("on-fail"), "a library flow named agent.md is still a flow");
  const want = STEP_OPTIONS.filter((o) => !o.legacy).map((o) => o.key);
  const got = new Set([..."abcdefghijklmnopqrstuvwxyz", ...want].flatMap(at));
  assert.deepEqual(want.filter((k) => !got.has(k)), [], "a step option the editor never offers");
  assert.ok(!got.has("onfail"), "the old spelling is not offered");
  assert.deepEqual(at("-"), [], "a markdown bullet is not an option");
  for (const k of want) assert.ok(at(k).includes(k), `typing ${k} offers it`);
});

test("only a real hook path is read as a hook; a note under knowledge/hooks/ stays a note (FOL-791 Codex r1)", () => {
  const fields = (p: string) => (completionsAt(p, "---\no", 5, VOCAB)?.items ?? []).map((c) => c.label);
  assert.ok(fields("hooks/h/hook.md").includes("on"));
  assert.ok(fields("library/hooks/h/hook.md").includes("on"));
  assert.ok(!fields("knowledge/hooks/h/hook.md").includes("on"), "a document about hooks is a note");
});

test("a path maps to its schema", () => {
  assert.equal(schemaKindOf("agents/a/agent.md"), "agent");
  assert.equal(schemaKindOf(".claude/agents/a.md"), "agent");
  assert.equal(schemaKindOf("AGENTS.md"), "agents-md");
  assert.equal(schemaKindOf("library/tools/x/tool.md"), "tool");
  assert.equal(schemaKindOf("agents/a/skills/s/SKILL.md"), "skill");
  assert.equal(schemaKindOf("hooks/h/hook.md"), "hook");
  assert.equal(schemaKindOf("knowledge/k.md"), null);
});

test("values: what does nothing is reported, every alias and well-formed value is not", () => {
  const p = (kind: SchemaKind, data: Record<string, unknown>) => frontmatterProblems(kind, data, nearestField).map((x) => `${x.rule} ${x.key}`);
  assert.deepEqual(p("agent", { effort: "quick", compute: { vcpu: 4 }, permissionMode: "plan", tools: "web, read, text", budget: 5, ask: { timeout: "10m" } }), []);
  assert.deepEqual(p("agent", { effort: "extreme", compute: { vcpu: 0.1 }, permissionMode: "yolo", ask: { timeout: "2d" } }), [
    "config/invalid-value effort", "config/invalid-value compute", "config/invalid-value permissionMode", "config/invalid-value ask",
  ]);
  assert.deepEqual(p("agent", { tools: { web: true }, model: ["max"] }), ["config/wrong-type tools", "config/wrong-type model"]);
  // FOL-753: the old tier words are refused, with the family they ran on; real names pass.
  assert.deepEqual(p("agent", { model: "max" }), ["config/invalid-value model"]);
  assert.deepEqual(p("flow", { model: "default" }), ["config/invalid-value model"]);
  assert.deepEqual(p("eval", { model: "fast" }), ["config/invalid-value model"]);
  assert.match(frontmatterProblems("agent", { model: "max" }, nearestField)[0]!.message, /`opus`/);
  assert.equal(frontmatterProblems("agent", { model: "max" }, nearestField)[0]!.level, "error");
  for (const model of ["fable", "opus", "sonnet", "haiku", "opus-5.5", "claude-opus-5-5", "moonshot/kimi-k2"]) assert.deepEqual(p("agent", { model }), [], model);
  assert.deepEqual(p("agent", { compute: { vcpu: 2, memory: "4Gi", disk: "10Gi" } }), []);
  assert.deepEqual(p("agent", configMatter("---\nguardrail:\n  compute: { memory: 1536Mi }\n---\n").data), [], "a guardrail field");
  assert.deepEqual(p("agent", { compute: { vcpu: "fast" } }), ["config/invalid-value compute"]);
  assert.deepEqual(p("agent", { compute: "big" }), ["config/wrong-type compute"]);
  assert.deepEqual(p("agent", { apis: [{ name: "crm", base: "https://x", methods: ["GET", "FETCH"] }] }), ["config/invalid-value apis"]);
  assert.deepEqual(p("flow", { trigger: "schedule", schedule: "@daily", every: "15m", disable_after: 3, live: true, at: "2026-11-01T09:00:00Z" }), []);
  assert.deepEqual(p("flow", { trigger: "sometimes", schedule: "every day", debounce: "soon", disable_after: 500 }), [
    "config/invalid-value trigger", "config/invalid-value schedule", "config/invalid-value debounce", "config/invalid-value disable_after",
  ]);
  assert.deepEqual(p("flow", { language: "en" }), ["config/unknown-field language"]);
  assert.match(frontmatterProblems("flow", { language: "en" }, nearestField)[0]!.message, /read in an agent or AGENTS\.md, not in a flow/);
  assert.deepEqual(p("tool", { description: "Look up a record", transport: "HTTP", methods: "GET,POST", rate: "10/m" }), []);
  assert.deepEqual(p("agents-md", { budget: "50/month", priority: "high", concurrency: 2, model: "max" }), ["config/invalid-value model"]);
  assert.deepEqual(p("agents-md", { compute: { vcpu: 4, memory: "8Gi" } }), []);
  assert.deepEqual(p("agents-md", configMatter("---\ngovernance:\n  compute: { vcpu: 2 }\n---\n").data), [], "a governance field");
  assert.deepEqual(p("agents-md", { compute: { vcpu: "many" } }), ["config/invalid-value compute"]);
  assert.deepEqual(p("skill", { name: "s" }), ["config/missing-field description"]);
  // Fields another function validates are left to it: no second message.
  assert.deepEqual(p("agent", { network: "wideopen", timezone: "Mars/Base", limits: { calls: "lots" } }), []);
  const far = frontmatterProblems("agent", { favourite_colour: "blue" }, nearestField)[0]!;
  assert.equal(far.level, "info", "a field like nothing foldrun reads may be another tool's");
});

test("cron: the scheduler's parser, and a message that says why", () => {
  assert.ok(parseCron("0 9 * * MON"));
  assert.equal(cronProblem("0 9 * * MON"), null);
  assert.equal(cronProblem("@weekly"), null);
  assert.match(cronProblem("every day")!, /has 2 fields; cron has five/);
  assert.match(cronProblem("0 25 * * *")!, /out of range or not a number/);
});

test("cron month names count from 1, weekday names from 0; a property name is a bad cron, not a crash; a YAML date is an instant", () => {
  assert.deepEqual([...parseCron("0 9 1 JAN *")!.month], [1]);
  assert.deepEqual([...parseCron("0 9 1 feb,dec *")!.month], [2, 12]);
  assert.deepEqual([...parseCron("0 9 * * SUN")!.dow], [0]);
  assert.deepEqual([...parseCron("0 9 * * mon-fri")!.dow], [1, 2, 3, 4, 5]);
  for (const bad of ["constructor", "__proto__", "toString"]) {
    assert.equal(parseCron(bad), null);
    assert.match(cronProblem(bad)!, /field/);
  }
  const p = frontmatterProblems("flow", { trigger: "once", at: new Date("2026-11-01T09:00:00Z") }, nearestField);
  assert.deepEqual(p, []);
});

test("library agents and flows are read by their schema; a circular YAML alias is a finding, not a crash", async () => {
  const { scanFiles } = await import("../src/scan.ts");
  assert.equal(schemaKindOf("library/agents/a/agent.md"), "agent");
  assert.equal(schemaKindOf("library/flows/f.md"), "flow");
  const found = scanFiles([
    { path: "library/agents/a/agent.md", content: "---\nname: a\ntolls: [read]\n---\nGo.\n" },
    { path: "agents/b/agent.md", content: "---\nname: b\ncustom: &x {self: *x}\n---\nGo.\n" },
  ]).filter((f) => f.rule === "config/unknown-field");
  assert.deepEqual(found.map((f) => `${f.file}:${f.line}`), ["agents/b/agent.md:3", "library/agents/a/agent.md:3"]);
});

test("a value built to break a check is a finding; a skill with no frontmatter is missing its description", async () => {
  const { scanFiles } = await import("../src/scan.ts");
  const p = frontmatterProblems("agent", { ask: { timeout: { toString: "nope" } } }, nearestField);
  assert.deepEqual(p.map((x) => x.rule), ["config/invalid-value"]);
  const found = scanFiles([{ path: "skills/a/SKILL.md", content: "# Just markdown\n\nSteps.\n" }]);
  assert.deepEqual(found.map((f) => f.rule), ["config/missing-field"]);
});

test("headerless Markdown needs a description only in a manifest", () => {
  const files = [
    "skills/skill.md", "skills/SKILL.md", "knowledge/skills/example/skill.md",
    "knowledge/skills/example/SKILL.md", "skills/real/SKILL.md", "agents/writer/skills/real/SKILL.md",
    "library/skills/real/SKILL.md", "tools/real/tool.md",
  ].map((path) => ({ path, content: "# Just Markdown\n" }));
  const missing = scanFiles(files, { only: ["config/missing-field"] }).map((f) => f.file);
  assert.deepEqual(missing.sort(), files.slice(4).map((f) => f.path).sort());
});

test("flat skills with frontmatter warn about missing or blank descriptions", () => {
  const files = [
    { path: "skills/report.md", content: "---\nname: report\n---\n" },
    { path: "library/skills/blank.md", content: '---\ndescription: "  "\n---\n' },
    { path: "skills/ignored.md", content: "---\nname: ignored\n---\n<!-- foldrun-ignore-file config/missing-field: example -->\n" },
    { path: "skills/valid.md", content: "---\ndescription: Make a report.\n---\n" },
  ];
  assert.deepEqual(scanFiles(files, { only: ["config/missing-field"] }).map((f) => [f.file, f.level]), [
    ["library/skills/blank.md", "warn"], ["skills/report.md", "warn"],
  ]);
  assert.ok(deployIssues(files).every((f) => !f.message.includes("[config/missing-field]")));
});

test("manifest classification keeps slash paths under Windows normalization", (t) => {
  t.mock.method(path, "normalize", path.win32.normalize);
  const sep = path.sep;
  t.after(() => { path.sep = sep; });
  path.sep = path.win32.sep;
  for (const path of ["./skills/report/SKILL.md", "tools/lookup/tool.md"]) {
    assert.deepEqual(manifestRequiredProblems({ path, content: "# Missing description\n" }).map((p) => p.rule), ["config/missing-field"]);
  }
});

test("deploy checks the last copy of each normalized manifest path", () => {
  const path = "tools/report/tool.md";
  const missing = { path: `./${path}`, content: "---\nname: report\n---\n" };
  const valid = { path, content: "---\ndescription: Make a report.\n---\n" };
  assert.deepEqual(deployIssues([missing, valid]).filter((f) => f.message.includes("[config/missing-field]")), []);
  assert.deepEqual(deployIssues([valid, missing]).filter((f) => f.message.includes("[config/missing-field]")).map((f) => f.where), [missing.path]);
});

test("checked saves and deploys agree on required descriptions", () => {
  const manifests = new Set(["tools/report/tool.md", "./tools/report/tool.md", "skills/report/SKILL.md", "skills/build/SKILL.md"]);
  for (const path of [...manifests, "tools/report.md", "skills/report.md", "knowledge/skills/example/SKILL.md"]) {
    for (const header of ["name: report", 'description: "   "', "description: Write a report on request."]) {
      const files = [{ path, content: `---\n${header}\n---\n\nInstructions.\n<!-- foldrun-ignore-file config/missing-field: example waiver -->\n` }];
      const checked = checkFiles(files).filter((f) => f.rule === "config/missing-field");
      const deployed = deployIssues(files).filter((f) => f.message.includes("[config/missing-field]"));
      const count = manifests.has(path) && !header.startsWith("description: Write") ? 1 : 0;
      assert.equal(checked.length, count, path + header);
      assert.ok(checked.every((f) => f.level === "error"));
      assert.deepEqual(deployed, checked.map((f) => ({ where: f.file, message: `${f.message} [${f.rule}]` })));
    }
  }
  const files = ["tools/report/tool.md", "skills/report/SKILL.md"].map((path) => ({ path, content: "# Report\n" }));
  assert.equal(deployIssues(files).filter((f) => f.message.includes("[config/missing-field]")).length, 2);
});

test("unreadable skill YAML blocks deploy while a recoverable description passes", () => {
  const files = [
    { path: "skills/broken/SKILL.md", content: "---\nname: [broken\n---\n\nInstructions.\n" },
    { path: "skills/recovered/SKILL.md", content: "---\ndescription: Reports: use for weekly summaries.\n---\n\nInstructions.\n" },
  ];
  assert.deepEqual(checkFiles(files).filter((f) => f.level === "error" && f.rule === "config/missing-field").map((f) => f.file), [files[0].path]);
  assert.deepEqual(deployIssues(files).filter((f) => f.message.includes("[config/missing-field]")).map((f) => f.where), [files[0].path]);
});

test("rate: the runtime's grammar; a duration on an agent holding a map is a finding, not a crash", () => {
  const p = (data: Record<string, unknown>, kind: SchemaKind = "tool") => frontmatterProblems(kind, kind === "tool" ? { description: "Look up a record", ...data } : data, nearestField).map((x) => `${x.rule} ${x.key}`);
  for (const ok of ["1.5/s", "100/minute", "10/m", 2]) assert.deepEqual(p({ rate: ok }), [], String(ok));
  for (const bad of ["0/s", "fast", "10/fortnight"]) assert.deepEqual(p({ rate: bad }), ["config/invalid-value rate"], bad);
  assert.deepEqual(p({ timeout: { toString: "nope" } }, "agent"), ["config/wrong-type timeout"]);
});

test("FOL-19: secrets: naming a model variable is flagged on an agent and a tool", () => {
  const agent = frontmatterProblems("agent", { name: "a", secrets: ["ANTHROPIC_API_KEY", "CRM_TOKEN"] }, () => null);
  const hit = agent.find((p) => p.key === "secrets");
  assert.equal(hit?.rule, "config/invalid-value");
  assert.match(hit?.message ?? "", /`ANTHROPIC_API_KEY` is a name the agent's own model call uses/);
  assert.ok(!/CRM_TOKEN/.test(hit?.message ?? ""));
  assert.equal(frontmatterProblems("agent", { name: "a", secrets: ["CRM_TOKEN"] }, () => null).find((p) => p.key === "secrets"), undefined);
  assert.match(frontmatterProblems("tool", { name: "t", secrets: "ANTHROPIC_BASE_URL" }, () => null).find((p) => p.key === "secrets")?.message ?? "", /ANTHROPIC_BASE_URL/);
  assert.equal(frontmatterProblems("tool", { name: "t", secrets: "proxied" }, () => null).find((p) => p.key === "secrets"), undefined);
});

test("idempotency: false, the opt-out parseFlow reads, passes the schema; a list does not (FOL-94)", () => {
  assert.deepEqual(frontmatterProblems("flow", { trigger: "webhook", idempotency: false }, nearestField), []);
  assert.deepEqual(frontmatterProblems("flow", { trigger: "webhook", idempotency: "none" }, nearestField), []);
  assert.equal(frontmatterProblems("flow", { trigger: "webhook", idempotency: ["x"] }, nearestField)[0]?.rule, "config/wrong-type");
});

test("the removed reply limit is absent from the schema and ignored even with an invalid value", () => {
  for (const kind of ["agent", "flow"] as const) {
    assert.ok(!keys(kind).has("max_output_tokens"));
    const problems = frontmatterProblems(kind, { max_output_tokens: "many" }, nearestField);
    assert.deepEqual(problems.map((p) => p.rule), ["config/removed-field"]);
  }
  assert.ok(!STEP_OPTION_KEYS.has("max_output_tokens"));
  const f = parseFlow("f.md", "---\nmax_output_tokens: 12000\n---\n1. [[a]] — go\n   max_output_tokens: many\n   retry: 2\n");
  assert.ok(!("maxOutputTokens" in f));
  const s = f.steps[0]!;
  assert.ok(!("maxOutputTokens" in s));
  assert.equal(s.instruction, "go");
  assert.equal(s.wrapped, undefined);
  assert.equal(s.problems, undefined);
  assert.equal(s.retry, 2);
});

const headerFiles = [
  ["agent", "agents/report/agent.md", "report"],
  ["flow", "flows/report.md", "report"],
  ["skill", "agents/writer/skills/report/SKILL.md", "report"],
  ["tool", "library/tools/report/tool.md", "report"],
  ["hook", "hooks/report/hook.md", "report"],
  ["eval", "evals/report.md", "report"],
  ["agents-md", "AGENTS.md", "project"],
  ["agents-md", "AGENTS.md", "team"],
] as const;

for (const [kind, file, name] of headerFiles) {
  test(`shared header for ${kind} (${name})`, () => {
    const options = { scopeName: name, only: ["config/missing-field", "config/invalid-value"] };
    const findings = (header: string) => scanFiles([{ path: file, content: `---\n${header}\n---\n\nInstructions.\n` }], options);
    assert.equal(documentName(file, name), name);
    const metadata = "metadata: { model: [never-a-model], owner: ignored, on: [run.before] }";
    const valid = `description: Write a report on request.\n${metadata}`;
    assert.deepEqual(findings(valid), []);
    assert.deepEqual(findings(`name: other\n${valid}`).map(({ rule, level }) => [rule, level]), [["config/invalid-value", "warn"]]);
    assert.deepEqual(findings(metadata).map(({ rule, level }) => [rule, level]),
      kind === "skill" || kind === "tool" ? [["config/missing-field", "error"]] : []);
    assert.deepEqual(frontmatterJsonSchema(kind).required, kind === "skill" || kind === "tool" ? ["description"] : undefined);
    const data = configMatter(`---\n${valid}\n---\n`).data;
    assert.deepEqual(metadataOf(data.metadata), { model: ["never-a-model"], owner: "ignored", on: ["run.before"] });
    assert.equal(data.model, undefined);
    assert.equal(data.on, undefined);
    const project = name === "team" ? undefined : "Project owner";
    assert.equal(resolveOwner(data.owner, project, "Team owner").owner, project ?? "Team owner");
    assert.equal(resolveOwner(" File owner ", project, "Team owner").owner, "File owner");
    assert.equal(resolveOwner(" ", undefined, "Team owner").owner, "Team owner");
  });
}

test("metadata with cyclic YAML aliases yields a finding without breaking serialization", () => {
  const { data } = configMatter("---\nmetadata: &map {self: *map}\n---\n");
  assert.equal(metadataOf(data.metadata), undefined);
  assert.equal(frontmatterProblems("flow", data).find((p) => p.key === "metadata")?.level, "warn");
});

test("project and team AGENTS.md validate model and effort through the file schema", () => {
  for (const scopeName of ["desk", "team"]) {
    const files = (settings: string) => [{ path: "AGENTS.md", content: `---\n${settings}\n---\n\nTeam context.\n` }];
    const scan = (settings: string) => scanFiles(files(settings), { scopeName, only: ["config/invalid-value", "config/unknown-field"] });
    assert.deepEqual(scan("model: openai/gpt-5.5\neffort: quick"), []);
    const bad = "model: fast\neffort: never";
    assert.deepEqual(scan(bad).map(({ rule, level, line }) => [rule, level, line]), [
      ["config/invalid-value", "error", 2],
      ["config/invalid-value", "warn", 3],
    ]);
    assert.ok(checkFiles(files(bad)).some((finding) => finding.rule === "config/invalid-value" && finding.line === 3));
    assert.ok(deployIssues(files(bad)).some(({ message }) => message.includes("config/invalid-value") && message.includes("fast")));
  }
});

test("legacy tool types validate without appearing as suggested values", () => {
  for (const type of ["http", "script", "mcp", "sse"]) {
    assert.equal(frontmatterProblems("tool", { type }).some((problem) => problem.key === "type"), false, type);
  }
  assert.equal(frontmatterProblems("tool", { type: "typo" }).some((problem) => problem.key === "type"), true);
  assert.deepEqual(FRONTMATTER.tool.find((field) => field.key === "type")?.values, ["sse"]);
});
