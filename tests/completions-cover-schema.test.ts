// The editor offers everything the format accepts (owner, 4 Dec 2026: "add
// also all missing frontmatters"): every closed value of every field in
// frontmatter-fields.ts, and every tool grant the runtime serves. Found
// missing that day: size, media, sandbox, permissionMode, priority, capture,
// deploy_block, issues, delivery, persisted, test_mode, six flow triggers,
// eval's deploy/runs, and the tools search, history, desks, debate, review.
import test from "node:test";
import assert from "node:assert/strict";
import { completionsAt, type Vocabulary } from "../src/completions.ts";
import { FRONTMATTER } from "../src/frontmatter-fields.ts";
import { TOOL_MAP, RETIRED_TOOLS, PLATFORM_GROUPS, BUILTIN_TOOLS } from "../src/tool-names.ts";

const vocab: Vocabulary = { agents: [], flows: [], tools: [], skills: [], secrets: [], scripts: [], types: [] };
const PATH: Record<string, string> = { agent: "agents/a/agent.md", flow: "flows/f.md", tool: "tools/t/tool.md", "agents-md": "AGENTS.md", eval: "evals/e.md", skill: "skills/s/SKILL.md" };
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

test("disallowedTools: offers only what a denial takes away", async () => {
  const { UNDENIABLE } = await import("../src/completions.ts");
  for (const form of ["---\ndisallowedTools: [", "---\ndisallowedTools:\n  - "]) {
    const deny = offered(PATH.agent, form);
    for (const g of UNDENIABLE) assert.ok(!deny.has(g), `${g} is not offered as a denial`);
    assert.ok(deny.has("Bash") && deny.has("install"), form);
  }
});
