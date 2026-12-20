// modelWordProblem: what the agents route's PATCH and `foldrun agent link
// --model` accept as an agent's model: (14 Dec 2026).
import test from "node:test";
import assert from "node:assert/strict";
import { modelWordProblem } from "../src/model-names.ts";

test("a family, a pinned version, a full id or provider/model is a model name", () => {
  for (const w of ["opus", "sonnet", "haiku", "fable", "opus-5.5", "claude-opus-5-5", "claude-sonnet-5-5[1m]", "openai/gpt-5.5", "us.anthropic.claude-opus-5-5-v1:0", " haiku "]) {
    assert.equal(modelWordProblem(w), null, w);
  }
});

test("only the three qualified foldrun tiers are accepted", () => {
  for (const tier of ["fast", "default", "max"]) assert.equal(modelWordProblem(`foldrun/${tier}`), null);
  assert.match(modelWordProblem("foldrun/other")!, /names no provider/);
});

test("empty, several words, markup or a retired tier word is refused with the names to use", () => {
  assert.match(modelWordProblem("")!, /names a model — fable, opus, sonnet or haiku/);
  assert.match(modelWordProblem(undefined)!, /names a model/);
  assert.match(modelWordProblem("opus please")!, /"opus please" is not a model name/);
  assert.match(modelWordProblem("opus\nsecrets: [X]")!, /is not a model name/);
  assert.match(modelWordProblem("x".repeat(201))!, /is not a model name/);
  assert.match(modelWordProblem("opneai/gpt-5.5")!, /names no provider foldrun routes to/);
  assert.match(modelWordProblem("opus-5.5[1m]")!, /is not a model name/);
  for (const w of ["openai/", "/gpt-5.5", "bedrock/anthropic.claude-sonnet-4-5-v1:0[1m]", "openai/gpt+5", "a@b"]) assert.match(modelWordProblem(w)!, /is not a model name/, w);
  // Shown quoted: a newline or an escape is printed, not acted on.
  assert.doesNotMatch(modelWordProblem("opus\nsecrets: [X]")!, /\n/);
  assert.match(modelWordProblem("op\u001b[31mus")!, /"op\\u001b\[31mus"/);
  assert.match(modelWordProblem("fast")!, /no longer a model name/);
  assert.match(modelWordProblem("default")!, /no longer a model name/);
});

test("a provider/model name it accepts is one the runner routes to that provider", async () => {
  const { namedSupplyModel } = await import("../src/model-supply.ts");
  for (const w of ["openai/gpt-5.5", "bedrock/anthropic.claude-sonnet-4-5-v1:0"]) {
    assert.equal(modelWordProblem(w), null, w);
    assert.ok(namedSupplyModel(w), `${w} is routed by name`);
  }
});
