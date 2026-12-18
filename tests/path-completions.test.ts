import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { completionsAt, fieldCompletions, flowOptionCompletionsAt, type Vocabulary } from "../src/completions.ts";
import { projectVocabulary } from "../src/project-vocabulary.ts";
import { projectPaths } from "../src/project-inventory.ts";
import { parseFlow } from "../src/store.ts";
import { scanFiles } from "../src/scan.ts";
import { projectPathCheck } from "../src/path-check.ts";
import { checkProjectFiles } from "../src/workspace-check.ts";

const vocab: Vocabulary = {
  agents: [], flows: [], tools: [], secrets: [], skills: [], types: [], members: ["ana@example.com"],
  paths: ["agents/", "agents/writer/", "agents/writer/agent.md", "schemas/", "schemas/lead.json", "schemas/weekly report.json",
    "storage/", "storage/drafts/", "storage/drafts/list.csv", "storage/drafts/weekly report.md"],
  hookTools: ["mcp__crm__*"],
};

function flow(line: string) {
  const text = "1. [[writer]] — Write\n   " + line;
  return completionsAt("flows/news.md", text, text.length, vocab);
}

test("flow paths complete one folder at a time in each of the path fields", () => {
  assert.deepEqual(flow("inputs: project/")?.items.map(i => i.label), ["project/agents/", "project/schemas/", "project/storage/"]);
  assert.deepEqual(flow("inputs: project/schemas/lead.json, workspace/st")?.items.map(i => i.insert), ["workspace/storage/"]);
  assert.equal(flow("preview: d")?.items[0].insert, "drafts/");
  assert.equal(flow("preview: project/st")?.items[0].insert, "project/storage/");
  assert.equal(flow("schema: schemas/l")?.items[0].insert, "schemas/lead.json");
  const quoted = flow("schema: schemas/we")?.items[0].insert;
  assert.equal(quoted, '"schemas/weekly report.json"');
  assert.equal(parseFlow("news.md", `1. [[writer]] — Write\n   schema: ${quoted}`).steps?.[0].schemaPath, "schemas/weekly report.json");
  assert.equal(flow("verify: file: draft")?.items.length ?? 0, 0);
  for (const key of ["verify: file:", "each: rows of", "when: rows of", "run: cat"]) {
    assert.equal(flow(key + " project/storage/drafts/li")?.items[0].insert, "project/storage/drafts/list.csv", key);
  }
  assert.equal(flow("run: cat workspace/storage/drafts/we")?.items[0].insert, "'workspace/storage/drafts/weekly report.md'");
  assert.equal(flow('run: cat "project/storage/drafts/we')?.items[0].insert, 'project/storage/drafts/weekly report.md"');
  const command = "cat project/storage/drafts/li --sort";
  const cursor = command.indexOf(" --sort");
  const option = flowOptionCompletionsAt("run", command, cursor, vocab)!;
  assert.equal(command.slice(0, option.from) + option.items[0].insert + command.slice(option.to),
    "cat project/storage/drafts/list.csv --sort");
  assert.equal(flow("run: echo https://example.com/project/st")?.items.length ?? 0, 0);
});

test("replacing a project path in agent prose preserves surrounding punctuation", () => {
  const text = "Read `project/storage/drafts/weekly rep.md` first.";
  const cursor = text.indexOf("rep.md") + 3;
  const found = completionsAt("agents/writer/agent.md", text, cursor, vocab)!;
  assert.equal(text.slice(0, found.from) + found.items[0].insert + text.slice(found.to),
    "Read `project/storage/drafts/weekly report.md` first.");
});

test("project vocabulary uses public project paths and the hosted storage index", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const rel of ["scripts/empty", "storage/scratch", "state/browser", ".git"]) fs.mkdirSync(path.join(root, rel), { recursive: true });
  for (const rel of ["storage/scratch/stale.txt", "state/browser/login.json", ".git/config", "scripts/helper.py"]) fs.writeFileSync(path.join(root, rel), "");
  const local = projectPaths(root);
  assert.ok(local.complete);
  assert.ok(local.paths.includes("storage/scratch/stale.txt"));
  const hosted = projectVocabulary(root, { storageFiles: [{ path: "drafts/a.md" }] });
  for (const name of ["scripts/empty/", "scripts/helper.py", "storage/", "storage/drafts/", "storage/drafts/a.md"]) assert.ok(hosted.paths?.includes(name), name);
  for (const name of [".git/config", "state/browser/login.json", "storage/scratch/stale.txt"]) assert.ok(!hosted.paths?.includes(name), name);
});

test("check warns on missing paths and renamed hook events with actionable replacements", () => {
  const findings = scanFiles([
    { path: "agents/writer/agent.md", content: "Read `project/storage/drafts/lits.csv`." },
    { path: "flows/news.md", content: "1. [[writer]] — Write\n   each: rows of project/storage/drafts/lits.csv\n   inputs: project/storage/drafts/*.csv" },
    { path: "hooks/test/hook.md", content: "---\non: tool.call\n---\n" },
  ], { projectPaths: vocab.paths });
  const paths = findings.filter(f => f.rule === "paths/missing");
  assert.equal(paths.length, 2);
  assert.ok(paths.every(f => f.level === "warn" && f.message.includes("project/storage/drafts/list.csv")));
  const hook = findings.find(f => f.rule === "hook/renamed-event");
  assert.equal(hook?.level, "warn");
  assert.match(hook!.message, /tool\.before/);
  assert.ok(fieldCompletions("hooks/test/hook.md", "on", vocab).some(item => item.label === "tool.before"));
  assert.ok(fieldCompletions("hooks/test/hook.md", "tool", vocab).some(item => item.label === "mcp__crm__*"));
  assert.ok(fieldCompletions("flows/news.md", "approvers", vocab, { list: true }).some(item => item.label === "ana@example.com"));
});

test("double-quoted command completions preserve literal shell metacharacters", () => {
  const label = 'project/storage/drafts/we $HOME `draft` \\ "final".md';
  const source = 'example "project/storage/drafts/we.md" --flag';
  const cursor = source.indexOf(".md");
  const result = flowOptionCompletionsAt("run", source, cursor, { ...vocab, paths: [label.slice(8)] })!;
  assert.equal(result.items[0].label, label);
  assert.equal(source.slice(0, result.from) + result.items[0].insert + source.slice(result.to),
    'example "project/storage/drafts/we \\$HOME \\`draft\\` \\\\ \\"final\\".md" --flag');
});

test("a completed command with escaped quotes and backslashes still passes the path check", () => {
  const filename = 'storage/weekly "report" \\.md';
  const paths = [filename];
  const text = '1. [[writer]] — Write\n   run: example "project/storage/we';
  const result = completionsAt("flows/news.md", text, text.length, { ...vocab, paths })!;
  const content = text.slice(0, result.from) + result.items[0].insert;
  const files = [{ path: "flows/news.md", content }];
  assert.deepEqual(scanFiles(files, { projectPaths: paths, only: ["paths/missing"] }), []);
  const missing = scanFiles(files, { projectPaths: [], only: ["paths/missing"] });
  assert.equal(missing.length, 1);
  assert.ok(missing[0].message.includes(filename));
});

test("path lists omit filenames that would split into multiple entries", () => {
  const withCommas = { ...vocab, paths: ["storage/draft,final.md", "storage/draft.md"] };
  for (const [key, source] of [["inputs", "project/storage/dr"], ["preview", "dr"]]) {
    assert.deepEqual(flowOptionCompletionsAt(key, source, source.length, withCommas)?.items.map(i => i.label),
      [key === "inputs" ? "project/storage/draft.md" : "draft.md"]);
  }
  const source = "project/storage/{a,b}.md, project/storage/dr";
  assert.equal(flowOptionCompletionsAt("inputs", source, source.length, withCommas)?.items[0].label, "project/storage/draft.md");
});

test("prose completion quotes spaces and preserves a quote already in the text", () => {
  for (const [file, heading] of [["agents/writer/agent.md", ""], ["flows/news.md", "1. [[writer]] — "]]) {
    for (const quote of ["", '"', "'", "`"]) {
      const text = heading + "Read " + quote + "project/storage/drafts/we" + quote + " first.";
      const cursor = text.indexOf(" first.") - quote.length;
      const result = completionsAt(file, text, cursor, vocab)!;
      const completed = text.slice(0, result.from) + result.items[0].insert + text.slice(result.to);
      const outputQuote = quote || '"';
      assert.equal(completed, heading + "Read " + outputQuote + "project/storage/drafts/weekly report.md" + outputQuote + " first.");
      assert.deepEqual(scanFiles([{ path: file, content: completed }], { projectPaths: vocab.paths, only: ["paths/missing"] }), []);
    }
  }
});

test("scalar flow approvers offer members and the admins keyword", () => {
  const labels = fieldCompletions("flows/news.md", "approvers", vocab).map(item => item.label);
  assert.deepEqual(labels.sort(), ["admins", "ana@example.com"]);
});

test("parsed inputs keep a real directory named project", () => {
  const content = "1. [[writer]] — Write\n   inputs: project/project/keep.json, project/project/missing.json";
  const findings = scanFiles([{ path: "flows/news.md", content }], {
    only: ["paths/missing"],
    projectPaths: ["project/keep.json", "missing.json"],
  });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /"project\/missing\.json"/);
});

test("missing step paths carry each option line for selective ignores", () => {
  const content = [
    "---", "trigger: manual", "---", "", "1. [[writer]] — Write",
    "   inputs: project/storage/source.csv",
    "   <!-- foldrun-ignore paths/missing: written by an earlier step -->",
    "   preview: out.csv",
    "   verify: file: project/storage/checked.csv",
    "   each: rows of project/storage/rows.csv",
  ].join("\n");
  const findings = scanFiles([{ path: "flows/news.md", content }], { only: ["paths/missing"], projectPaths: vocab.paths });
  assert.deepEqual(findings.map(f => f.line), [6, 9, 10]);
});

test("glob checks narrow candidates by a literal prefix and share a work budget", () => {
  const paths = Array.from({ length: 400 }, (_, i) => `unrelated/${"a".repeat(90)}${i}.txt`);
  const check = projectPathCheck([...paths, "storage/drafts/list.csv"]);
  assert.equal(check("storage/drafts/l{ist,ogs}.csv"), null);
  assert.equal(check("storage/drafts/*.zip"), "");
  assert.equal(check("**/*.csv"), null);
  assert.equal(check("unrelated/a?.txt"), "");
  assert.equal(check("unrelated/a??.txt"), "");
  assert.equal(check("unrelated/a???.txt"), null);
  assert.equal(check("storage/drafts/not-here.csv"), "");
});

test("single-project workspace checks use the plain storage directory", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-local-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.FOLDRUN_WORKSPACE;
  process.env.FOLDRUN_WORKSPACE = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.FOLDRUN_WORKSPACE;
    else process.env.FOLDRUN_WORKSPACE = previous;
  });
  fs.mkdirSync(path.join(dir, "storage"));
  fs.writeFileSync(path.join(dir, "storage/local.csv"), "");
  const findings = checkProjectFiles("default", "default", [{
    path: "flows/news.md",
    content: "1. [[writer]] — Write\n   inputs: project/storage/local.csv, project/storage/absent.csv",
  }], new Set());
  const missing = findings.filter(f => f.rule === "paths/missing");
  assert.equal(missing.length, 1);
  assert.match(missing[0].message, /absent\.csv/);
});

test("scalar approver completion replaces only the entry at the cursor", () => {
  const complete = (source: string) => {
    const cursor = source.indexOf("|");
    const text = source.replace("|", "");
    const found = completionsAt("flows/news.md", text, cursor, vocab)!;
    const item = found.items.find(i => i.label === "ana@example.com")!;
    return text.slice(0, found.from) + (item.insert ?? item.label) + text.slice(found.to);
  };
  assert.equal(complete("---\napprovers: a|l, bob@example.com"), "---\napprovers: ana@example.com, bob@example.com");
  assert.equal(complete("---\napprovers: bob@example.com, |"), "---\napprovers: bob@example.com, ana@example.com");
  assert.equal(complete('---\napprovers: "a|, bob@example.com"'), '---\napprovers: "ana@example.com, bob@example.com"');
});

test("list completion keeps later entries inside whole-value quotes", () => {
  const value = '"project/storage/drafts/li.csv, project/schemas/{a,b}.json"';
  const cursor = value.indexOf(".csv");
  const result = flowOptionCompletionsAt("inputs", value, cursor, vocab)!;
  const completed = value.slice(0, result.from) + result.items[0].insert + value.slice(result.to);
  assert.equal(completed, '"project/storage/drafts/list.csv, project/schemas/{a,b}.json"');
  assert.deepEqual(parseFlow("news.md", `1. [[writer]] — Write\n   inputs: ${completed}`).steps?.[0].inputs,
    ["storage/drafts/list.csv", "schemas/{a,b}.json"]);
});

test("inputs offer none alongside paths only for the first entry", () => {
  const empty = flow("inputs: ")?.items.map(i => i.label);
  assert.ok(empty?.includes("none"));
  assert.ok(empty?.includes("project/storage/"));
  assert.ok(!flow("inputs: project/schemas/lead.json, ")?.items.some(i => i.label === "none"));
});

test("preview completion can descend into a folder named storage", () => {
  const paths = { ...vocab, paths: ["storage/", "storage/storage/", "storage/storage/report.md"] };
  const complete = (text: string) => flowOptionCompletionsAt("preview", text, text.length, paths)?.items[0].insert;
  assert.equal(complete("st"), "project/storage/storage/");
  const completed = complete(complete("st") + "re");
  assert.equal(completed, "project/storage/storage/report.md");
  assert.deepEqual(parseFlow("news.md", `1. [[writer]] — Write\n   preview: ${completed}`).steps?.[0].preview, ["storage/report.md"]);
});

test("rows-of completion strips inner path quotes and preserves spaces", () => {
  const csv = "project/storage/drafts/weekly report.csv";
  const paths = { ...vocab, paths: [csv.slice(8)] };
  for (const key of ["each", "when"]) {
    for (const value of ['rows of "project/storage/drafts/we', "rows of 'project/storage/drafts/we.csv'"]) {
      const cursor = value.indexOf("we") + 2;
      const result = flowOptionCompletionsAt(key, value, cursor, paths)!;
      const completed = value.slice(0, result.from) + result.items[0].insert + value.slice(result.to);
      assert.equal(completed, "rows of " + csv);
      const step = parseFlow("news.md", `1. [[writer]] — Write\n   ${key}: ${completed}`).steps?.[0];
      assert.equal(key === "each" ? step?.eachPath : step?.when, key === "each" ? csv : completed);
    }
  }
});

test("shell paths keep commas in the same argument when checking and replacing", () => {
  const paths = ["storage/report,old.md", "storage/report.md"];
  const command = "cat project/storage/report,old.md --flag";
  const files = [{ path: "flows/news.md", content: `1. [[writer]] — Write\n   run: ${command}` }];
  assert.deepEqual(scanFiles(files, { only: ["paths/missing"], projectPaths: paths }), []);
  const result = flowOptionCompletionsAt("run", command, command.indexOf(","), { ...vocab, paths })!;
  const item = result.items.find(i => i.label === "project/storage/report.md")!;
  assert.equal(command.slice(0, result.from) + item.insert + command.slice(result.to),
    "cat project/storage/report.md --flag");
});

test("file assertions, rows and schemas use literal paths even when a glob would match", () => {
  const content = [
    "1. [[writer]] — Write",
    "   inputs: project/storage/*.md",
    "   verify: file: project/storage/*.md",
    "   schema: project/storage/*.json",
    "   when: rows of project/storage/*.csv",
    "2. [[writer]] — Write again",
    "   each: rows of project/storage/*.csv",
  ].join("\n");
  const findings = scanFiles([{ path: "flows/news.md", content }], {
    only: ["paths/missing"], projectPaths: ["storage/report.md", "storage/schema.json", "storage/records.csv"],
  });
  assert.deepEqual(findings.map(f => f.line), [3, 4, 5, 7]);
});

test("nearby path suggestions share a budget, while missing references still warn", () => {
  const paths = Array.from({ length: 200 }, (_, i) => `flat/${"x".repeat(128)}${String(i).padStart(3, "0")}.md`);
  const check = projectPathCheck(["storage/report.csv", ...paths]);
  assert.equal(check("storage/repor.csv"), "storage/report.csv");
  check(`flat/${"z".repeat(128)}000.md`);
  assert.equal(check("storage/rerport.csv"), "");
  assert.equal(check("storage/report.csv"), null);
  assert.equal(check("absent.txt"), "");
});

test("deployed checks distinguish a corrupt filesystem storage index from an empty one", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-storage-check-"));
  const previous = { data: process.env.FOLDRUN_DATA, workspace: process.env.FOLDRUN_WORKSPACE };
  process.env.FOLDRUN_DATA = root;
  delete process.env.FOLDRUN_WORKSPACE;
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previous.data === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous.data;
    if (previous.workspace !== undefined) process.env.FOLDRUN_WORKSPACE = previous.workspace;
  });
  fs.mkdirSync(path.join(root, "acme", "workspaces", "desk"), { recursive: true });
  const store = path.join(root, "acme", "storage", "desk");
  fs.mkdirSync(store, { recursive: true });
  const index = path.join(store, "index.json");
  const check = () => checkProjectFiles("acme", "desk", [{
    path: "flows/news.md", content: "1. [[writer]] — Write\n   verify: file: project/storage/queue.csv",
  }], new Set()).filter(f => f.rule === "paths/missing");
  assert.equal(check().length, 1);
  fs.writeFileSync(index, '{"version":1,"files":[]}');
  assert.equal(check().length, 1);
  for (const malformed of ["{", '{"files":null}']) {
    fs.writeFileSync(index, malformed);
    assert.deepEqual(check(), []);
  }
});

test("the schema field editor completes paths outside inline JSON", () => {
  const value = "schemas/le.json";
  const result = flowOptionCompletionsAt("schema", value, 10, vocab)!;
  assert.equal(value.slice(0, result.from) + result.items[0].insert + value.slice(result.to), "schemas/lead.json");
  const inline = '{\n  "default": "project/storage/drafts/li';
  assert.equal(flowOptionCompletionsAt("schema", inline, inline.length, vocab), null);
});
