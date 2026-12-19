// The way back past settings plan row 12: an agent the migration moved to
// compute: gets resources: again, resolving to the sandbox it had before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { migrateAgentCompute, revertAgentCompute } from "../src/agent-compute-migration.ts";
import { configMatter } from "../src/matter.ts";
import { removedAgentCompute } from "../src/step-limits.ts";

const agent = (front: string) => `---\nname: a\n${front}\n---\nDo the thing.\n\nKeep this prompt.\n`;

test("an agent moved to compute: and back resolves to the sandbox its old fields gave, prompt unchanged", () => {
  for (const front of [
    "size: heavy",
    "size: small",
    "resources: {cpu: 2, memory: 4Gi}",
    "size: small\nresources:\n  disk: 4Gi",
    "guardrail:\n  resources: {memory: 6Gi}\n  network: none",
  ]) {
    const before = agent(front);
    const moved = migrateAgentCompute(before);
    assert.ok(moved, front);
    const back = revertAgentCompute(moved);
    assert.ok(back, front);
    const parsed = configMatter(back);
    assert.equal(parsed.data.compute, undefined, front);
    assert.equal(parsed.content, configMatter(before).content, front);
    assert.deepEqual(removedAgentCompute(parsed.data)?.replacement, removedAgentCompute(configMatter(before).data)?.replacement, front);
    if (front.startsWith("guardrail")) assert.equal(parsed.data.network, "none", "the rest of guardrail: stays");
    assert.equal(revertAgentCompute(back), null, `${front}: nothing left to put back`);
    assert.equal(migrateAgentCompute(back), moved, `${front}: the migration again gives the same file`);
  }
});

test("an agent with no compute: has nothing to put back", () => {
  assert.equal(revertAgentCompute(agent("model: sonnet")), null);
  assert.equal(revertAgentCompute(agent("size: heavy")), null, "still on the old fields");
});
