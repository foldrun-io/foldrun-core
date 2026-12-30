import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlow } from "../src/store.ts";
import { parseEval } from "../src/evals.ts";

test("a flow's and an eval's name is text: an unquoted 0 or true leaves the file's own name", () => {
  for (const yaml of ["0", "true", "2026", "[a]"]) {
    assert.equal(parseFlow("nightly.md", `---\nname: ${yaml}\ntrigger: manual\n---\n1. [[a]] — go`).name, "nightly");
    assert.equal(parseEval("checks.md", `---\nname: ${yaml}\nagent: a\n---\n## works\ntask: go\nexpect:\n- contains: ok`).name, "checks");
  }
  assert.equal(parseFlow("nightly.md", `---\nname: Nightly report\ntrigger: manual\n---\n1. [[a]] — go`).name, "Nightly report");
  assert.equal(parseEval("checks.md", `---\nname: "0"\nagent: a\n---\n## works\ntask: go`).name, "0");
});
