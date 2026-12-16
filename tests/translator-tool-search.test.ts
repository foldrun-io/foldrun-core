import assert from "node:assert/strict";
import { test } from "node:test";
import { toChatCompletions, toResponses } from "../src/translator.ts";
import { toConverse } from "../src/converse.ts";
import { shapeRequest, SUPPLY_PROVIDERS } from "../src/model-supply.ts";

const reference = (tool_name: string) => ({ type: "tool_reference", tool_name });
const change = (type: "tool_addition" | "tool_removal", name: string) => ({ type, tool: { type: "tool_reference", name } });
const result = (id: string, ...content: object[]) => ({ type: "tool_result", tool_use_id: id, content });
const search = (id: string) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "ToolSearch", input: { query: id } }] });
const schema = { type: "object", properties: { id: { type: "string" } } };
const request = {
  model: "example",
  tools: [
    { name: "Read" },
    { name: "a", defer_loading: true },
    { name: "ToolSearch", cache_control: { type: "ephemeral" } },
    { name: "unseen", defer_loading: true },
    { name: "b", defer_loading: true, description: "Lookup", input_schema: schema },
  ],
  messages: [
    search("first"),
    { role: "user", content: [result("first", { type: "text", text: "Found" }, reference("b"))] },
    search("second"),
    { role: "user", content: [result("second", reference("a"), reference("b"))] },
  ],
};
const expected = ["Read", "ToolSearch", "b", "a"];
const outputs = ["Found\nTool b is loaded.", "Tool a is loaded.\nTool b is loaded."];

test("Chat Completions appends loaded tools in first-reference order and renders search results as text", () => {
  const body = structuredClone(request);
  const out = toChatCompletions(body, { stream: true });
  assert.deepEqual((out.tools as { function: { name: string } }[]).map((t) => t.function.name), expected);
  assert.deepEqual((out.messages as { role: string; content: string }[]).filter((m) => m.role === "tool").map((m) => m.content), outputs);
  assert.deepEqual(body, request);
});

test("Responses sends the loaded functions once and preserves surrounding result text", () => {
  const body = structuredClone(request);
  const out = toResponses(body, { stream: true });
  assert.deepEqual((out.tools as { name: string }[]).map((t) => t.name), expected);
  assert.deepEqual((out.input as { type: string; output: string }[]).filter((m) => m.type === "function_call_output").map((m) => m.output), outputs);
  assert.deepEqual(body, request);
});

test("Converse keeps the tools cache point before the loaded definitions", () => {
  const body = structuredClone(request);
  const out = toConverse(body);
  const { tools } = out.toolConfig as { tools: { toolSpec?: { name: string }; cachePoint?: object }[] };
  assert.deepEqual(tools.map((t) => t.toolSpec?.name ?? t.cachePoint), ["Read", "ToolSearch", { type: "default" }, "b", "a"]);
  const messages = out.messages as { content: { toolResult?: { content: { text: string }[] } }[] }[];
  assert.deepEqual(messages.flatMap((m) => m.content.flatMap((b) => b.toolResult ? [b.toolResult.content.map((c) => c.text).join("\n")] : [])), outputs);
  assert.deepEqual(body, request);
});

test("Messages-compatible providers resolve references once, while Anthropic retains the native request", () => {
  for (const provider of Object.values(SUPPLY_PROVIDERS).filter((p) => p.send?.dropDeferredTools)) {
    const body = structuredClone(request);
    assert.equal(shapeRequest(provider, body), true, provider.name);
    assert.deepEqual(body.tools, [request.tools[0], request.tools[2], { name: "b", description: "Lookup", input_schema: schema }, { name: "a" }]);
    assert.deepEqual(body.messages[1].content, [result("first", { type: "text", text: "Found" }, { type: "text", text: "Tool b is loaded." })]);
    assert.equal(JSON.stringify(body).includes("tool_reference"), false);
    assert.equal(shapeRequest(provider, body), false, "idempotent");
  }
  const native = structuredClone(request);
  assert.equal(shapeRequest(SUPPLY_PROVIDERS.anthropic, native), false);
  assert.deepEqual(native, request);
});

test("a late MCP tool is offered on translated routes and its announcement survives as text", () => {
  const name = "mcp__crm__lookup";
  const announcement = { ...change("tool_addition", name), cache_control: { type: "ephemeral" } };
  const body = {
    model: "example",
    tools: [{ name: "Read" }, { name, defer_loading: true, input_schema: schema }],
    messages: [
      { role: "user", content: "Find the customer" },
      { role: "system", content: [announcement] },
    ],
  };
  const text = `Tool ${name} is loaded.`;
  const chat = toChatCompletions(body, { stream: true });
  const responses = toResponses(body, { stream: true });
  const converse = toConverse(body);
  assert.deepEqual((chat.tools as { function: { name: string } }[]).map((t) => t.function.name), ["Read", name]);
  assert.deepEqual((responses.tools as { name: string }[]).map((t) => t.name), ["Read", name]);
  assert.deepEqual((converse.toolConfig as { tools: { toolSpec: { name: string } }[] }).tools.map((t) => t.toolSpec.name), ["Read", name]);
  assert.deepEqual(converse.messages, [{ role: "user", content: [{ text: "Find the customer" }, { text }, { cachePoint: { type: "default" } }] }]);
  for (const translated of [chat.messages, responses.input]) assert.ok(JSON.stringify(translated).includes(text));
  for (const provider of Object.values(SUPPLY_PROVIDERS).filter((p) => p.send?.dropDeferredTools)) {
    const copy = structuredClone(body);
    assert.equal(shapeRequest(provider, copy), true);
    assert.deepEqual(copy.tools, [{ name: "Read" }, { name, input_schema: schema }]);
    assert.deepEqual(copy.messages.at(-1)?.content.at(-1), {
      type: "text", text, ...(provider.send?.mergeSystemMessages ? {} : { cache_control: announcement.cache_control }),
    });
    assert.equal(shapeRequest(provider, copy), false);
  }
  assert.deepEqual(body.messages[1].content, [{ ...change("tool_addition", name), cache_control: { type: "ephemeral" } }]);
  assert.equal(shapeRequest(SUPPLY_PROVIDERS.anthropic, body), false);
});

test("system additions can supply a definition without a catalog and interleave with references and removals", () => {
  const name = "mcp__crm__lookup";
  const definition = { name, description: "Lookup", input_schema: schema };
  const addition = { type: "tool_addition", tool: { type: "tool_definition", definition } };
  const message = { role: "system", content: [addition] };
  const chat = toChatCompletions({ messages: [message] }, { stream: true });
  assert.deepEqual(chat.tools, [{ type: "function", function: { name, description: "Lookup", parameters: schema } }]);
  assert.ok(JSON.stringify(chat.messages).includes(`Tool ${name} is loaded.`));

  const body = {
    tools: request.tools,
    messages: [
      ...request.messages.slice(0, 2), message, ...request.messages.slice(2),
      { role: "system", content: [change("tool_addition", name)] },
    ],
  };
  const copy = structuredClone(body);
  shapeRequest(SUPPLY_PROVIDERS.deepseek, copy);
  assert.deepEqual(copy.tools, [request.tools[0], request.tools[2], { name: "b", description: "Lookup", input_schema: schema }, definition, { name: "a" }]);
  assert.doesNotMatch(JSON.stringify(copy.messages), /tool_(addition|definition|reference)/);
  body.messages.push({ role: "system", content: [change("tool_removal", name)] });
  const responses = toResponses(body, { stream: true });
  assert.deepEqual((responses.tools as { name: string }[]).map((t) => t.name), expected);
  assert.ok(JSON.stringify(responses.input).includes(`Tool ${name} is removed.`));
});

test("system changes and search results take effect in order, including removal of the last loaded tool", () => {
  const body = {
    tools: request.tools,
    messages: [
      ...request.messages,
      { role: "system", content: [change("tool_removal", "b"), change("tool_addition", "b"), change("tool_removal", "Read")] },
    ],
  };
  const chat = toChatCompletions(body, { stream: true });
  assert.deepEqual((chat.tools as { function: { name: string } }[]).map((t) => t.function.name), ["ToolSearch", "a", "b"]);
  body.messages.push({ role: "system", content: [change("tool_removal", "a"), change("tool_removal", "b")] });
  shapeRequest(SUPPLY_PROVIDERS.deepseek, body);
  assert.deepEqual(body.tools, [request.tools[2]]);
  assert.deepEqual(body.messages.at(-1)?.content.slice(-2), [
    { type: "text", text: "Tool a is removed." }, { type: "text", text: "Tool b is removed." },
  ]);
  assert.doesNotMatch(JSON.stringify(body), /tool_(addition|removal|reference)/);
});

test("only user tool results and system changes load definitions, and absent names cannot create tools", () => {
  const body = {
    tools: request.tools,
    messages: [
      { role: "assistant", content: [result("x", reference("a"))] },
      { role: "user", content: [reference("b"), result("y", reference("missing")), change("tool_addition", "a")] },
      { role: "system", content: [change("tool_addition", "missing")] },
    ],
  };
  shapeRequest(SUPPLY_PROVIDERS.deepseek, body);
  assert.deepEqual(body.tools, [request.tools[0], request.tools[2]]);
  const historyOnly = { messages: [request.messages[1]] };
  assert.equal(shapeRequest(SUPPLY_PROVIDERS.deepseek, historyOnly), true);
  assert.deepEqual(historyOnly.messages[0].content, [result("first", { type: "text", text: "Found" }, { type: "text", text: "Tool b is loaded." })]);
});
