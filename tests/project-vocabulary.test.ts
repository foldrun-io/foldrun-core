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
      assert.deepEqual(p.enum ?? p.anyOf?.find((s) => s.items)?.items?.enum, f.values);
      if (f.job) assert.deepEqual(properties[f.job].properties?.[f.key], p);
    }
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
  assert.deepEqual(v.skills, ["edit"]);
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
