// A step on the operator's credential at foldrun's door runs the Claude SDK
// binary, which resolves a bare family (`sonnet`) to its own newest model
// unless ANTHROPIC_DEFAULT_<FAMILY>_MODEL names one. On 22 Dec 2026 dev had
// none set and `sonnet` became claude-sonnet-5-6, which foldrun does not
// price: the gateway refused the step (402). Every family is pinned now.
//
//   node --test tests/operator-family-pins.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { operatorDoorEnv } from "../src/model-supply.ts";
import { LATEST_FAMILY_MODELS } from "../src/model-names.ts";
import { TIER_DEFAULTS } from "../src/engine-common.ts";

const pins = (env: Record<string, string | undefined>) => ({
  haiku: env.ANTHROPIC_DEFAULT_HAIKU_MODEL, sonnet: env.ANTHROPIC_DEFAULT_SONNET_MODEL,
  opus: env.ANTHROPIC_DEFAULT_OPUS_MODEL, fable: env.ANTHROPIC_DEFAULT_FABLE_MODEL,
});

test("with nothing set, every family is pinned to foldrun's priced latest", () => {
  assert.deepEqual(pins(operatorDoorEnv({})), { ...LATEST_FAMILY_MODELS });
});

test("the console's family map pins what the platform env leaves unset", () => {
  const env = operatorDoorEnv({}, { sonnet: "claude-sonnet-5", haiku: " claude-haiku-4-5 " });
  assert.deepEqual(pins(env), { ...LATEST_FAMILY_MODELS, sonnet: "claude-sonnet-5", haiku: "claude-haiku-4-5" });
});

test("the platform's own variable wins over the console map; a blank one does not count", () => {
  const env = operatorDoorEnv({ ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-8", ANTHROPIC_DEFAULT_SONNET_MODEL: "  " }, { opus: "claude-opus-5", sonnet: "claude-sonnet-5" });
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-4-8");
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5");
});

test("the engine's own defaults are the same table", () => {
  assert.deepEqual(TIER_DEFAULTS, { ...LATEST_FAMILY_MODELS });
});
