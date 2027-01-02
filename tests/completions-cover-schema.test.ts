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
import { READY_SIZES, computeProblem, readySizeText } from "../src/resources.ts";
import { refNames } from "../src/refs.ts";
import { hookNames } from "../src/hooks.ts";
import { parseFlow } from "../src/store.ts";
import matter from "../src/matter.ts";
import { validateSchema } from "../src/json-schema.ts";
import { frontmatterJsonSchema } from "../src/frontmatter-json-schema.ts";
import { TOOL_MAP, RETIRED_TOOLS, PLATFORM_GROUPS, BUILTIN_TOOLS } from "../src/tool-names.ts";

const vocab: Vocabulary = {
  agents: ["writer"], flows: ["release"], tools: ["ticket"], skills: ["edit"], secrets: ["TOKEN"],
  types: ["Guide"], models: [{ id: "catalogue-id", hint: "catalogue" }],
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
  assert.ok(offered(".claude/agents/a.md", "---\ncomp").has("compute"), "a Claude Code subagent is an agent");
  assert.ok(!offered(PATH.agent, "---\nsi").has("size"));
  assert.ok(!offered(PATH.agent, "---\nres").has("resources"));
  assert.ok(offered(PATH.agent, "---\nguardrail:\n  sandbox: ").has("own"), "inside the block that owns it");
  assert.ok(offered(PATH["agents-md"], "---\nobservability:\n  capture: ").has("metadata"));
  assert.ok(!offered(PATH.agent, "---\nmcpServers:\n  sandbox: ").has("own"), "not inside an unrelated mapping");
});

test("schema values only in the frontmatter, and only for a direct child of the job", () => {
  assert.ok(!offered(PATH.agent, "---\nname: a\n---\n\ncomp").has("compute"), "not in the prose");
  assert.ok(offered(PATH.agent, "---\nguardrail: # delegation\n  sandbox: ").has("own"), "a commented header");
  assert.ok(!offered(PATH.agent, "---\nguardrail:\n  compute:\n    sandbox: ").has("own"), "not a grandchild");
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
  for (const form of ["hooks: ", "hooks: [", "hooks:\n  - ", "hooks: [[", "hooks: [ [[", "hooks:\n  - [["]) {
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
  assert.deepEqual(items(PATH.hook, "---\non: agent.before\ncan: [").map((i) => i.label), ["ask"], "FOL-794: an agent's start may be asked about too");
  assert.ok(items(PATH.hook, "---\non: tool.after\ntool: ").some((i) => i.label === "Bash"));
  assert.equal(items(PATH.hook, "---\non: agent.before\ntool: ").length, 0);
  assert.deepEqual(items(PATH.agent, "---\nguardrail:\n  network: ").map((i) => i.label), ["open", "trusted", "none"]);
});

test("enum lists require a list field in the current mapping", () => {
  for (const text of ["---\npriority: [", "---\ntrigger: [", "---\nother:\n  after: [", "---\nother:\n  after:\n    - "]) {
    assert.equal(offered(PATH.flow, text).size, 0, text);
  }
});

test("removed model options do not complete", () => {
  const start = "1. [[writer]]\n   model:";
  assert.equal(offered(PATH.flow, start + "\n     - ").size, 0);
  assert.equal(offered(PATH.flow, start + " [").size, 0);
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

test("all list completion paths keep their owner across CRLF as well as LF", () => {
  for (const [kind, fields] of Object.entries({ ...FRONTMATTER, step: STEP_OPTIONS })) {
    const path = kind === "step" ? PATH.flow : PATH[kind];
    const prefix = kind === "step" ? "1. [[writer]]\n   " : "---\n";
    const complete = (text: string) => {
      const ctx = completionsAt(path, text, text.length, vocab);
      return ctx && { replace: text.slice(ctx.from), query: ctx.query, items: ctx.items };
    };
    for (const f of fields.filter((f) => [f.type].flat().includes("list"))) {
      for (const key of [f.key, ...(f.job ? [f.job + ":\n  " + f.key] : [])]) {
        for (const tail of [" [", " [used, ", " [used, [[", "\n    - ", "\n    - used\n    - ", "\n    - [[used]]\n    - [["]) {
          const lf = prefix + key + ":" + tail;
          assert.deepEqual(complete(lf.replaceAll("\n", "\r\n")), complete(lf), lf);
        }
      }
    }
  }
});

test("a retry can choose the same model again and leaves the list open", () => {
  for (const suffix of ["", "]"]) {
    const text = "1. [[writer]]\n   retry: {times: 2, model: [catalogue-id, ";
    const ctx = completionsAt(PATH.flow, text + suffix, text.length, vocab);
    assert.deepEqual(ctx?.items.map((i) => i.insert), ["catalogue-id"]);
  }
});

test("flow step targets offer agents and flows, while instructions can also link documents", () => {
  const v = { ...vocab, docs: [{ name: "storage/report.txt", hint: "file" }] };
  for (const prefix of ["1. ", "  2? ", "3!. "]) {
    for (const [line, labels] of [[prefix + "[[", ["writer", "flow:release"]], [prefix + "[[writer]] — read [[", ["writer", "flow:release", "storage/report.txt"]]] as const) {
      assert.deepEqual(completionsAt(PATH.flow, line, line.length, v)?.items.map((i) => i.label), labels);
    }
  }
});

test("every suggested rescue and predecessor inserts YAML accepted by its schema", () => {
  const v = { ...vocab, agents: ["writer", "rescuer"], flows: ["first", "final"] };
  for (const [kind, prefix, key] of [["step", "1. [[writer]]\n   ", "on-fail"], ["flow", "---\n", "after"]]) {
    for (const partial of ["", "[[", ...(key === "after" ? ["fi", "[", "\n  - ", "[ [[", "\n  - [["] : [])]) {
      const before = prefix + key + ": " + partial;
      const suffix = partial.startsWith("[") && !partial.startsWith("[[") ? "]" : "";
      const ctx = completionsAt(PATH.flow, before + suffix, before.length, v);
      assert.equal(ctx?.items.length, 2, before);
      for (const item of ctx!.items) {
        const mapping = before.slice(prefix.length, ctx!.from) + (item.insert ?? item.label) + suffix;
        const parsed = matter("---\n" + mapping + "\n---").data;
        assert.deepEqual(validateSchema(parsed, frontmatterJsonSchema(kind)), [], mapping);
      }
    }
  }
});

test("every offered field and step option value round-trips through YAML and its generated schema", () => {
  const names = { ...vocab, agents: ["writer", "123", "true"], flows: ["first", "null"],
    models: [{ id: "@preset/daily", hint: "" }, { id: "42", hint: "" }] };
  for (const [kind, fields] of Object.entries({ ...FRONTMATTER, step: STEP_OPTIONS })) {
    const step = kind === "step";
    const prefix = step ? "1. [[writer]]\n   " : "---\n";
    const schema = frontmatterJsonSchema(kind);
    for (const f of fields.filter((f) => !f.legacy)) {
      for (const key of [f.key, ...(f.job ? [f.job + ":\n  " + f.key] : [])]) {
        const forms = [["", ""]];
        if ([f.type].flat().includes("list")) forms.push(["[", "]"], ["\n    - ", ""]);
        if (f.linkedName) forms.push(["[[", "]]"]);
        for (const [start, end] of forms) {
          const before = prefix + key + ": " + start;
          const ctx = completionsAt(PATH[step ? "flow" : kind], before + end, before.length, names);
          for (const item of ctx?.items ?? []) {
            const mapping = before.slice(prefix.length, ctx!.from) + (item.insert ?? item.label) + end;
            const parsed = matter("---\n" + mapping + "\n---").data;
            const complete = schema.required?.includes("description") ? { description: "Use this on request", ...parsed } : parsed;
            assert.deepEqual(validateSchema(complete, schema), [], kind + ": " + mapping);
          }
        }
      }
    }
  }
});

function accept(path: string, marked: string, label: string, vocabulary = vocab) {
  const cursor = marked.indexOf("|");
  const doc = marked.replace("|", "");
  const ctx = completionsAt(path, doc, cursor, vocabulary)!;
  const item = ctx.items.find((i) => i.label === label)!;
  return doc.slice(0, ctx.from) + (item.insert ?? item.label) + doc.slice(ctx.to ?? cursor);
}

test("a linked tool in an inline list keeps the following item or closing delimiter", () => {
  for (const [tail, expected] of [["]], read]", ["ticket", "read"]], ["]] , read]", ["ticket", "read"]], ["]] ]", ["ticket"]], ["]]]", ["ticket"]]] as const) {
    const doc = accept(PATH.agent, "---\ntools: [ [[|" + tail + "\n---", "ticket");
    assert.deepEqual(refNames(matter(doc).data.tools), expected, doc);
  }
});

test("a linked agent resolves to the selected spelling in YAML and Markdown", () => {
  const agents = ["true", "null", "001"];
  for (const name of agents) {
    for (const form of ["[[|]]", "[ [[|]] ]", "\n  - [[|]]"]) {
      const doc = accept(PATH.agent, "---\nsubagents: " + form + "\n---", name, { ...vocab, agents });
      assert.deepEqual(refNames(matter(doc).data.subagents), [name], doc);
    }
    assert.equal(accept(PATH.flow, "1. [[|]]", name, { ...vocab, agents }), "1. [[" + name + "]]");
  }
});

test("structural flow links only offer names the step parser consumes", () => {
  const flows = ["Daily Report", "bad_name", "daily--report"];
  const line = "1. [[";
  const items = completionsAt(PATH.flow, line, line.length, { ...vocab, flows })!.items;
  assert.deepEqual(items.map((i) => i.label), ["writer", "flow:daily--report"]);
  for (const item of items) assert.equal(parseFlow("f.md", line + item.insert).steps.length, 1);
});

test("accepting a value after a bare colon produces a YAML mapping", () => {
  for (const [key, value] of [["trigger", "manual"], ["model", "catalogue-id"], ["effort", "high"]]) {
    for (const separator of ["", " "]) {
      const doc = accept(PATH.flow, "---\n" + key + ":" + separator + value[0] + "|\n---", value);
      assert.deepEqual(matter(doc).data, { [key]: value });
    }
    const doc = accept(PATH.flow, "---\n" + key + ":|\n---", value);
    assert.deepEqual(matter(doc).data, { [key]: value });
  }
});

test("a block list completion separates the name from the dash", () => {
  for (const marker of ["-", "  -", "  -wr", "  - ", "  - wr"]) {
    const doc = accept(PATH.agent, "---\nsubagents:\n" + marker + "|\n---", "writer");
    assert.deepEqual(matter(doc).data.subagents, ["writer"], doc);
  }
  const linked = accept(PATH.agent, "---\nsubagents:\n  -[[wr|]]\n---", "writer");
  assert.deepEqual(refNames(matter(linked).data.subagents), ["writer"]);
});

test("a skill containing flow punctuation remains one inline list entry", () => {
  for (const name of ["design, review", "compile [scripts]"]) {
    const doc = accept(PATH.agent, "---\nskills: [|]\n---", name, { ...vocab, skills: [name] });
    assert.deepEqual(matter(doc).data.skills, [name], doc);
  }
});

test("step delegation only offers a name the parser will keep", () => {
  const start = "1. [[writer]]\n   delegate: ";
  for (const next of ["", "wr", "[[wr"]) {
    assert.ok(offered(PATH.flow, start + "a, b, c, d, " + next).has("writer"));
    assert.equal(offered(PATH.flow, start + "a, b, c, d, e, " + next).size, 0);
    assert.equal(offered(PATH.flow, start + "[[a]], b, c, d, e, " + next).size, 0);
  }
  assert.deepEqual(parseFlow("f.md", start + "a, b, c, d, writer, ignored").steps[0].delegate, ["a", "b", "c", "d", "writer"]);
});

test("editing the second linked delegate keeps both targets resolvable", () => {
  const doc = accept(PATH.flow, "1. [[writer]]\n   delegate: [[first]], [[wr|]]", "writer");
  assert.deepEqual(parseFlow("f.md", doc).steps[0].delegate, ["first", "writer"]);
});

test("comma-separated linked hooks read back as the selected hook names", () => {
  for (const file of [PATH.agent, PATH["agents-md"]]) {
    for (const name of ["guard", "true"]) {
      const doc = accept(file, "---\nhooks: log, [[|\n---", name, { ...vocab, hooks: [{ name, on: "tool.before" }] });
      assert.deepEqual(hookNames(matter(doc).data.hooks), ["log", name], doc);
    }
  }
});

test("hook lists and links after a bare colon make a YAML mapping", () => {
  for (const [form, expected] of [
    ["[|]", ["guard"]], ["[[|]]", ["guard"]], ["[log, |]", ["log", "guard"]],
    ["[log, [[|]]]", ["log", "guard"]],
  ] as const) {
    const doc = accept(PATH.agent, "---\nname: a\nhooks:" + form + "\n---", "guard");
    assert.deepEqual(hookNames(matter(doc).data.hooks), expected, doc);
  }
});

test("completing a model consumes its qualifier or context suffix", () => {
  for (const model of ["llama:free", "claude-sonnet[1m]"]) {
    const doc = accept(PATH.flow, "---\nmodel: |" + model + " # keep\n---", "catalogue-id");
    assert.equal(doc, "---\nmodel: catalogue-id # keep\n---");
  }
  for (const old of ["|llama:free", '| "llama:free"', '"c|atalogue:0"']) {
    const doc = accept(PATH.flow, "1. [[writer]]\n   retry: {times: 2, model: [" + old + ", fallback]}", "catalogue-id");
    assert.deepEqual(parseFlow("f.md", doc).steps[0].retryModels, ["catalogue-id", "fallback"], doc);
  }
});

test("retry model completion stays open after quoted YAML list items", () => {
  for (const first of ['"claude-sonnet[1m]"', "'claude-sonnet[1m]'", String.raw`"claude-sonnet\u005b1m\u005d"`]) {
    const prefix = `1. [[writer]]\n   retry: {times: 2, model: [${first}, `;
    const doc = accept(PATH.flow, prefix + "cat|]}", "catalogue-id");
    assert.equal(doc, prefix + "catalogue-id]}");
    assert.equal(parseFlow("f.md", doc).steps[0].retryModels?.[1], "catalogue-id");
  }
});

test("an agent's compute: offers the ready sizes, and each one is valid", () => {
  const sizes = READY_SIZES.map(readySizeText);
  assert.deepEqual([...offered(PATH.agent, "---\ncompute: ")], sizes);
  const schema = frontmatterJsonSchema("agent");
  for (const size of sizes) {
    const data = matter(`---\nname: a\ncompute: ${size}\n---\n`).data;
    assert.equal(computeProblem(data.compute, "agent"), null, size);
    assert.ok((schema.properties as Record<string, { examples?: unknown[] }>).compute.examples?.some((e) => JSON.stringify(e) === JSON.stringify(data.compute)), size);
  }
  const above = (rest: string) => completionsAt(PATH.agent, `---\ncompute: ${rest}`, 13, vocab);
  assert.equal(above("\n  memory: 4Gi\n---\n"), null, "a block is written under it");
  assert.equal(above("\n\n  # why\n  memory: 4Gi\n---\n"), null);
  assert.equal(above("\r\n\r\n  memory: 4Gi\r\n---\r\n"), null, "Windows line ends");
  assert.ok(above("\nname: a\n---\n"), "the next field is not its own");
  const line = completionsAt(PATH.agent, "---\ncompute: ", 13, vocab)!;
  assert.equal(line.items[0].insert ?? line.items[0].label, sizes[0], "inserted as written, not quoted");
});
