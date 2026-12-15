import { test } from "node:test";
import assert from "node:assert/strict";
import { cheapestModel } from "../src/provider-health.ts";
import { TIER_DEFAULTS } from "../src/engine-common.ts";

test("a provider block that remaps nothing is checked on the latest Haiku, not a retired dated id", () => {
  assert.equal(cheapestModel({ models: {} }), TIER_DEFAULTS.haiku);
  assert.equal(cheapestModel({ models: {} }), "claude-haiku-5-5");
});

test("a provider block's own cheapest model wins, smallest family first", () => {
  assert.equal(cheapestModel({ models: { haiku: "my-small", sonnet: "my-mid" } }), "my-small");
  assert.equal(cheapestModel({ models: { opus: "my-big", sonnet: "my-mid" } }), "my-mid");
});
