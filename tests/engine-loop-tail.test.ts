import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRequest } from "../src/engine-loop.ts";

test("systemTail goes after the system prompt's cache point, so a per-session line never costs the shared prefix (4 Dec 2026)", () => {
  const o = { model: "m", systemPrompt: "shared", tools: [], env: {} };
  const tail = "This session's own id is code-1";
  const r = buildRequest(o, [{ role: "user", content: [{ type: "text", text: "hi" }] }], true, undefined, tail) as any;
  assert.deepEqual(r.system, [{ type: "text", text: "shared", cache_control: { type: "ephemeral" } }, { type: "text", text: "This session's own id is code-1" }]);
  const r2 = buildRequest(o, [{ role: "user", content: [{ type: "text", text: "hi" }] }], true, undefined, "This session's own id is code-2") as any;
  assert.deepEqual(r2.system[0], r.system[0], "the cached block is the same bytes in both sessions");
  assert.deepEqual((buildRequest(o, []) as any).system, [{ type: "text", text: "shared", cache_control: { type: "ephemeral" } }], "no tail: as before");
  assert.deepEqual((buildRequest({ ...o, systemPrompt: "" }, [], true, undefined, tail) as any).system, [{ type: "text", text: "This session's own id is code-1", cache_control: { type: "ephemeral" } }]);
});
