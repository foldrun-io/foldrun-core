// trigger: websocket (FOL-686) — the flow fields, read and checked as the
// platform will open them.
//
//   node --test tests/socket-trigger.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { socketTriggerOf, socketTriggerProblems, SOCKET_TRIGGER_LIMITS } from "../src/socket-trigger.ts";
import { parseFlow } from "../src/store.ts";
import { lintFlow } from "../src/flow-lint.ts";
import { checkFiles, socketPriceWarnings } from "../src/deploy.ts";
import { scanFiles } from "../src/scan.ts";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";
import { platform } from "../src/platform.ts";

const flow = (front: string) => `---\n${front}\n---\n\n1. [[watcher]] — Read the message.\n`;

test("a websocket flow is read with its url, headers, query, protocols and send:", () => {
  const f = parseFlow("feed.md", flow([
    "trigger: websocket",
    "url: wss://stream.example.com/ws",
    "headers: {authorization: 'Bearer ${FEED_TOKEN}'}",
    "query: {channel: trades}",
    "protocols: [v1.feed, v0]",
    "send:",
    "  - {op: subscribe, args: [trades]}",
    "  - ping",
    "filter: {type: [trade]}",
  ].join("\n")));
  assert.deepEqual(f.frontProblems, []);
  assert.equal(f.trigger, "websocket");
  assert.deepEqual(f.socket, {
    protocol: "websocket",
    url: "wss://stream.example.com/ws",
    headers: { authorization: "Bearer ${FEED_TOKEN}" },
    query: { channel: "trades" },
    protocols: ["v1.feed", "v0"],
    send: ['{"op":"subscribe","args":["trades"]}', "ping"],
    secrets: ["FEED_TOKEN"],
  });
  // filter: means something here, so lint does not call it idle.
  assert.equal(lintFlow(f).some((w) => /filter: only applies/.test(w.message)), false);
});

test("protocol: sse reads an https event stream, with no protocols: or send:", () => {
  const f = parseFlow("feed.md", flow("trigger: websocket\nprotocol: sse\nurl: https://example.com/events\nheaders: {authorization: 'Bearer ${T}'}"));
  assert.deepEqual(f.frontProblems, []);
  assert.equal(f.socket?.protocol, "sse");
  assert.deepEqual(f.socket?.secrets, ["T"]);
  const bad = socketTriggerProblems({ trigger: "websocket", protocol: "sse", url: "wss://x.example/", protocols: ["a"], send: "hi" });
  assert.ok(bad.some((p) => /not an event-stream address/.test(p)), bad.join("\n"));
  assert.ok(bad.some((p) => /protocols: is a WebSocket's/.test(p)));
  assert.ok(bad.some((p) => /send: is written on an open WebSocket/.test(p)));
});

test("the checks refuse what the platform would refuse to open", () => {
  const p = (d: Record<string, unknown>) => socketTriggerProblems({ trigger: "websocket", ...d });
  assert.match(p({}).join(), /needs url:/);
  assert.match(p({ url: "https://x.example/" }).join(), /not a WebSocket address.*protocol: sse/);
  assert.match(p({ url: "ws://x.example/", headers: { a: "${K}" } }).join(), /K would go over plain ws:\/\//);
  assert.match(p({ url: "ws://x.example/", send: ["{\"token\":\"${K}\"}"] }).join(), /K would go over plain ws:\/\//);
  assert.match(p({ protocol: "sse", url: "http://x.example/", query: { k: "${K}" } }).join(), /K would go over plain http:\/\//);
  assert.match(p({ url: "wss://x.example/?k=${K}" }).join(), /never in url:/);
  assert.match(p({ url: "wss://u:pw@x.example/" }).join(), /user:password/);
  assert.match(p({ url: "wss://x.example/", protocols: ["bad name"] }).join(), /not a protocol name/);
  assert.match(p({ url: "wss://x.example/", protocol: "mqtt" }).join(), /websocket \(the default\) and sse/);
  assert.match(p({ url: "wss://x.example/", headers: "x" }).join(), /headers: is a map/);
  assert.match(p({ url: "wss://x.example/", send: Array.from({ length: SOCKET_TRIGGER_LIMITS.sendMessages + 1 }, () => "x") }).join(), /at most/);
  assert.match(p({ url: "wss://x.example/", send: "x".repeat(SOCKET_TRIGGER_LIMITS.sendBytes + 1) }).join(), /each at most/);
  // Plain ws:// with no secret is allowed, as the tool allows it.
  assert.deepEqual(p({ url: "ws://x.example/" }), []);
  // A socket field on another trigger is named, not ignored.
  assert.match(socketTriggerProblems({ trigger: "webhook", send: "x" }).join(), /only trigger: websocket reads it/);
  assert.equal(socketTriggerOf({ trigger: "webhook", url: "wss://x" }), null);
});

test("a problem is a flow error, so check and deploy refuse it", () => {
  const f = parseFlow("feed.md", flow("trigger: websocket\nurl: ws://x.example/\nheaders: {authorization: '${K}'}"));
  assert.equal(f.frontProblems.length, 1);
  assert.ok(lintFlow(f).some((w) => w.level === "error" && /plain ws:/.test(w.message)));
});

test("the schema knows every field, and the trigger is one of its values", () => {
  const front = { trigger: "websocket", url: "wss://x.example/", protocol: "sse", headers: {}, query: {}, protocols: [], send: [], filter: {} };
  const found = frontmatterProblems("flow", front, () => null).filter((f) => f.rule === "config/unknown-field" || f.rule === "config/invalid-value" || f.rule === "config/wrong-type");
  assert.deepEqual(found, []);
});

test("not priced on this platform: check and deploy say so, by rule id; priced or absent: nothing", () => {
  const files = [{ path: "flows/feed.md", content: flow("trigger: websocket\nurl: wss://x.example/") }, { path: "flows/other.md", content: flow("trigger: webhook") }];
  const rule = "config/socket-not-priced";
  assert.equal(scanFiles(files).some((f) => f.rule === rule), false);
  const found = scanFiles(files, { socketTriggerPriced: false }).filter((f) => f.rule === rule);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.file, "flows/feed.md");
  assert.match(found[0]!.message, /not for sale here/);
  assert.equal(checkFiles(files, { socketTriggerPriced: false }).filter((f) => f.rule === rule).length, 1);
  const was = platform.socketTriggerPriced;
  try {
    platform.socketTriggerPriced = () => false;
    assert.equal(socketPriceWarnings(files).length, 1);
    platform.socketTriggerPriced = () => true;
    assert.equal(socketPriceWarnings(files).length, 0);
    delete (platform as { socketTriggerPriced?: unknown }).socketTriggerPriced;
    assert.equal(socketPriceWarnings(files).length, 0);
  } finally {
    if (was) platform.socketTriggerPriced = was;
    else delete (platform as { socketTriggerPriced?: unknown }).socketTriggerPriced;
  }
});
