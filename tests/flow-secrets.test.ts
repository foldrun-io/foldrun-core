// Which secrets a flow needs and which are unset (flowSecretsReader), and
// whether it ever completed (flowHasCompletedRun). Names only, never values.
//
//   node --test tests/flow-secrets.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-flow-secrets-"));
process.env.FOLDRUN_DATA = root;
process.env.FOLDRUN_SECRET_KEY ??= "flow-secrets-test-key";
const { flowSecretsReader } = await import("../src/runner.ts");
const { flowHasCompletedRun, listFlows, writeRun } = await import("../src/store.ts");
const { setSecret } = await import("../src/secrets.ts");

const put = (rel: string, body: string) => {
  const file = path.join(root, "acme/workspaces/desk", rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
put("AGENTS.md", "---\nname: desk\n---\n");
put("agents/a/agent.md", "---\nname: a\nsecrets: [A_KEY]\ntools: [sheet]\n---\nx\n");
put("agents/b/agent.md", "---\nname: b\nsecrets: [B_KEY, SERPER_API_KEY, CONTEXT7_API_KEY]\n---\nx\n");
put("tools/sheet/tool.md", "---\nname: sheet\ndescription: reads\nrun: node run.mjs\nsecrets: [SHEET_URL]\n---\n");
put("tools/sheet/run.mjs", "");
put("tools/other.md", "---\nname: other\ndescription: not granted\nrun: node x.mjs\nsecrets: [NOT_GRANTED]\n---\n");
put("flows/one.md", "---\nname: one\ntrigger: manual\n---\n\n1. [[a]] — go\n");
put("flows/two.md", "---\nname: two\ntrigger: manual\n---\n\n1. [[b]] — go\n2. [[flow:one]] — go\n");

test("one reader answers every flow; a tool counts only where it is granted; set in the project or the organization is set", () => {
  setSecret("acme", "A_KEY", "value-a", "desk");
  setSecret("acme", "B_KEY", "value-b");
  const read = flowSecretsReader("acme", "desk");
  const by = Object.fromEntries(listFlows("acme", "desk").map((f) => [f.name, read(f)]));
  assert.deepEqual(by.one, { needed: ["A_KEY", "SHEET_URL"], missing: ["SHEET_URL"] });
  assert.deepEqual(by.two, { needed: ["A_KEY", "B_KEY", "SHEET_URL"], missing: ["SHEET_URL"] });
  assert.doesNotMatch(JSON.stringify(by), /value-/);
});

test("a flow has completed once any run of it has, and no other flow's", () => {
  const run = (id: string, flow: string, status: string) => writeRun("acme", "desk", { id, flow, status, startedAt: new Date().toISOString(), steps: [] } as never);
  run("run-1", "one", "failed");
  run("run-2", "two", "completed");
  assert.equal(flowHasCompletedRun("acme", "desk", "one"), false);
  assert.equal(flowHasCompletedRun("acme", "desk", "two"), true);
});
