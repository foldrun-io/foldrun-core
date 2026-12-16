// The editor offers everything the format accepts (owner, 4 Dec 2026: "add
// also all missing frontmatters"): every closed value of every field in
// frontmatter-fields.ts, and every tool grant the runtime serves. Found
// missing that day: size, media, sandbox, permissionMode, priority, capture,
// deploy_block, issues, delivery, persisted, test_mode, six flow triggers,
// eval's deploy/runs, and the tools search, history, desks, debate, review.
import test from "node:test";
import assert from "node:assert/strict";
import { completionsAt, type Vocabulary } from "../src/completions.ts";
import { FRONTMATTER, STEP_OPTIONS } from "../src/frontmatter-fields.ts";
import { TOOL_MAP, RETIRED_TOOLS, PLATFORM_GROUPS, BUILTIN_TOOLS } from "../src/tool-names.ts";

const vocab: Vocabulary = {
  agents: ["writer"], flows: ["release"], tools: ["ticket"], skills: ["edit"], secrets: ["TOKEN"],
  scripts: ["workspace/scripts/build.py"], types: ["Guide"], models: [{ id: "catalogue-id", hint: "catalogue" }],
  hooks: [{ name: "guard", on: "tool.before" }],
};
const PATH: Record<string, string> = { hook: "hooks/h/hook.md", agent: "agents/a/agent.md", flow: "flows/f.md", tool: "tools/t/tool.md", "agents-md": "AGENTS.md", eval: "evals/e.md", skill: "skills/s/SKILL.md" };
const offered = (path: string, text: string) => new Set((completionsAt(path, text, text.length, vocab)?.items ?? []).map((i) => i.label));

test("every closed value of every frontmatter field is offered after `key: `", () => {
  const missing: string[] = [];
  for (const [kind, fields] of Object.entries(FRONTMATTER)) {
    const path = PATH[kind];
    if (!path) continue;
    for (const f of fields) {
      if (!f.values || f.legacy) continue;
      const got = offered(path, `---\n${f.key}: `);
      for (const v of f.values) if (!got.has(v)) missing.push(`${kind}.${f.key}: ${v}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("every tool grant the runtime serves is offered under tools:", () => {
  const got = offered(PATH.agent, "---\ntools:\n  - ");
  const grants = [...Object.keys(TOOL_MAP).filter((k) => !(k in RETIRED_TOOLS)), ...PLATFORM_GROUPS, ...BUILTIN_TOOLS];
  assert.deepEqual(grants.filter((g) => !got.has(g)), []);
});

test("values follow the file's kind wherever it lives, and inside the job block that owns the field", () => {
  assert.ok(offered("library/evals/e.md", "---\ntrigger: ").has("runs"), "a library eval is an eval");
  assert.ok(!offered("library/evals/e.md", "---\ntrigger: ").has("webhook"), "not a flow's triggers");
  assert.ok(offered(".claude/agents/a.md", "---\nsize: ").has("heavy"), "a Claude Code subagent is an agent");
  assert.ok(offered(PATH.agent, "---\nguardrail:\n  sandbox: ").has("own"), "inside the block that owns it");
  assert.ok(offered(PATH["agents-md"], "---\nobservability:\n  capture: ").has("metadata"));
  assert.ok(!offered(PATH.agent, "---\nmcpServers:\n  sandbox: ").has("own"), "not inside an unrelated mapping");
});

test("schema values only in the frontmatter, and only for a direct child of the job", () => {
  assert.ok(!offered(PATH.agent, "---\nname: a\n---\n\nsize: ").has("heavy"), "not in the prose");
  assert.ok(offered(PATH.agent, "---\nguardrail: # delegation\n  sandbox: ").has("own"), "a commented header");
  assert.ok(!offered(PATH.agent, "---\nguardrail:\n  resources:\n    sandbox: ").has("own"), "not a grandchild");
});

test("the frontmatter opener is the parser's: a BOM opens it, ---- does not", () => {
  assert.ok(offered("library/evals/e.md", "\uFEFF---\ntrigger: ").has("runs"));
  assert.ok(!offered("library/evals/e.md", "----\ntrigger: ").has("runs"));
});

test("disallowedTools: offers every group a denial takes away, inline and as a list", () => {
  for (const form of ["---\ndisallowedTools: [", "---\ndisallowedTools:\n  - "]) {
    const deny = offered(PATH.agent, form);
    for (const g of ["code", "write", "search", "history", "desks", "ask", "peers", "install", "Bash"]) assert.ok(deny.has(g), `${g} (${JSON.stringify(form)})`);
  }
});

test("all field names, list spellings, job values and step values follow the schema", () => {
  for (const [kind, fields] of Object.entries(FRONTMATTER)) {
    const path = PATH[kind];
    assert.ok(path, kind);
    for (const f of fields.filter((f) => !f.legacy)) {
      for (const prefix of ["", f.key]) assert.ok(offered(path, "---\n" + prefix).has(f.key), kind + "/" + f.key);
      if (f.values && f.job) for (const value of f.values) {
        assert.ok(offered(path, `---\n${f.job}:\n  ${f.key}: `).has(value), kind + "/" + f.key + "/" + value);
      }
      if ([f.type].flat().includes("list")) {
        assert.deepEqual(offered(path, `---\n${f.key}: [`), offered(path, `---\n${f.key}:\n  - `), kind + "/" + f.key);
      }
    }
  }
  for (const f of STEP_OPTIONS.filter((f) => !f.legacy)) {
    const body = "---\nname: flow\n---\n1. [[writer]]\n   ";
    assert.ok(offered(PATH.flow, body + f.key).has(f.key));
    for (const v of f.values ?? []) assert.ok(offered(PATH.flow, body + f.key + ": ").has(v), f.key);
  }
});

test("hook references fit their owner, and step rescues insert a link", () => {
  const v: Vocabulary = { ...vocab, agents: ["writer"], tools: ["search-api"], hooks: [
    { name: "review", on: "tool.after" }, { name: "start", on: "run.before" },
    { name: "verify", on: "webhook.before" }, { name: "policy", on: "deploy.before" },
  ] };
  const items = (p: string, text: string) => completionsAt(p, text, text.length, v)?.items ?? [];
  for (const form of ["hooks: ", "hooks: [", "hooks:\n  - "]) {
    const names = (p: string) => items(p, "---\ntrigger: webhook\n" + form).map((i) => i.label);
    assert.deepEqual(names(PATH.flow), ["start", "verify"]);
    assert.deepEqual(names(PATH.agent), ["review", "start"]);
    assert.deepEqual(names(PATH["agents-md"]), ["review", "start", "policy"]);
    assert.deepEqual(names(PATH.skill), []);
  }
  for (const form of ["subagents: [", "subagents:\n  - "]) assert.equal(items(PATH.agent, "---\n" + form)[0].label, "writer");
  const body = "1. [[writer]]\n   ";
  assert.equal(items(PATH.flow, body + "on-fail: ")[0].insert, "[[writer]]");
  assert.equal(items(PATH.flow, body + "delegate: ")[0].label, "writer");
  assert.deepEqual(items(PATH.hook, "---\non: tool.before\ncan: [").map((i) => i.label), ["ask"]);
  assert.ok(items(PATH.hook, "---\non: tool.after\ntool: ").some((i) => i.label === "Bash"));
  assert.equal(items(PATH.hook, "---\non: agent.before\ntool: ").length, 0);
  assert.deepEqual(items(PATH.agent, "---\nguardrail:\n  network: ").map((i) => i.label), ["open", "trusted", "none"]);
});

test("enum lists require a list field in the current mapping", () => {
  for (const text of ["---\npriority: [", "---\ntrigger: [", "---\nother:\n  after: [", "---\nother:\n  after:\n    - "]) {
    assert.equal(offered(PATH.flow, text).size, 0, text);
  }
});

test("step model lists complete only on the option line", () => {
  const start = "1. [[writer]]\n   model:";
  assert.equal(offered(PATH.flow, start + "\n     - ").size, 0);
  assert.ok(offered(PATH.flow, start + " [").has("catalogue-id"));
});

test("after completes exactly one predecessor, plain or linked", () => {
  const v = { ...vocab, flows: ["first", "second"] };
  const choices = (text: string) => completionsAt(PATH.flow, text, text.length, v)?.items ?? [];
  for (const text of ["---\nafter: [first, ", "---\nafter:\n  - first\n  - ", "---\nafter: [first, [[", "---\nafter:\n  - first\n  - [["]) {
    assert.deepEqual(choices(text), [], text);
  }
  assert.equal(choices("---\nafter: [")[0].insert, "first]");
});

test("tool grants retain case in both list forms, HTTP verbs ignore it", () => {
  for (const text of ["tools: [Write, ", "tools:\n  - Write\n  - "]) {
    const got = offered(PATH.agent, "---\n" + text);
    assert.ok(got.has("write"));
    assert.ok(!got.has("Write"));
  }
  for (const text of ["methods: [get, ", "methods:\n  - get\n  - "]) {
    assert.ok(!offered(PATH.tool, "---\n" + text).has("GET"));
  }
});
