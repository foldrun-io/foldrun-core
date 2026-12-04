// FOL-730: gray-matter reads any `---<word>` first line as a frontmatter
// opener (`---yaml`, `---json`, `--- yaml`), but every check gated on a bare
// `---` line, so such a file was read by the runtime and never checked.
// Now only a bare `---` (trailing spaces allowed) opens frontmatter: any word
// after it is refused at the parse, and the checks see what the parser sees.
import { test } from "node:test";
import assert from "node:assert/strict";
import matter, { configMatter, opensFrontmatter } from "../src/matter.ts";
import { checkFiles, deployIssues } from "../src/deploy.ts";

for (const opener of ["---yaml", "---json", "--- yaml", "---YAML ", "﻿---yaml"]) {
  test(`${JSON.stringify(opener)} is refused at the parse`, () => {
    const src = `${opener}\nname: x\n---\nbody`;
    assert.equal(opensFrontmatter(src), true);
    assert.throws(() => matter(src), /bare `---`/);
    assert.throws(() => configMatter(src), /bare `---`/);
  });
}

test("a bare `---`, with or without trailing spaces, still reads; `----` is not frontmatter", () => {
  assert.deepEqual(matter("---\nname: x\n---\nhi").data, { name: "x" });
  assert.deepEqual(matter("---  \nname: x\n---\nhi").data, { name: "x" });
  assert.deepEqual(matter("---\r\nname: x\r\n---\r\nhi").data, { name: "x" });
  assert.equal(opensFrontmatter("----\nname: x\n---\n"), false);
  assert.equal(opensFrontmatter("# title\n---\n"), false);
  assert.deepEqual(matter("----\nname: x\n---\n").data, {});
});

test("an agent opened `---yaml` is refused by the deploy and reported by check", () => {
  const files = [{ path: "agents/a/agent.md", content: "---yaml\nname: a\ntools: [web]\n---\nYou help.\n" }];
  assert.ok(deployIssues(files as never).some((i) => /agents\/a\/agent\.md/.test(i.where) && /bare `---`/.test(i.message)), JSON.stringify(deployIssues(files as never)));
  const f = checkFiles(files as never);
  assert.ok(f.some((x) => x.file === "agents/a/agent.md" && x.level === "error"), JSON.stringify(f.map((x) => [x.rule, x.file, x.level])));
});

test("a flow opened `--- ` (trailing space) is checked like any other", () => {
  const files = [
    { path: "agents/a/agent.md", content: "---\nname: a\n---\nYou help.\n" },
    { path: "flows/f.md", content: "--- \ntrigger: manual\nidempotency: \"{{x}}\"\ndebounce: 30s\nmodle: fast\n---\n\n1. [[a]] — go\n" },
  ];
  const f = checkFiles(files as never);
  assert.ok(f.some((x) => x.file === "flows/f.md" && x.rule === "config/unknown-field"), JSON.stringify(f.map((x) => [x.rule, x.file])));
  assert.ok(deployIssues(files as never).some((i) => /idempotency-with-debounce/.test(i.message)), "the deploy's frontmatter refusals see it too");
});
