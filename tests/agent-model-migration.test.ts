// Prod, 22 Dec 2026: 74 stored agents still said model: fast/default/max,
// which this release refuses. The migration names the family each ran on.
//
//   node --test tests/agent-model-migration.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { migrateAgentModel, migrateAgentSource } from "../src/agent-compute-migration.ts";

const agent = (front: string, body = "You check things.\n\nKeep  spacing   as is.\n") => `---\nname: a\n${front}\n---\n${body}`;

test("each retired word becomes the family it ran on", () => {
  for (const [word, family] of [["fast", "haiku"], ["default", "sonnet"], ["max", "opus"], ['"max"', "opus"]]) {
    const out = migrateAgentModel(agent(`model: ${word}\ntools: [web]`))!;
    assert.match(out, new RegExp(`^model: ${family}$`, "m"), word);
    assert.match(out, /^tools: \[web\]$/m);
    assert.ok(out.endsWith("You check things.\n\nKeep  spacing   as is.\n"));
  }
});

test("a list of models has each retired word replaced", () => {
  const out = migrateAgentModel(agent("model: [fast, default]"))!;
  assert.doesNotMatch(out, /fast|default/);
  assert.match(out, /haiku/);
  assert.match(out, /sonnet/);
});

test("current names, no model and pinned ids are left alone", () => {
  for (const front of ["model: sonnet", "model: opus-5.5", "model: anthropic/claude-haiku-5-5", "description: no model"]) {
    assert.equal(migrateAgentModel(agent(front)), null, front);
  }
});

test("a byte-order mark is kept", () => {
  const out = migrateAgentModel("\uFEFF" + agent("model: fast"))!;
  assert.ok(out.startsWith("\uFEFF---"));
  assert.match(out, /^model: haiku$/m);
});

test("one pass does compute and model together", () => {
  const out = migrateAgentSource(agent("model: max\nresources: { memory: 4Gi }"))!;
  assert.match(out, /^model: opus$/m);
  assert.match(out, /compute:/);
  assert.doesNotMatch(out, /resources:/);
  assert.equal(migrateAgentSource(out), null);
});

test("an inline-map header and an anchored model line are rewritten whole (review, 22 Dec 2026)", () => {
  const inline = migrateAgentModel("---\n{model: max, name: a}\n---\nB\n")!;
  assert.match(inline, /^model: opus$/m);
  assert.match(inline, /^name: a$/m);
  assert.ok(inline.endsWith("\nB\n"));
  const anchored = migrateAgentModel("---\nname: a\nmodel: &m max\nsecond_model: *m\n---\nB\n")!;
  assert.match(anchored, /^model: opus$/m);
  assert.match(anchored, /^second_model: max$/m);
  assert.ok(anchored.endsWith("\nB\n"));
});
