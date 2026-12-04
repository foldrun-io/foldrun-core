import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRequest } from "../src/engine-loop.ts";

test("systemTail goes after the system prompt's cache point, so a per-session line never costs the shared prefix (4 Dec 2026)", () => {
  const o = { model: "m", systemPrompt: "shared", systemTail: "This session's own id is code-1", tools: [], env: {} } as any;
  const r = buildRequest(o, [{ role: "user", content: [{ type: "text", text: "hi" }] }]) as any;
  assert.deepEqual(r.system, [{ type: "text", text: "shared", cache_control: { type: "ephemeral" } }, { type: "text", text: "This session's own id is code-1" }]);
  const r2 = buildRequest({ ...o, systemTail: "This session's own id is code-2" }, [{ role: "user", content: [{ type: "text", text: "hi" }] }]) as any;
  assert.deepEqual(r2.system[0], r.system[0], "the cached block is the same bytes in both sessions");
  assert.deepEqual((buildRequest({ ...o, systemTail: undefined }, []) as any).system, [{ type: "text", text: "shared", cache_control: { type: "ephemeral" } }], "no tail: as before");
  assert.deepEqual((buildRequest({ ...o, systemPrompt: "" }, []) as any).system, [{ type: "text", text: "This session's own id is code-1", cache_control: { type: "ephemeral" } }]);
});
