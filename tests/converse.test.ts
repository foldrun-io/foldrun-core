import test from "node:test";
import assert from "node:assert/strict";
import { ConverseStreamTranslator, EventStreamDecoder, converseEnded, converseEventOf, converseMaxTokens, converseUsage, crc32, fromConverseEvents, toConverse, CONVERSE_MAX_CACHE_POINTS } from "../src/converse.ts";
import { SUPPLY_PROVIDERS, SUPPLY_TITLES, providerOfModel, supplyProviderBlock } from "../src/model-supply.ts";

/** One AWS event-stream frame, as Bedrock sends it. */
function frame(headers: Record<string, string>, payload: object | string): Buffer {
  const hs: Buffer[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const name = Buffer.from(k);
    const val = Buffer.from(v);
    const h = Buffer.alloc(1 + name.length + 1 + 2 + val.length);
    let i = 0;
    h.writeUInt8(name.length, i++);
    name.copy(h, i);
    i += name.length;
    h.writeUInt8(7, i++);
    h.writeUInt16BE(val.length, i);
    i += 2;
    val.copy(h, i);
    hs.push(h);
  }
  const head = Buffer.concat(hs);
  const body = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
  const total = 12 + head.length + body.length + 4;
  const out = Buffer.alloc(total);
  out.writeUInt32BE(total, 0);
  out.writeUInt32BE(head.length, 4);
  out.writeUInt32BE(crc32(out.subarray(0, 8)), 8);
  head.copy(out, 12);
  body.copy(out, 12 + head.length);
  out.writeUInt32BE(crc32(out.subarray(0, total - 4)), total - 4);
  return out;
}
const ev = (type: string, payload: object) => frame({ ":event-type": type, ":content-type": "application/json", ":message-type": "event" }, payload);

test("crc32 is IEEE CRC-32", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
});

test("Bedrock is a supply provider reached only through foldrun's door", () => {
  const p = SUPPLY_PROVIDERS.bedrock;
  assert.equal(p.format, "converse");
  assert.equal(p.auth, "sigv4");
  assert.equal(p.host, "bedrock-runtime.us-east-2.amazonaws.com");
  assert.ok(SUPPLY_TITLES.bedrock);
  assert.deepEqual(providerOfModel("bedrock/us.amazon.ergo-1.0"), { provider: "bedrock", model: "us.amazon.ergo-1.0" });
  // Its own provider block is refused (no endpoint a step could call): the door only.
  assert.throws(() => supplyProviderBlock("bedrock", { default: "us.amazon.ergo-1.0" }), /no endpoint/);
  const door = supplyProviderBlock("bedrock", { default: "us.amazon.ergo-1.0" }, undefined, true);
  assert.equal(door.format, "anthropic");
  assert.deepEqual(door.models, { sonnet: "bedrock/us.amazon.ergo-1.0" });
});

test("toConverse: messages, tools, tool results, cache points, inference config", () => {
  const out = toConverse({
    model: "us.amazon.ergo-1.0",
    max_tokens: 1000,
    temperature: 0.2,
    stop_sequences: ["END"],
    system: [{ type: "text", text: "be brief", cache_control: { type: "ephemeral" } }],
    tools: [
      { name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } }, cache_control: { type: "ephemeral" } },
      { name: "Deferred", defer_loading: true, input_schema: { type: "object" } },
      { type: "web_search_20250305", name: "web_search" },
    ],
    tool_choice: { type: "auto" },
    messages: [
      { role: "user", content: "read a.txt" },
      { role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "s" }, { type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "Read", input: { path: "a.txt" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", cache_control: { type: "ephemeral" }, content: [{ type: "text", text: "hello" }] }, { type: "text", text: "and?", cache_control: { type: "ephemeral" } }] },
    ],
  });
  assert.equal(out.model, "us.amazon.ergo-1.0");
  assert.deepEqual(out.system, [{ text: "be brief" }, { cachePoint: { type: "default" } }]);
  assert.deepEqual(out.inferenceConfig, { maxTokens: 1000, temperature: 0.2, stopSequences: ["END"] });
  assert.equal(converseMaxTokens(out), 1000);
  const tc = out.toolConfig as { tools: unknown[]; toolChoice: unknown };
  assert.deepEqual(tc.tools, [{ toolSpec: { name: "Read", description: "read a file", inputSchema: { json: { type: "object", properties: { path: { type: "string" } } } } } }]);
  assert.deepEqual(tc.toolChoice, { auto: {} });
  const msgs = out.messages as { role: string; content: Record<string, unknown>[] }[];
  assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "user"]);
  assert.deepEqual(msgs[1].content, [{ text: "ok" }, { toolUse: { toolUseId: "t1", name: "Read", input: { path: "a.txt" } } }], "an earlier turn's thinking is not sent back");
  assert.deepEqual(msgs[2].content, [{ toolResult: { toolUseId: "t1", content: [{ text: "hello" }], status: "success" } }, { text: "and?" }, { cachePoint: { type: "default" } }]);
});

test("toConverse: model family governs explicit and automatic cache points", () => {
  const cache_control = { type: "ephemeral" };
  const text = { type: "text", text: "hi", cache_control };
  const result = { type: "tool_result", tool_use_id: "t", content: "ok" };
  const request = {
    system: [text],
    tools: [{ name: "Read", cache_control }],
    messages: [{ role: "user", content: [text, result] }],
    cache_control,
  };
  const point = { cachePoint: { type: "default" } };
  const outputText = { text: "hi" };
  const outputResult = { toolResult: { toolUseId: "t", content: [{ text: "ok" }], status: "success" } };
  for (const prefix of ["", "us.", "global."]) {
    for (const family of ["amazon.ergo-1.0", "moonshotai.kimi-k3", "other.model"]) {
      const model = prefix + family;
      const out = toConverse({ ...request, model });
      const textPoints = family === "moonshotai.kimi-k3" ? [] : [point];
      const otherPoints = family === "other.model" ? [point] : [];
      assert.deepEqual(out.system, [outputText, ...textPoints], model);
      const tools = (out.toolConfig as { tools: unknown[] }).tools;
      assert.deepEqual(tools, [{ toolSpec: { name: "Read", inputSchema: { json: { type: "object", properties: {} } } } }, ...otherPoints], model);
      assert.deepEqual(out.messages, [{ role: "user", content: [outputText, ...textPoints, outputResult, ...otherPoints] }], model);
    }
  }
});

test("toConverse: at most four cache points; tool_choice none offers no tools; turns of one role merge", () => {
  const marked = { type: "text", text: "x", cache_control: { type: "ephemeral" } };
  const out = toConverse({ model: "m", system: [marked, marked, marked], tools: [{ name: "A", input_schema: { type: "object" } }], tool_choice: { type: "none" }, messages: [{ role: "user", content: [marked, marked] }, { role: "user", content: "again" }] });
  const count = JSON.stringify(out).split("cachePoint").length - 1;
  assert.equal(count, CONVERSE_MAX_CACHE_POINTS);
  assert.equal(out.toolConfig, undefined);
  assert.equal((out.messages as unknown[]).length, 1);
});

test("toConverse: inline images and PDFs go as bytes; anything else is said in its place", () => {
  const out = toConverse({ model: "m", messages: [{ role: "user", content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    { type: "image", source: { type: "url", url: "https://x/y.png" } },
    { type: "document", title: "r.pdf", source: { type: "base64", media_type: "application/pdf", data: "BBBB" } },
  ] }] });
  const c = (out.messages as { content: Record<string, unknown>[] }[])[0].content;
  assert.deepEqual(c[0], { image: { format: "png", source: { bytes: "AAAA" } } });
  assert.deepEqual(c[1], { document: { format: "pdf", name: "r pdf", source: { bytes: "BBBB" } } });
  assert.match(String(c[2].text), /image was left out/);
});

test("EventStreamDecoder reads frames cut anywhere and refuses a bad checksum", () => {
  const bytes = Buffer.concat([ev("messageStart", { role: "assistant" }), ev("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "po" }, p: "abc" })]);
  const d = new EventStreamDecoder();
  const frames = [];
  for (let i = 0; i < bytes.length; i += 7) frames.push(...d.feed(bytes.subarray(i, i + 7)));
  assert.equal(frames.length, 2);
  assert.equal(d.pending, 0);
  assert.deepEqual(converseEventOf(frames[1]), { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "po" }, p: "abc" } });
  const bad = Buffer.from(ev("messageStart", { role: "assistant" }));
  bad[bad.length - 6] ^= 0xff;
  assert.throws(() => new EventStreamDecoder().feed(bad), /check/);
  const exc = converseEventOf(new EventStreamDecoder().feed(frame({ ":message-type": "exception", ":exception-type": "throttlingException", ":content-type": "application/json" }, { message: "Too many requests" }))[0]);
  assert.deepEqual(exc, { error: { type: "throttlingException", message: "Too many requests" } });
  assert.equal(converseEnded(exc!), true);
});

const REPLY = [
  { messageStart: { role: "assistant" } },
  { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "po" } } },
  { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ng" } } },
  { contentBlockStop: { contentBlockIndex: 0 } },
  { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: "tooluse_1", name: "Read" } } } },
  { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: "{\"path\":" } } } },
  { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: "\"a\"}" } } } },
  { contentBlockStop: { contentBlockIndex: 1 } },
  { messageStop: { stopReason: "tool_use" } },
  { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 1015, cacheReadInputTokens: 1000, cacheWriteInputTokens: 0 }, metrics: { latencyMs: 9 } } },
];

test("ConverseStreamTranslator: text and tool calls as Anthropic's stream, usage on message_delta", () => {
  const t = new ConverseStreamTranslator("us.amazon.ergo-1.0");
  const sse = REPLY.flatMap((e) => t.feed(e)).join("") + t.finishStream().join("");
  const events = sse.split("\n\n").filter(Boolean).map((b) => JSON.parse(b.split("\n")[1].slice(6)));
  assert.deepEqual(events.map((e) => e.type), ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  assert.equal(events[5].content_block.name, "Read");
  assert.equal(events[9].delta.stop_reason, "tool_use");
  assert.deepEqual(events[9].usage, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 });
  assert.equal(converseEnded(REPLY[9]), true);
  assert.equal(converseEnded(REPLY[8]), false, "messageStop is followed by its usage");
});

test("ConverseStreamTranslator: the provider's error is said as an error event, never a finished answer", () => {
  const t = new ConverseStreamTranslator("m");
  t.feed({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "x" } } });
  t.feed({ error: { type: "modelStreamErrorException", message: "boom" } });
  const tail = t.finishStream().join("");
  assert.match(tail, /event: error/);
  assert.doesNotMatch(tail, /message_stop/);
});

test("fromConverseEvents: a whole message; a reply cut before its usage is said cut", () => {
  const got = fromConverseEvents(REPLY, "m");
  assert.ok("message" in got);
  assert.deepEqual(got.message.content, [{ type: "text", text: "pong" }, { type: "tool_use", id: "tooluse_1", name: "Read", input: { path: "a" } }]);
  assert.equal(got.message.stop_reason, "tool_use");
  const cut = fromConverseEvents(REPLY.slice(0, 5), "m");
  assert.deepEqual(cut, { error: "the provider's reply broke off before it ended — retry", cut: true });
  assert.deepEqual(converseUsage({ inputTokens: 3, outputTokens: 4 }), { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 });
  assert.equal(converseUsage({}), null);
});

test("Codex round 1: cut and malformed replies are errors; tool history keeps its tools; a lone PDF gets a text; request-level caching; every stop sequence", () => {
  const t = new ConverseStreamTranslator("m");
  t.feed({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "half" } } });
  const tail = t.finishStream().join("");
  assert.match(tail, /broke off/);
  assert.doesNotMatch(tail, /message_stop/);
  const bad = new ConverseStreamTranslator("m");
  const said = [{ messageStop: { stopReason: "malformed_tool_use" } }, { metadata: { usage: { inputTokens: 1, outputTokens: 1 } } }].flatMap((e) => bad.feed(e)).join("");
  assert.match(said, /malformed/);
  assert.doesNotMatch(said, /message_stop/);
  assert.match(String((fromConverseEvents([{ messageStop: { stopReason: "malformed_model_output" } }, { metadata: { usage: {} } }], "m") as { error: string }).error), /malformed/);
  const hist = toConverse({ model: "m", tool_choice: { type: "none" }, tools: [{ name: "A", input_schema: { type: "object" } }], messages: [
    { role: "assistant", content: [{ type: "tool_use", id: "t", name: "A", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] },
  ] });
  assert.ok(hist.toolConfig, "Converse needs the tools declared beside their history");
  const pdf = toConverse({ model: "m", messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "QQ==" } }] }] });
  assert.ok((pdf.messages as { content: Record<string, unknown>[] }[])[0].content.some((b) => typeof b.text === "string"));
  const auto = toConverse({ model: "m", cache_control: { type: "ephemeral" }, messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual((auto.messages as { content: unknown[] }[])[0].content, [{ text: "hi" }, { cachePoint: { type: "default" } }]);
  const stops = toConverse({ model: "m", stop_sequences: ["a", "b", "c", "d", "e"], messages: [] });
  assert.deepEqual((stops.inferenceConfig as { stopSequences: string[] }).stopSequences, ["a", "b", "c", "d", "e"]);
});

test("Codex round 2: an unreadable event is an error, not skipped; a big frame in many chunks is read once whole", () => {
  const broken = frame({ ":event-type": "contentBlockDelta", ":message-type": "event" }, "{not json");
  assert.deepEqual(converseEventOf(new EventStreamDecoder().feed(broken)[0]), { error: { type: "streamError", message: "the provider sent a contentBlockDelta event that could not be read" } });
  const big = ev("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "x".repeat(200_000) } });
  const d = new EventStreamDecoder();
  let got = 0;
  for (let i = 0; i < big.length; i += 1000) got += d.feed(big.subarray(i, i + 1000)).length;
  assert.equal(got, 1);
  assert.equal(d.pending, 0);
});
