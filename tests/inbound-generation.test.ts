import assert from "node:assert/strict";
import test from "node:test";
import { inboundId, openInboundId, setInboundGeneration } from "../src/inbound.ts";
import { eventToken, webhookToken } from "../src/webhook.ts";

test("a reused project name issues new cards and callback credentials", (t) => {
  const previous = process.env.FOLDRUN_SECRET_KEY;
  process.env.FOLDRUN_SECRET_KEY = "inbound-generation-test";
  t.after(() => {
    setInboundGeneration(() => "");
    if (previous === undefined) delete process.env.FOLDRUN_SECRET_KEY;
    else process.env.FOLDRUN_SECRET_KEY = previous;
  });
  const card = inboundId("a2a", "source", "desk", "leads");
  const webhook = webhookToken("source", "desk", "leads", 0);
  const event = eventToken("source", "desk", "run");
  const other = inboundId("a2a", "unrelated", "desk", "leads");
  setInboundGeneration((tenant) => tenant === "source" ? "moved-incarnation" : "");
  const current = inboundId("a2a", "source", "desk", "leads");
  assert.equal(openInboundId(card)?.generation, undefined);
  assert.equal(openInboundId(current)?.generation, "moved-incarnation");
  assert.notEqual(current, card);
  assert.notEqual(webhookToken("source", "desk", "leads", 0), webhook);
  assert.notEqual(eventToken("source", "desk", "run"), event);
  assert.equal(inboundId("a2a", "unrelated", "desk", "leads"), other);
});
