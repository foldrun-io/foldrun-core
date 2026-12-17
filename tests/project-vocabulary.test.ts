import { validateSchema } from "../src/json-schema.ts";
import { matchesTool } from "../src/hooks.ts";
import { completionsAt } from "../src/completions.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { projectVocabulary } from "../src/project-vocabulary.ts";
import { frontmatterJsonSchema } from "../src/frontmatter-json-schema.ts";
import { FRONTMATTER, STEP_OPTIONS } from "../src/frontmatter-fields.ts";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";
import { nearestField } from "../src/nearest-field.ts";

test("schemas describe every field, enum and job member", () => {
  for (const [kind, fields] of Object.entries({ ...FRONTMATTER, step: STEP_OPTIONS })) {
    const { properties } = frontmatterJsonSchema(kind);
    assert.deepEqual(Object.keys(properties), fields.map((f) => f.key));
    for (const f of fields) {
      const p = properties[f.key];
      assert.equal(p.description, f.help);
      assert.equal(!!p.deprecated, !!f.legacy);
      assert.deepEqual(p.enum ?? p.anyOf?.find((s) => s.items)?.items?.enum ?? p.anyOf?.[0].enum, f.values);
      if (f.job) assert.deepEqual(properties[f.job].properties?.[f.key], p);
    }
  }
  const step = frontmatterJsonSchema("step");
  for (const bad of [[], ["writer"], [["one", "two"]], { name: "writer" }]) {
    assert.ok(validateSchema({ "on-fail": bad }, step).length, JSON.stringify(bad));
  }
  assert.throws(() => frontmatterJsonSchema("__proto__"), /Unknown schema/);
  const problems = frontmatterProblems("agent", { efort: "high", size: "hevy" }, nearestField);
  assert.ok(problems.every((p) => /did you mean/.test(p.message)));
  assert.equal(problems.length, 2);
});

test("project discovery combines only the scopes supplied by the caller", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vocabulary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  put("agents/writer/agent.md", "---\ndescription: Write\n---");
  put("flows/daily.md", "---\nname: daily\n---");
  put("library/tools/check/tool.md", "---\nrun: main.py\n---");
  put("agents/writer/skills/edit/SKILL.md", "---\ndescription: Edit prose\n---");
  put("agents/writer/scripts/build.py", "");
  put("agents/writer/skills/local-only/SKILL.md", "---\ndescription: Manual\ndisable-model-invocation: true\n---");
  put("skills/edit/SKILL.md", "---\ndescription: Manual\ndisable-model-invocation: true\n---");
  put("skills/common/SKILL.md", "---\ndescription: Common\n---");
  put("agents/writer/skills/common/SKILL.md", "---\ndescription: Manual\n---");
  put("agents/writer/skills/common/agents/openai.yaml", "policy:\n  allow_implicit_invocation: false");
  put("library/skills/edit/SKILL.md", "---\ndescription: Shadowed\n---");
  put("scripts/publish.py", "");
  put("library/scripts/helper.py", "");
  put("knowledge/house.md", "---\ntitle: Style\ntype: Guide\n---");
  put("storage/report.txt", "");
  put("storage/another.txt", "");
  put("hooks/log/hook.md", "---\non: tool.after\n---");
  put("hooks/log/run.mjs", "");
  put("library/hooks/open/hook.md", "---\non: run.before\n---");
  put("library/hooks/open/run.mjs", "");
  const v = projectVocabulary(root, { libraryDir: path.join(root, "library"), secrets: ["TOKEN"] });
  assert.deepEqual(v.agents, ["writer"]);
  assert.deepEqual(v.flows, ["daily"]);
  assert.deepEqual(v.tools, ["check"]);
  const labels = (file: string, line: string) => {
    const text = "---\n" + line;
    return completionsAt(file, text, text.length, v)?.items.map((i) => i.label);
  };
  for (const form of ["skills: [", "skills:\n  - ", "skills: [[", "skills:\n  - [["]) {
    assert.deepEqual(labels("agents/writer/agent.md", form), ["edit"]);
    assert.deepEqual(labels("agents/other/agent.md", form), ["common"]);
  }
  const shared = ["account/scripts/helper.py", "workspace/scripts/publish.py"];
  assert.deepEqual(labels("agents/writer/agent.md", "  run: "), [...shared, "scripts/build.py"].sort());
  assert.deepEqual(labels("agents/other/agent.md", "  run: "), shared);
  assert.deepEqual(labels("tools/build/tool.md", "run: "), shared);
  assert.deepEqual(v.skills, ["common"]);
  assert.deepEqual(v.hooks, [{ name: "log", on: "tool.after" }, { name: "open", on: "run.before" }]);
  assert.deepEqual(v.scripts, ["account/scripts/helper.py", "workspace/scripts/publish.py"]);
  assert.deepEqual(v.types, ["Guide"]);
  assert.ok(v.docs?.some((d) => d.name === "house" && d.hint === "knowledge — Style"));
  assert.ok(v.docs?.some((d) => d.name === "storage/report.txt"));
  assert.deepEqual(v.secrets, ["TOKEN"]);
  const local = projectVocabulary(root);
  assert.deepEqual(projectVocabulary(root, { storageFiles: [{ path: "report.txt" }, { path: "another.txt" }] }).docs, local.docs);
  assert.deepEqual(local.hooks, [v.hooks![0]]);
  assert.deepEqual(local.tools, []);
  assert.deepEqual(local.secrets, []);
});

test("discovery uses deploy's agent import roots, tool precedence and callable hook matchers", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vocab-project-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file: string, body = "") => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  };
  for (const rel of ["agents/writer/agent.md", ".agents/agents/writer.md", ".agents/agents/editor.md", ".claude/agents/editor.md", ".claude/agents/reviewer.md", ".claude/agents/code_reviewer.md", "agents/bad_name/agent.md"]) put(rel);
  fs.symlinkSync("editor.md", path.join(root, ".agents/agents/linked.md"));
  put("flows/broken.md", "---\nname: 123\n---");
  put("flows/first.md", "---\nname: first\n---");
  put("tools/ticket/tool.md", "---\nbase: https://api.example\n---");
  put("tools/remote/tool.md", "---\ncommand: server\n---");
  put("gallery/tools/ticket/tool.md", "---\nrun: run.py\n---");
  put("gallery/tools/format-text/tool.md", "---\nrun: run.py\n---");
  put("gallery/tools/report/tool.md", "---\nbase: https://api.example\n---");
  put("library/tools/report/tool.md", "---\nrun: run.py\n---");
  for (const name of ["editor", "reviewer"]) {
    put(`agents/${name}/scripts/${name}.py`);
    put(`agents/${name}/skills/${name}.md`, "---\ndescription: Local task\n---");
  }
  const v = projectVocabulary(root, { galleryDir: path.join(root, "gallery"), libraryDir: path.join(root, "library") });
  await t.test("native and imported agents appear once, symlinks are skipped", () => {
    assert.deepEqual(v.agents, ["editor", "reviewer", "writer"]);
  });
  await t.test("imported manifests receive their own private resources", () => {
    for (const [name, dir] of [["editor", ".agents"], ["reviewer", ".claude"]]) {
      for (const [line, label] of [["skills: [", name], ["  run: ", `scripts/${name}.py`]]) {
        const doc = "---\n" + line;
        const items = completionsAt(`${dir}/agents/${name}.md`, doc, doc.length, v)?.items;
        assert.deepEqual(items?.map((item) => item.label), [label]);
      }
    }
  });
  await t.test("a numeric flow name never reaches the completion filter", () => {
    assert.deepEqual(v.flows, ["first"]);
    const text = "---\nafter: [";
    assert.equal(completionsAt("flows/f.md", text, text.length, v)?.items[0].label, "first");
  });
  await t.test("a project can grant a gallery tool without an installed copy", () => {
    assert.deepEqual(v.tools, ["format-text", "remote", "report", "ticket"]);
    assert.ok(!projectVocabulary(root).tools.includes("format-text"));
  });
  await t.test("a suggested hook matcher catches its wire name under the winning definition", () => {
    const text = "---\non: tool.before\ntool: ";
    const labels = completionsAt("hooks/test/hook.md", text, text.length, v)!.items.map((i) => i.label);
    for (const [matcher, wire] of [["call_ticket", "mcp__foldrun_apis__call_ticket"], ["format_text", "mcp__foldrun_scripts__format_text"], ["report", "mcp__foldrun_scripts__report"], ["mcp__remote__*", "mcp__remote__search"]]) {
      assert.ok(labels.includes(matcher) && matchesTool(matcher, wire), matcher);
    }
    for (const wrong of ["ticket", "remote", "format-text", "call_report"]) assert.ok(!labels.includes(wrong), wrong);
  });
});

test("effort aliases and their normalized spellings validate while completions stay canonical", () => {
  const step = frontmatterJsonSchema("step");
  assert.ok(validateSchema({ effort: "high" }, step).length);
  assert.ok(validateSchema({ model: "opus" }, step).length);
  assert.deepEqual(validateSchema({ retry: { times: 1, model: "opus", effort: "high" } }, step), []);
  for (const retry of [2, { times: 2, model: ["sonnet", "opus"] }, { times: 1, effort: "quick" }]) {
    assert.deepEqual(validateSchema({ retry }, step), []);
  }
  for (const retry of [6, 1.5, {}, { times: 0 }, { times: 1, model: [] }, { times: 1, effort: "bad" }, { times: 2, other: 1 }]) {
    assert.ok(validateSchema({ retry }, step).length, JSON.stringify(retry));
  }
  for (const kind of ["agent", "flow", "eval"]) {
    const schema = frontmatterJsonSchema(kind);
    for (const effort of ["quick", "highest", "  QuIcK  ", "high"]) {
      assert.deepEqual(validateSchema({ effort }, schema), [], kind + "/" + effort);
    }
    assert.ok(validateSchema({ effort: "quicker" }, schema).length);
  }
  const text = "---\neffort: ";
  assert.deepEqual(completionsAt("flows/f.md", text, text.length, { agents: [], flows: [], skills: [], tools: [], secrets: [], scripts: [], types: [] })!.items.map((i) => i.label), ["low", "medium", "high", "xhigh", "max"]);
});

test("job members can appear at either level, once per field", () => {
  const schema = frontmatterJsonSchema("agent");
  assert.ok(validateSchema({ network: "open", guardrail: { network: "none" } }, schema).length);
  for (const doc of [{ network: "open" }, { guardrail: { network: "none" } }, { network: "open", guardrail: { sandbox: "own" } }]) {
    assert.deepEqual(validateSchema(doc, schema), []);
  }
});

test("schema enums accept the case and whitespace each reader normalizes", () => {
  for (const kind of ["agent", "agents-md"]) {
    const schema = frontmatterJsonSchema(kind);
    assert.deepEqual(validateSchema({ units: "Imperial" }, schema), []);
    assert.ok(validateSchema({ units: " Imperial " }, schema).length);
  }
  const schema = frontmatterJsonSchema("flow");
  assert.deepEqual(validateSchema({ protocol: " SSE " }, schema), []);
  assert.deepEqual(validateSchema({ output: "JSON" }, frontmatterJsonSchema("step")), []);
  assert.ok(validateSchema({ protocol: "smtp" }, schema).length);
});

test("unavailable flows do not hide the rest of the vocabulary", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vocabulary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "flows");
  fs.mkdirSync(path.join(dir, "archive.md"), { recursive: true });
  fs.symlinkSync("gone", path.join(dir, "dangling.md"));
  fs.writeFileSync(path.join(dir, "daily.md"), "");
  const removed = path.join(dir, "removed.md");
  fs.writeFileSync(removed, "");
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (args[0] === removed) throw new Error("flow disappeared after listing");
    return read(...args);
  });
  assert.deepEqual(projectVocabulary(root).flows, ["daily"]);
});

test("an unavailable skill entry does not hide its siblings", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vocab-skills-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skills = path.join(root, "skills");
  fs.mkdirSync(path.join(skills, "bad", "SKILL.md"), { recursive: true });
  fs.symlinkSync("missing", path.join(skills, "dangling"));
  fs.writeFileSync(path.join(skills, "good.md"), "---\ndescription: Good\n---");
  assert.deepEqual(projectVocabulary(root).skills, ["good"]);
});

test("unavailable tools leave sibling tools and flows in the vocabulary", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vocab-tools-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "tools/broken/tool.md"), { recursive: true });
  fs.symlinkSync("missing", path.join(root, "tools/dangling.md"));
  fs.writeFileSync(path.join(root, "tools/good.md"), "---\ncommand: good\n---");
  fs.mkdirSync(path.join(root, "flows"));
  fs.writeFileSync(path.join(root, "flows/daily.md"), "");
  const v = projectVocabulary(root);
  assert.deepEqual(v.tools, ["good"]);
  assert.deepEqual(v.flows, ["daily"]);
});

test("the generated step schema accepts a wait in seconds, a duration or an event", () => {
  for (const wait of [30, "30m", "event"]) {
    assert.deepEqual(validateSchema({ wait }, frontmatterJsonSchema("step")), []);
  }
});
