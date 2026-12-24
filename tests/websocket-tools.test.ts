// WebSocket as a tool (`transport: websocket`, FOL-681).
//
// The tool file read (address as written, protocols, problems), the check
// rule, the match and path readers, the proxy choice, the client against a
// real WebSocket server (ws) and against a hand-rolled one that breaks the
// protocol on purpose, the built send/read tools end to end (the secret in
// the opening request, masked when the server says it back, the caps), and
// the Test button's answer.
//
//   node --test tests/websocket-tools.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";

import { isWebsocketTool, websocketFromTool, websocketToolProblems, hasWebsocketTool, shownAddress } from "../src/websocket-spec.ts";
import { matches, matchProblem, parsePath, proxyFor, MAX_OPENS } from "../src/websocket-tools.ts";
import { openWebSocket, WebSocketError, type CloseInfo, proxiedSocket } from "../src/websocket-client.ts";
import { parseToolDef, workspaceTools, type ApiSpec } from "../src/store.ts";
import { buildApiTools } from "../src/api-tools.ts";
import { scanFiles } from "../src/scan.ts";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";
import { testTool } from "../src/tool-test.ts";
import { platform } from "../src/platform.ts";
import { websocketToolStarter } from "../src/kinds.ts";

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A fake token, joined at run time so the repo's secret scan does not take it for one. */
const TOKEN = ["ws", "test", "value", "0123456789"].join("-");

// ---- the tool file --------------------------------------------------------

test("parseToolDef: transport websocket is an http tool with a websocket half, its address kept as written", () => {
  const def = parseToolDef(
    { transport: "websocket", name: "feed-x", description: "Prices.", url: "wss://stream.example.com/v1/?pair=btc", headers: { Authorization: "Bearer ${FEED_TOKEN}" }, protocols: ["v1.json", "bad token"], rate: "5/s", timeout: 12 },
    "feed-x",
    "Read the tape.",
  );
  assert.equal(def?.kind, "http");
  const spec = (def as { spec: ApiSpec }).spec;
  assert.equal(spec.name, "feed_x");
  assert.equal(spec.base, "wss://stream.example.com/v1/?pair=btc", "nothing trimmed: a server may route on the slash");
  assert.deepEqual(spec.websocket, { protocols: ["v1.json"], secrets: ["FEED_TOKEN"], headers: { Authorization: "Bearer ${FEED_TOKEN}" } }, "only protocol names that are tokens; the secrets it names; the headers as written");
  assert.deepEqual(spec.methods, ["GET"]);
  assert.equal(spec.timeout, 12);
  assert.deepEqual(spec.rate, { count: 5, perSec: 5 });
  assert.match(spec.guide ?? "", /Read the tape/);
  // A bad url builds a refused tool, never nothing (r10): its name stays the workspace's.
  for (const [data, why] of [[{ url: "https://x.test" }, /not a ws:\/\/ or wss:\/\/ address/], [{}, /url: is missing/]] as const) {
    const bad = parseToolDef({ transport: "websocket", name: "x", description: "t", headers: { A: "${SOME_KEY}" }, ...data }, "x");
    assert.ok(bad && bad.kind === "http");
    const b = bad.spec as ApiSpec;
    assert.match(b.websocket!.refused ?? "", why);
    assert.deepEqual([b.base, b.headers, b.query, b.websocket!.secrets], ["", {}, {}, []], "and grants nothing: no host, no secret");
  }
  assert.equal(isWebsocketTool({ transport: " WebSocket " }), true);
  assert.deepEqual(websocketFromTool({ protocols: "a, b", query: { k: "${Q_KEY}" } }), { protocols: ["a", "b"], secrets: ["Q_KEY"], headers: {} });
});

test("websocketToolProblems: what will not open, or would send a secret in clear", () => {
  assert.match(websocketToolProblems({ transport: "websocket" }).join("\n"), /needs url:/);
  assert.match(websocketToolProblems({ url: "https://x.test" }).join("\n"), /not a WebSocket address/);
  assert.match(websocketToolProblems({ url: "ws://x.test", headers: { A: "${K}" } }).join("\n"), /K would go over plain ws:\/\//);
  assert.match(websocketToolProblems({ url: "ws://x.test", query: { t: "${K}" } }).join("\n"), /K would go over plain ws:\/\//);
  assert.match(websocketToolProblems({ url: "wss://x.test/${K}" }).join("\n"), /url: names K — a secret is filled in query: or headers:/);
  assert.match(websocketToolProblems({ url: "wss://x.test", protocols: ["a b"] }).join("\n"), /"a b" is not a protocol name/);
  assert.match(websocketToolProblems({ url: "wss://x.test", base: "https://y" }).join("\n"), /no base:, methods:, openapi: or operations:/);
  assert.deepEqual(websocketToolProblems({ url: "wss://x.test", headers: { A: "${K}" }, protocols: ["v1"] }), []);
  assert.deepEqual(websocketToolProblems({ url: "ws://x.test" }), [], "plain ws:// with no secret is allowed");
});

test("check: config/websocket names the line; the schema takes the transport and protocols", () => {
  const file = "---\ntransport: websocket\nname: feed\nurl: ws://stream.example.com\nheaders:\n  Authorization: Bearer ${FEED_TOKEN}\nprotocols: [v1]\n---\n";
  const findings = scanFiles([{ path: "tools/feed.md", content: file }]);
  const ws = findings.filter((f) => f.rule === "config/websocket");
  assert.equal(ws.length, 1, JSON.stringify(findings, null, 1));
  assert.equal(ws[0]!.level, "warn");
  assert.match(ws[0]!.message, /FEED_TOKEN would go over plain ws:\/\//);
  assert.equal(ws[0]!.line, 5, "the headers: line");
  const clean = scanFiles([{ path: "tools/feed.md", content: file.replace("ws://", "wss://") }]);
  assert.equal(clean.filter((f) => f.rule === "config/websocket").length, 0);
  assert.deepEqual(frontmatterProblems("tool", { description: "Look up a record", transport: "websocket", name: "f", url: "wss://x", protocols: ["v1"], timeout: 20 }), []);
  assert.match(JSON.stringify(frontmatterProblems("tool", { description: "Look up a record", transport: "websockets" })), /not a transport — http, script, mcp, graphql, websocket or grpc/);
});

test("the starter is a tool file that parses, with no problem the check would raise", () => {
  const [f] = websocketToolStarter("price-feed");
  assert.equal(f!.file, "tools/price-feed/tool.md");
  assert.match(f!.content, /price_feed_send/);
  const findings = scanFiles([{ path: f!.file, content: f!.content }]);
  assert.deepEqual(findings.filter((x) => x.level !== "info").map((x) => x.rule), []);
});

test("hasWebsocketTool, shownAddress: the CA for any WebSocket step; never a password or a query shown", () => {
  assert.equal(hasWebsocketTool([{ headers: {} }]), false, "an http tool is not one");
  assert.equal(hasWebsocketTool([{}, { websocket: { protocols: [], secrets: [] } }]), true);
  assert.equal(shownAddress("wss://u:pw@x.test:8443/a/b?key=1"), "wss://x.test:8443/a/b?…");
  assert.equal(shownAddress("nope"), "(not a URL)");
});

// ---- matching, paths, the proxy -------------------------------------------

test("parsePath and matches: one field, read in one pass; contains on the text", () => {
  assert.deepEqual(parsePath("$.a.b[0]['c d'][\"e\"]"), ["a", "b", 0, "c d", "e"]);
  assert.deepEqual(parsePath("$"), []);
  for (const bad of ["a.b", "$..a", "$.a[*]", "$.a[?(@.x)]", "$[-1]", "$.a b"]) assert.equal(parsePath(bad), null, bad);
  const msg = JSON.stringify({ type: "ack", id: 7, data: { list: [{ ok: true }] }, nil: null });
  assert.equal(matches({ path: "$.type", equals: "ack" }, msg, false), true);
  assert.equal(matches({ path: "$.id", equals: 7 }, msg, false), true);
  assert.equal(matches({ path: "$.id", equals: "7" }, msg, false), false, "a number is not its string");
  assert.equal(matches({ path: "$.data.list[0].ok", equals: true }, msg, false), true);
  assert.equal(matches({ path: "$.nil", equals: null }, msg, false), true);
  assert.equal(matches({ path: "$.missing" }, msg, false), false);
  assert.equal(matches({ path: "$.data" }, msg, false), true, "without equals: the field is there");
  assert.equal(matches({ path: "$.toString" }, msg, false), false, "never a prototype's");
  assert.equal(matches({ contains: "ack" }, msg, false), true);
  assert.equal(matches({ contains: "ack", path: "$.type", equals: "nack" }, msg, false), false, "both must hold");
  assert.equal(matches({ contains: "ack" }, msg, true), false, "a binary message never matches");
  assert.equal(matches({ path: "$.type" }, "not json", false), false);
  assert.equal(matchProblem({}), "give contains or path");
  assert.equal(matchProblem({ contains: "x", equals: 1 }), "equals needs path");
  assert.match(matchProblem({ path: "$..x" }) ?? "", /not a path this tool reads/);
  assert.equal(matchProblem(undefined), null);
});

test("proxyFor: HTTPS_PROXY for wss://, HTTP_PROXY for ws://, NO_PROXY honoured", () => {
  const env = { HTTPS_PROXY: "http://foldrun:tok@egress:8090", HTTP_PROXY: "http://foldrun:tok@egress:8091", NO_PROXY: "localhost,127.0.0.1,.svc,*.internal.example" };
  assert.equal(proxyFor(new URL("wss://api.example.com/s"), env)?.port, "8090");
  assert.equal(proxyFor(new URL("ws://api.example.com/s"), env)?.port, "8091");
  assert.equal(proxyFor(new URL("wss://localhost:9/s"), env), null);
  assert.equal(proxyFor(new URL("wss://x.ns.svc/s"), env), null);
  assert.equal(proxyFor(new URL("wss://a.internal.example/s"), env), null);
  assert.equal(proxyFor(new URL("wss://api.example.com/s"), { ...env, NO_PROXY: "*" }), null);
  assert.equal(proxyFor(new URL("wss://api.example.com/s"), {}), null);
});

// ---- the client, against a real server ------------------------------------

/** A ws server on loopback; `on` decides what each connection does. */
async function wsServer(on: (ws: WsSocket, req: http.IncomingMessage) => void, opts: { handleProtocols?: (p: Set<string>) => string | false } = {}) {
  const seen: http.IncomingMessage[] = [];
  const closes: number[] = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", ...(opts.handleProtocols ? { handleProtocols: opts.handleProtocols } : {}) });
  wss.on("connection", (ws, req) => {
    seen.push(req);
    ws.on("close", (code) => closes.push(code));
    on(ws, req);
    req.socket.uncork();
  });
  // A greeting goes out in one write with the 101: on a busy machine it could
  // come after the client's first message and pass for the answer to it.
  wss.on("headers", (_headers, req) => req.socket.cork());
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const port = (wss.address() as net.AddressInfo).port;
  return { url: `ws://127.0.0.1:${port}`, port, seen, closes, close: () => new Promise<void>((r) => wss.close(() => r())) };
}

const open = (url: string, extra: Partial<Parameters<typeof openWebSocket>[0]> = {}) =>
  openWebSocket({ url, headers: {}, timeoutMs: 5000, maxMessageBytes: 1024 * 1024, ...extra });

function nextMessage(conn: Awaited<ReturnType<typeof open>>): Promise<{ data: Buffer; binary: boolean }> {
  return new Promise((resolve) => conn.once("message", (data: Buffer, binary: boolean) => resolve({ data, binary })));
}
function closed(conn: Awaited<ReturnType<typeof open>>): Promise<CloseInfo> {
  return new Promise((resolve) => (conn.closed ? resolve(conn.closed) : conn.once("close", resolve)));
}

test("client: text and binary both ways, a fragmented message whole, pings answered, a clean close", async () => {
  let pong = false;
  const srv = await wsServer((ws) => {
    ws.on("pong", () => (pong = true));
    ws.on("message", (data, isBinary) => {
      const s = data.toString();
      if (s === "frag") {
        ws.send("one-", { fin: false });
        ws.send("two-", { fin: false });
        ws.send("three", { fin: true });
      } else if (s === "ping") ws.ping("p");
      else ws.send(isBinary ? data : `echo:${s}`, { binary: isBinary });
    });
  });
  try {
    const conn = await open(`${srv.url}/path?q=1`, { headers: { "X-Who": "tester" } });
    assert.equal(srv.seen[0]!.url, "/path?q=1");
    assert.equal(srv.seen[0]!.headers["x-who"], "tester");
    let m = nextMessage(conn);
    conn.send("héllo");
    assert.equal((await m).data.toString(), "echo:héllo");
    m = nextMessage(conn);
    conn.send(Buffer.from([0, 1, 2, 255]), true);
    const bin = await m;
    assert.equal(bin.binary, true);
    assert.deepEqual([...bin.data], [0, 1, 2, 255]);
    m = nextMessage(conn);
    conn.send("frag");
    assert.equal((await m).data.toString(), "one-two-three");
    conn.send("ping");
    for (let i = 0; i < 50 && !pong; i++) await sleep(10);
    assert.equal(pong, true, "the server's ping was answered");
    // 70 KiB: a 64-bit length on the way out, which a server must read whole.
    m = nextMessage(conn);
    const big = "x".repeat(70 * 1024);
    conn.send(big);
    assert.equal((await m).data.toString().length, big.length + 5);
    const done = closed(conn);
    conn.close(1000, "bye");
    const info = await done;
    assert.equal(info.code, 1000);
    for (let i = 0; i < 50 && !srv.closes.length; i++) await sleep(10);
    assert.deepEqual(srv.closes, [1000]);
  } finally {
    await srv.close();
  }
});

test("client: a message past the cap closes 1009 before it is kept; nothing is emitted", async () => {
  const srv = await wsServer((ws) => ws.on("message", () => ws.send("y".repeat(5000))));
  try {
    const conn = await open(srv.url, { maxMessageBytes: 1000 });
    let got = false;
    conn.on("message", () => (got = true));
    const done = closed(conn);
    conn.send("go");
    const info = await done;
    assert.equal(info.code, 1009);
    assert.equal(got, false);
    for (let i = 0; i < 50 && !srv.closes.length; i++) await sleep(10);
    assert.equal(srv.closes[0], 1009, "the server is told why");
  } finally {
    await srv.close();
  }
});

test("client: a message assembled from fragments counts every fragment against the cap", async () => {
  const srv = await wsServer((ws) =>
    ws.on("message", () => {
      for (let i = 0; i < 5; i++) ws.send("z".repeat(400), { fin: i === 4 });
    }),
  );
  try {
    const conn = await open(srv.url, { maxMessageBytes: 1000 });
    const done = closed(conn);
    conn.send("go");
    assert.equal((await done).code, 1009);
  } finally {
    await srv.close();
  }
});

test("client: the handshake is checked — a refusal, a wrong accept, an extension or a protocol not offered", async () => {
  const srv = await wsServer(() => {}, { handleProtocols: (p) => (p.has("v2") ? "v2" : false) });
  try {
    const ok = await open(srv.url, { protocols: ["v1", "v2"] });
    assert.equal(ok.protocol, "v2");
    assert.equal(srv.seen[0]!.headers["sec-websocket-protocol"], "v1, v2");
    assert.equal(srv.seen[0]!.headers["sec-websocket-extensions"], undefined, "no compression is offered");
    ok.close();
  } finally {
    await srv.close();
  }
  // A hand-rolled server for the answers ws would never give.
  const answers: Record<string, (key: string) => string> = {
    refuse: () => "HTTP/1.1 401 Unauthorized\r\ncontent-type: text/plain\r\ncontent-length: 9\r\n\r\nbad token",
    accept: () => "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: AAAA\r\n\r\n",
    ext: (k) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptOf(k)}\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n`,
    proto: (k) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptOf(k)}\r\nSec-WebSocket-Protocol: evil\r\n\r\n`,
  };
  for (const [name, answer] of Object.entries(answers)) {
    const raw = await rawServer((socket, key) => socket.end(answer(key)));
    try {
      await assert.rejects(open(raw.url, { protocols: ["v1"] }), (err: unknown) => {
        assert.ok(err instanceof WebSocketError, name);
        if (name === "refuse") {
          assert.equal(err.status, 401);
          assert.match(err.message, /answered 401 Unauthorized — bad token/);
        }
        if (name === "accept") assert.match(err.message, /wrong Sec-WebSocket-Accept/);
        if (name === "ext") assert.match(err.message, /extension the client did not offer/);
        if (name === "proto") assert.match(err.message, /chose the protocol evil, which the client did not offer/);
        return true;
      });
    } finally {
      raw.close();
    }
  }
});

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const acceptOf = (key: string) => crypto.createHash("sha1").update(key + GUID).digest("base64");

/** A TCP server that reads one handshake and hands the socket and its key over. */
async function rawServer(on: (socket: net.Socket, key: string) => void) {
  const server = net.createServer((socket) => {
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      const key = /sec-websocket-key:\s*(\S+)/i.exec(buf)?.[1] ?? "";
      on(socket, key);
    };
    socket.on("data", onData);
    socket.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return { url: `ws://127.0.0.1:${port}`, close: () => server.close() };
}

const welcome = (key: string) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptOf(key)}\r\n\r\n`;

test("client: protocol faults close the socket with the right code — masked, not UTF-8, reserved bits, oversized length, stray continuation", async () => {
  const cases: [string, Buffer, number][] = [
    ["a masked server frame", Buffer.from([0x81, 0x82, 1, 2, 3, 4, 0x60, 0x60]), 1002],
    ["text that is not UTF-8", Buffer.from([0x81, 0x02, 0xc3, 0x28]), 1007],
    ["a reserved bit", Buffer.from([0xc1, 0x01, 0x41]), 1002],
    ["a continuation with nothing to continue", Buffer.from([0x80, 0x01, 0x41]), 1002],
    ["a ping over 125 bytes", Buffer.concat([Buffer.from([0x89, 126, 0, 200]), Buffer.alloc(200)]), 1002],
    ["a 10 GB frame, refused at its header", Buffer.from([0x82, 127, 0, 0, 0, 2, 0x54, 0x0b, 0xe4, 0x00]), 1009],
    ["an unknown opcode", Buffer.from([0x83, 0x00]), 1002],
  ];
  for (const [name, bytes, code] of cases) {
    let sawClose: Buffer | null = null;
    const raw = await rawServer((socket, key) => {
      socket.write(welcome(key));
      socket.on("data", (d: Buffer) => (sawClose ??= d));
      setTimeout(() => socket.write(bytes), 20);
    });
    try {
      const conn = await open(raw.url);
      let got = false;
      conn.on("message", () => (got = true));
      const info = await closed(conn);
      assert.equal(info.code, code, name);
      assert.equal(got, false, name);
      for (let i = 0; i < 50 && !sawClose; i++) await sleep(10);
      // The server was sent a close frame (opcode 8, masked) naming the code.
      assert.equal(sawClose![0]! & 0x0f, 0x8, name);
    } finally {
      raw.close();
    }
  }
});

test("client: a server's close is echoed and said; bytes right after the 101 are frames", async () => {
  const raw = await rawServer((socket, key) => {
    // The 101 and a first message in one write.
    socket.write(Buffer.concat([Buffer.from(welcome(key)), Buffer.from([0x81, 0x02, 0x68, 0x69])]));
    setTimeout(() => socket.write(Buffer.from([0x88, 0x06, 0x0f, 0xa0, 0x62, 0x79, 0x65, 0x21])), 30);
  });
  try {
    const conn = await open(raw.url);
    const first = nextMessage(conn);
    assert.equal((await first).data.toString(), "hi");
    const info = await closed(conn);
    assert.deepEqual(info, { code: 4000, reason: "bye!", by: "server" });
  } finally {
    raw.close();
  }
});

// ---- the tools, end to end ------------------------------------------------

async function connect(instance: { connect: (t: unknown) => Promise<void> }) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await instance.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

/** A WebSocket tool as a run gets it, parsed from frontmatter. */
function wsApi(url: string, extra: Record<string, unknown> = {}): ApiSpec[] {
  const def = parseToolDef({ transport: "websocket", name: "feed", description: "A feed.", url, headers: { Authorization: "Bearer ${WS_TOKEN}" }, ...extra }, "feed");
  assert.equal(def?.kind, "http");
  return [(def as { spec: ApiSpec }).spec];
}

test("send and read: one socket for the step, a reply waited for, the rest read in order, closed at the step's end", async () => {
  const srv = await wsServer((ws, req) => {
    ws.send(JSON.stringify({ type: "hello", auth: req.headers.authorization }));
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString()) as { op: string; id?: number };
      if (m.op === "sub") {
        // Both ticks before the ack: when the reply matches, both are in the
        // queue on any machine (a tick sent after the ack raced the reply
        // under a loaded pre-push, 11 Dec 2026).
        ws.send(JSON.stringify({ type: "tick", n: 1 }));
        ws.send(JSON.stringify({ type: "tick", n: 2 }));
        ws.send(JSON.stringify({ type: "ack", id: m.id }));
      }
    });
  });
  // wss:// is the rule for a secret; the test server is plain, so the tool is
  // tested here without one, and the secret's own path in the tests below.
  try {
    const built = buildApiTools("t", wsApi(srv.url, { headers: {} }), undefined, { env: {}, missing: [] });
    assert.deepEqual(built.toolNames, ["mcp__foldrun_apis__feed_send", "mcp__foldrun_apis__feed_read"]);
    assert.deepEqual(built.methods, { mcp__foldrun_apis__feed_send: "POST", mcp__foldrun_apis__feed_read: "GET" });
    assert.match(built.promptLines[0]!, /WebSocket at `ws:\/\/127\.0\.0\.1:\d+\/?`: `feed_send` sends a message/);
    const client = await connect(built.server!.instance as never);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name), ["feed_send", "feed_read"]);

    const r1 = await client.callTool({ name: "feed_read", arguments: { wait: 2 } });
    assert.equal(r1.isError, false, text(r1));
    assert.match(text(r1), /1 message \(oldest first\):\n\[1\] \{"type":"hello"\}/);

    const s = await client.callTool({ name: "feed_send", arguments: { message: JSON.stringify({ op: "sub", id: 9 }), wait_for: { path: "$.type", equals: "ack" }, timeout: 3 } });
    assert.equal(s.isError, false, text(s));
    assert.match(text(s), /The reply that matched:\n\{"type":"ack","id":9\}/);
    assert.match(text(s), /2 more messages waiting/);

    const r2 = await client.callTool({ name: "feed_read", arguments: { max: 1 } });
    assert.match(text(r2), /\[1\] \{"type":"tick","n":1\}/);
    assert.match(text(r2), /1 more message waiting/);
    const r3 = await client.callTool({ name: "feed_read", arguments: {} });
    assert.match(text(r3), /\{"type":"tick","n":2\}/);
    const r4 = await client.callTool({ name: "feed_read", arguments: { wait: 0.2 } });
    assert.match(text(r4), /^No messages\./);
    assert.equal(srv.seen.length, 1, "one socket for every call");

    const bad = await client.callTool({ name: "feed_read", arguments: { until: { equals: 1 } } });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /Refused: until — give contains or path/);

    const log = built.drainLog();
    assert.ok(log.some((l) => /^open ws:\/\/127\.0\.0\.1:\d+\/? → 101 \(\d+ms\)/.test(l)), log.join("\n"));
    assert.ok(log.some((l) => /^send \d+ B/.test(l)), log.join("\n"));
    for (let i = 0; i < 100 && !srv.closes.length; i++) await sleep(20);
    assert.deepEqual(srv.closes, [1001], "the step's end closes the socket (drainLog)");
    const after = await client.callTool({ name: "feed_read", arguments: {} });
    assert.equal(after.isError, true);
    assert.match(text(after), /the agent's turn is over/);
  } finally {
    await srv.close();
  }
});

test("a secret goes only over wss://; one the proxy must fill and no proxy can is refused, naming it", async () => {
  const srv = await wsServer(() => {});
  try {
    const plain = buildApiTools("t", wsApi(srv.url), undefined, { env: { WS_TOKEN: TOKEN }, missing: [] });
    const c1 = await connect(plain.server!.instance as never);
    const r = await c1.callTool({ name: "feed_send", arguments: { message: "x" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /WS_TOKEN would go over plain ws:\/\/ — a secret goes only over wss:\/\//);
    assert.equal(srv.seen.length, 0, "nothing was opened");

    // In a sandbox the header still says ${WS_TOKEN}: only the proxy fills it.
    const unfilled = buildApiTools("t", wsApi("wss://127.0.0.1:1/s"), undefined, { env: {}, missing: [] });
    const c2 = await connect(unfilled.server!.instance as never);
    const r2 = await c2.callTool({ name: "feed_read", arguments: {} });
    assert.equal(r2.isError, true);
    assert.match(text(r2), /WS_TOKEN is not set here, and no egress proxy can fill it for 127\.0\.0\.1:1/);

    // The same name in query: is read before the address encodes it.
    const inQuery = buildApiTools("t", wsApi("wss://127.0.0.1:1/s", { headers: {}, query: { token: "${WS_TOKEN}" } }), undefined, { env: {}, missing: [] });
    const c3 = await connect(inQuery.server!.instance as never);
    const r3 = await c3.callTool({ name: "feed_read", arguments: {} });
    assert.match(text(r3), /WS_TOKEN is not set here/);
  } finally {
    await srv.close();
  }
});

test("the server's echo of a secret is masked, in a message and in a refusal", async () => {
  // A hand-rolled TLS-free server is enough to prove the mask: the rule that
  // a secret needs wss:// is lifted by giving the value through query: on a
  // tool whose url is wss — so this server answers on a raw socket instead.
  const raw = await rawServer((socket, key) => {
    socket.write(welcome(key));
    const echo = Buffer.from(`your key is ${TOKEN}`);
    socket.write(Buffer.concat([Buffer.from([0x81, echo.length]), echo]));
  });
  try {
    const url = raw.url.replace("ws://", "wss://");
    const port = new URL(url).port;
    // directSocket would speak TLS to wss://; hand the tool a plain socket, as
    // the egress proxy's intercepted connection would be.
    const built = buildApiTools("t", wsApi(url), undefined, { env: { WS_TOKEN: TOKEN }, missing: [] });
    const original = platform.connectUntrusted;
    const originalFetch = platform.fetchUntrusted;
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted; // guarded: use connectUntrusted
    let asked: { url: string; bound: boolean } | null = null;
    platform.connectUntrusted = async (u, opts) => {
      asked = { url: u, bound: opts.bound };
      return net.connect({ host: "127.0.0.1", port: Number(port) });
    };
    try {
      const client = await connect(built.server!.instance as never);
      const r = await client.callTool({ name: "feed_read", arguments: { wait: 2 } });
      assert.equal(r.isError, false, text(r));
      assert.doesNotMatch(text(r), new RegExp(TOKEN));
      assert.match(text(r), /your key is \[redacted:WS_TOKEN\]/);
      assert.equal(asked!.bound, true, "a request that carries a secret is opened as bound");
      assert.match(asked!.url, /^wss:\/\/127\.0\.0\.1:\d+/);
      built.drainLog();
    } finally {
      platform.connectUntrusted = original;
      platform.fetchUntrusted = originalFetch;
    }
  } finally {
    raw.close();
  }
  // A refused handshake that repeats the key.
  const refuse = await rawServer((socket) => {
    const body = `token ${TOKEN} is wrong`;
    socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
  });
  try {
    const url = refuse.url.replace("ws://", "wss://");
    const port = new URL(url).port;
    const built = buildApiTools("t", wsApi(url), undefined, { env: { WS_TOKEN: TOKEN }, missing: [] });
    const original = platform.connectUntrusted;
    const originalFetch = platform.fetchUntrusted;
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    platform.connectUntrusted = async () => net.connect({ host: "127.0.0.1", port: Number(port) });
    try {
      const client = await connect(built.server!.instance as never);
      const r = await client.callTool({ name: "feed_send", arguments: { message: "x" } });
      assert.equal(r.isError, true);
      assert.match(text(r), /answered 403 Forbidden — token \[redacted:WS_TOKEN\] is wrong/);
      assert.doesNotMatch(text(r) + built.drainLog().join("\n"), new RegExp(TOKEN));
    } finally {
      platform.connectUntrusted = original;
      platform.fetchUntrusted = originalFetch;
    }
  } finally {
    refuse.close();
  }
});

test("on a host that guards tenant URLs and has no guarded WebSocket connection, nothing is opened", async () => {
  const originalFetch = platform.fetchUntrusted;
  const original = platform.connectUntrusted;
  platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
  delete (platform as { connectUntrusted?: unknown }).connectUntrusted;
  try {
    const built = buildApiTools("t", wsApi("wss://example.invalid/s", { headers: {} }), undefined, { env: {}, missing: [] });
    const client = await connect(built.server!.instance as never);
    const r = await client.callTool({ name: "feed_read", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), /no guarded WebSocket connection — not opened/);
  } finally {
    platform.fetchUntrusted = originalFetch;
    if (original) platform.connectUntrusted = original;
  }
});

test("through the forward door: a CONNECT to the host, the proxy's credential, NO_PROXY passing it by", async () => {
  const srv = await wsServer((ws) => ws.send("via"));
  const connects: { path: string; auth: string | undefined }[] = [];
  const proxy = http.createServer((_q, s) => s.writeHead(405).end());
  proxy.on("connect", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    connects.push({ path: req.url ?? "", auth: req.headers["proxy-authorization"] });
    const [h, p] = (req.url ?? "").split(":");
    if (p === "1") return void socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\n\r\n{"error":{"type":"egress","message":"egress: 127.0.0.1 is a private or internal address"}}`);
    const up = net.connect({ host: h, port: Number(p) }, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const pport = (proxy.address() as net.AddressInfo).port;
  const env = { HTTP_PROXY: `http://foldrun:lease%2Btoken@127.0.0.1:${pport}` };
  try {
    const { websocketTools } = await import("../src/websocket-tools.ts");
    const spec = wsApi(srv.url, { headers: {} })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[] } };
    const log: string[] = [];
    const built = websocketTools(spec, {}, async () => 0, log, { send: "feed_send", read: "feed_read" }, undefined, null, env);
    const client = await connectTools(built.tools.map((t) => t.def));
    const r = await client.callTool({ name: "feed_read", arguments: { wait: 2 } });
    assert.equal(r.isError, false, text(r));
    assert.match(text(r), /\[1\] via/);
    assert.equal(connects.length, 1);
    assert.equal(connects[0]!.path, `127.0.0.1:${srv.port}`);
    assert.equal(connects[0]!.auth, `Basic ${Buffer.from("foldrun:lease+token").toString("base64")}`);
    built.close();

    // The proxy's refusal comes back in its own words.
    const refused = websocketTools({ ...spec, base: "ws://127.0.0.1:1/x" }, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, env);
    const c2 = await connectTools(refused.tools.map((t) => t.def));
    const r2 = await c2.callTool({ name: "feed_read", arguments: {} });
    assert.equal(r2.isError, true);
    assert.match(text(r2), /the egress proxy refused 127\.0\.0\.1:1 \(403\): egress: 127\.0\.0\.1 is a private or internal address/);

    // NO_PROXY: straight there.
    const direct = websocketTools(spec, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, { ...env, NO_PROXY: "127.0.0.1" });
    const c3 = await connectTools(direct.tools.map((t) => t.def));
    const r3 = await c3.callTool({ name: "feed_read", arguments: { wait: 2 } });
    assert.match(text(r3), /\[1\] via/);
    assert.equal(connects.length, 2, "no third CONNECT");
    direct.close();
  } finally {
    proxy.close();
    await srv.close();
  }
});

async function connectTools(defs: unknown[]) {
  const { createSdkMcpServer } = await import("@anthropic-ai/claude-agent-sdk");
  const server = createSdkMcpServer({ name: "t", version: "0", tools: defs as never });
  return connect(server.instance as never);
}

test("caps: the unread buffer drops the oldest and says so; a read returns at most 100; the wait is held to timeout:", async () => {
  const srv = await wsServer((ws) => {
    ws.on("message", () => {
      for (let i = 1; i <= 600; i++) ws.send(`m${i}`);
    });
  });
  try {
    const built = buildApiTools("t", wsApi(srv.url, { timeout: 1, headers: {} }), undefined, { env: {}, missing: [] });
    const client = await connect(built.server!.instance as never);
    await client.callTool({ name: "feed_send", arguments: { message: "go" } });
    await sleep(500);
    const r = await client.callTool({ name: "feed_read", arguments: { max: 1000 } });
    const t = text(r);
    assert.match(t, /^100 messages \(oldest first\):\n\[1\] m101\n/, "the first 100 kept were the oldest");
    assert.match(t, /400 more messages waiting/);
    assert.match(t, /100 messages dropped unread so far: the socket keeps the newest 500 messages/);
    const started = Date.now();
    const w = await client.callTool({ name: "feed_send", arguments: { message: "go", wait_for: { contains: "never" }, timeout: 60 } });
    const took = Date.now() - started;
    assert.equal(w.isError, true);
    assert.match(text(w), /no reply matched within 1s/);
    assert.ok(took < 5000, `held to timeout: 1 (took ${took}ms)`);
    built.drainLog();
  } finally {
    await srv.close();
  }
});

test(`a server that keeps closing the socket is opened at most ${MAX_OPENS} times in a step`, async () => {
  const srv = await wsServer((ws) => ws.close(4001, "go away"));
  try {
    const built = buildApiTools("t", wsApi(srv.url, { headers: {} }), undefined, { env: {}, missing: [] });
    const client = await connect(built.server!.instance as never);
    let last = "";
    for (let i = 0; i < MAX_OPENS + 2; i++) {
      const r = await client.callTool({ name: "feed_send", arguments: { message: "x", wait_for: { contains: "y" }, timeout: 1 } });
      last = text(r);
      await sleep(50);
    }
    assert.equal(srv.seen.length, MAX_OPENS);
    assert.match(last, new RegExp(`opened ${MAX_OPENS} times in this run and closed each time — not opened again`));
    built.drainLog();
  } finally {
    await srv.close();
  }
});

test("a message past 1 MiB is refused before anything is opened", async () => {
  const built = buildApiTools("t", wsApi("ws://127.0.0.1:1/x", { headers: {} }), undefined, { env: {}, missing: [] });
  const client = await connect(built.server!.instance as never);
  const r = await client.callTool({ name: "feed_send", arguments: { message: "x".repeat(1024 * 1024 + 1) } });
  assert.equal(r.isError, true);
  assert.match(text(r), /one message is at most 1048576/);
});

// ---- the Test button ------------------------------------------------------

function withWorkspace(files: Record<string, string>, run: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-ws-test-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  return (async () => {
    try {
      for (const [rel, content] of Object.entries(files)) {
        const file = path.join(root, "acme/workspaces/desk", rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
      await run();
    } finally {
      if (previous === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  })();
}

const toolFile = (url: string, extra = "", name = "feed") => `---\ntransport: websocket\nname: ${name}\ndescription: t\nurl: ${url}\n${extra}---\n`;

test("tool test: opens the socket and shows what the server sends; a message only when given; a secret never in clear", async () => {
  const received: string[] = [];
  const srv = await wsServer((ws) => {
    ws.send("welcome");
    ws.on("message", (d) => {
      received.push(d.toString());
      ws.send(`re:${d.toString()}`);
    });
  });
  try {
    await withWorkspace({ "tools/feed.md": toolFile(srv.url), "tools/keyed.md": toolFile(srv.url, "headers:\n  Authorization: Bearer ${WS_TOKEN}\n", "keyed") }, async () => {
      const tools = workspaceTools("acme", "desk");
      const r = await testTool("acme", "desk", tools.feed!);
      assert.equal(r.ok, true, r.summary);
      assert.equal(r.transport, "http");
      assert.match(r.summary, /^opened → 101 in \d+ms — 1 message back/);
      assert.match(r.detail, /\[1\] welcome/);
      const sent = await testTool("acme", "desk", tools.feed!, { message: "ping" });
      assert.equal(sent.ok, true, sent.summary);
      assert.match(sent.detail, /re:ping/, "the reply to the message, not only the greeting before it");
      assert.deepEqual(received, ["ping"], "sent exactly once");
      for (let i = 0; i < 50 && srv.closes.length < 2; i++) await sleep(20);
      assert.deepEqual(srv.closes, [1000, 1000], "each test closes its socket");

      const { setSecret } = await import("../src/secrets.ts");
      setSecret("acme", "WS_TOKEN", TOKEN);
      const k = await testTool("acme", "desk", tools.keyed!);
      assert.equal(k.ok, false);
      assert.match(k.summary, /WS_TOKEN would go over plain ws:\/\/ — a secret goes only over wss:\/\/, not sent/);
      assert.equal(srv.seen.length, 2, "the keyed test opened nothing");
    });
  } finally {
    await srv.close();
  }
});

test("tool test: a bound secret goes only to its sites; from a guarded host only through connectUntrusted", async () => {
  await withWorkspace({ "tools/keyed.md": toolFile("wss://stream.example.com/v1", "headers:\n  Authorization: Bearer ${WS_TOKEN}\n", "keyed") }, async () => {
    const { setSecret, setSecretSites } = await import("../src/secrets.ts");
    setSecret("acme", "WS_TOKEN", TOKEN);
    setSecretSites("acme", "WS_TOKEN", ["api.example.com"]);
    const tools = workspaceTools("acme", "desk");
    const off = await testTool("acme", "desk", tools.keyed!);
    assert.equal(off.ok, false);
    assert.match(off.summary, /WS_TOKEN is bound to other sites than stream\.example\.com — not sent/);

    setSecretSites("acme", "WS_TOKEN", ["stream.example.com"]);
    const originalFetch = platform.fetchUntrusted;
    const original = platform.connectUntrusted;
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    let asked: { url: string; bound: boolean } | null = null;
    platform.connectUntrusted = async (u, opts) => {
      asked = { url: u, bound: opts.bound };
      throw new Error("stream.example.com resolves to 10.0.0.1, a private or internal address");
    };
    try {
      const r = await testTool("acme", "desk", tools.keyed!);
      assert.equal(r.ok, false);
      assert.match(r.summary, /a private or internal address/);
      assert.deepEqual(asked, { url: "wss://stream.example.com/v1", bound: true });
    } finally {
      platform.fetchUntrusted = originalFetch;
      if (original) platform.connectUntrusted = original;
      else delete (platform as { connectUntrusted?: unknown }).connectUntrusted;
    }
  });
});

// ---- Codex round 1 ---------------------------------------------------------

test("r1: a header the runner already filled still holds the wss:// rule and the mask (the names come from the file)", async () => {
  // What a sandbox gets for an unbound secret: its value in the header, the
  // name only in websocket.secrets.
  const filled = (url: string) => wsApi(url).map((a) => ({ ...a, headers: { Authorization: `Bearer ${TOKEN}` } }));
  assert.deepEqual(filled("wss://x.test/s")[0]!.websocket!.secrets, ["WS_TOKEN"]);
  const srv = await wsServer(() => {});
  try {
    const plain = buildApiTools("t", filled(srv.url), undefined, { env: { WS_TOKEN: TOKEN }, missing: [] });
    const c = await connect(plain.server!.instance as never);
    const r = await c.callTool({ name: "feed_read", arguments: {} });
    assert.match(text(r), /WS_TOKEN would go over plain ws:\/\//);
    assert.equal(srv.seen.length, 0);
  } finally {
    await srv.close();
  }
  const raw = await rawServer((socket, key) => {
    socket.write(welcome(key));
    const echo = Buffer.from(`hello ${TOKEN}`);
    socket.write(Buffer.concat([Buffer.from([0x81, echo.length]), echo]));
  });
  const original = platform.connectUntrusted;
  const originalFetch = platform.fetchUntrusted;
  try {
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    platform.connectUntrusted = async () => net.connect({ host: "127.0.0.1", port: Number(new URL(raw.url).port) });
    const built = buildApiTools("t", filled(raw.url.replace("ws://", "wss://")), undefined, { env: { WS_TOKEN: TOKEN }, missing: [] });
    const c = await connect(built.server!.instance as never);
    const r = await c.callTool({ name: "feed_read", arguments: { wait: 2 } });
    assert.match(text(r), /hello \[redacted:WS_TOKEN\]/);
    built.drainLog();
  } finally {
    platform.connectUntrusted = original;
    platform.fetchUntrusted = originalFetch;
    raw.close();
  }
});

test("r1: on a guarded host an ambient HTTPS_PROXY never stands in for the guard", async () => {
  const { websocketTools } = await import("../src/websocket-tools.ts");
  const original = platform.connectUntrusted;
  const originalFetch = platform.fetchUntrusted;
  let guardAsked = false;
  try {
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    platform.connectUntrusted = async () => {
      guardAsked = true;
      throw new Error("10.0.0.1 is a private or internal address");
    };
    const spec = wsApi("wss://inside.example/s", { headers: {} })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[] } };
    const built = websocketTools(spec, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, { HTTPS_PROXY: "http://127.0.0.1:1" });
    const c = await connectTools(built.tools.map((t) => t.def));
    const r = await c.callTool({ name: "feed_read", arguments: {} });
    assert.equal(guardAsked, true);
    assert.match(text(r), /private or internal address/);
  } finally {
    platform.connectUntrusted = original;
    platform.fetchUntrusted = originalFetch;
  }
});

test("r1: two sends waiting for the same reply: one gets it, the other times out", async () => {
  const srv = await wsServer((ws) => ws.on("message", (d) => d.toString() === "b" && ws.send(JSON.stringify({ type: "ack" }))));
  try {
    const built = buildApiTools("t", wsApi(srv.url, { timeout: 1, headers: {} }), undefined, { env: {}, missing: [] });
    const c = await connect(built.server!.instance as never);
    await c.callTool({ name: "feed_read", arguments: { wait: 0.1 } });
    const [a, b] = await Promise.all([
      c.callTool({ name: "feed_send", arguments: { message: "a", wait_for: { path: "$.type", equals: "ack" } } }),
      c.callTool({ name: "feed_send", arguments: { message: "b", wait_for: { path: "$.type", equals: "ack" } } }),
    ]);
    const wins = [a, b].filter((x) => !x.isError).length;
    assert.equal(wins, 1, `${text(a)}\n---\n${text(b)}`);
    built.drainLog();
  } finally {
    await srv.close();
  }
});

test("r1: an endless run of empty continuations, a length not in its shortest form, a forbidden close code: each closes the socket", async () => {
  const cont = Buffer.concat([Buffer.from([0x01, 0x00]), Buffer.alloc(2000 * 2).fill(0).map((_, i) => (i % 2 === 0 ? 0x00 : 0x00))]);
  const cases: [string, Buffer, number][] = [
    ["2000 empty continuations", cont, 1009],
    ["126 for a 5-byte frame", Buffer.from([0x81, 126, 0, 5, 104, 101, 108, 108, 111]), 1002],
    ["127 for a 5-byte frame", Buffer.from([0x81, 127, 0, 0, 0, 0, 0, 0, 0, 5, 104, 101, 108, 108, 111]), 1002],
    ["a 64-bit length with its top bit set", Buffer.from([0x82, 127, 0x80, 0, 0, 0, 0, 0, 0, 5]), 1002],
    ["close code 1006 on the wire", Buffer.from([0x88, 0x02, 0x03, 0xee]), 1002],
  ];
  for (const [name, bytes, code] of cases) {
    const raw = await rawServer((socket, key) => {
      socket.write(welcome(key));
      setTimeout(() => socket.write(bytes), 20);
    });
    try {
      const conn = await open(raw.url);
      const info = await closed(conn);
      assert.equal(info.code, code, name);
      assert.equal(info.by, "client", name);
    } finally {
      raw.close();
    }
  }
});

test("r1: a frame split across the 101's own bytes and the next read is read in order", async () => {
  const raw = await rawServer((socket, key) => {
    // The 101 plus the first half of a frame, then the rest a moment later.
    socket.write(Buffer.concat([Buffer.from(welcome(key)), Buffer.from([0x81, 0x05, 104, 101])]));
    setTimeout(() => socket.write(Buffer.from([108, 108, 111])), 5);
  });
  try {
    const conn = await open(raw.url);
    const m = await nextMessage(conn);
    assert.equal(m.data.toString(), "hello");
    conn.destroy();
  } finally {
    raw.close();
  }
});

test("r1: an https:// proxy is refused, never spoken to in clear; a url with a password never opens", async () => {
  const { proxiedSocket } = await import("../src/websocket-client.ts");
  await assert.rejects(proxiedSocket(new URL("wss://x.test/"), new URL("https://u:p@proxy.test:8443"), 1000), /an http:\/\/ proxy only/);
  assert.match(websocketToolProblems({ url: "wss://user:pw@x.test/s" }).join("\n"), /carries a user:password/);
  const built = buildApiTools("t", [{ ...wsApi("wss://x.test/s", { headers: {} })[0]!, base: "wss://user:pw@x.test/s" }], undefined, { env: {}, missing: [] });
  assert.doesNotMatch(built.promptLines[0]!, /pw/);
  const c = await connect(built.server!.instance as never);
  const r = await c.callTool({ name: "feed_read", arguments: {} });
  assert.match(text(r), /carries a user:password/);
});

test("r1: in-process with the vault, a secret bound to other sites is never sent", async () => {
  await withWorkspace({ "tools/keyed.md": toolFile("wss://stream.example.com/v1", "headers:\n  Authorization: Bearer ${WS_TOKEN}\n", "keyed") }, async () => {
    const { setSecret, setSecretSites } = await import("../src/secrets.ts");
    setSecret("acme", "WS_TOKEN", TOKEN);
    setSecretSites("acme", "WS_TOKEN", ["api.example.com"]);
    const spec = (workspaceTools("acme", "desk").keyed as { spec: ApiSpec }).spec;
    const built = buildApiTools("acme", [spec], "desk");
    const c = await connect(built.server!.instance as never);
    const r = await c.callTool({ name: "keyed_read", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), /WS_TOKEN is bound to other sites than stream\.example\.com — not opened/);
  });
});

test("r1: the Test button fails when the server breaks the protocol after the 101", async () => {
  const raw = await rawServer((socket, key) => {
    socket.write(welcome(key));
    setTimeout(() => socket.write(Buffer.from([0x81, 0x02, 0xc3, 0x28])), 20);
  });
  try {
    await withWorkspace({ "tools/feed.md": toolFile(raw.url) }, async () => {
      const r = await testTool("acme", "desk", workspaceTools("acme", "desk").feed!);
      assert.equal(r.ok, false, r.summary);
      assert.match(r.summary, /closed here \(1007\): a text message that is not UTF-8/);
    });
  } finally {
    raw.close();
  }
});

// ---- Codex round 2 ---------------------------------------------------------

test("r2: a proxy setting or FOLDRUN_* name is never filled into a header", async () => {
  const built = buildApiTools("t", wsApi("wss://x.test/s", { headers: { A: "${HTTPS_PROXY}", B: "${FOLDRUN_EGRESS}" } }), undefined, { env: { HTTPS_PROXY: "http://foldrun:lease@egress:1" }, missing: [] });
  const c = await connect(built.server!.instance as never);
  const r = await c.callTool({ name: "feed_read", arguments: {} });
  assert.equal(r.isError, true);
  assert.match(text(r), /HTTPS_PROXY, FOLDRUN_EGRESS are this process's own settings, never a tool's secret/);
  assert.doesNotMatch(text(r), /lease/);
});

test("r2: a test run reads but sends nothing", async () => {
  const srv = await wsServer((ws) => ws.send("hi"));
  try {
    const built = buildApiTools("t", wsApi(srv.url, { headers: {} }), undefined, { env: { FOLDRUN_TEST_MODE: "1" }, missing: [] });
    const c = await connect(built.server!.instance as never);
    const s = await c.callTool({ name: "feed_send", arguments: { message: "delete everything" } });
    assert.equal(s.isError, true);
    assert.match(text(s), /Refused in a test run/);
    const r = await c.callTool({ name: "feed_read", arguments: { wait: 2 } });
    assert.match(text(r), /\[1\] hi/);
    built.drainLog();
  } finally {
    await srv.close();
  }
});

test("r2: with a lease, NO_PROXY never takes a tool's socket around the proxy", async () => {
  const connects: string[] = [];
  const proxy = http.createServer((_q, s) => s.writeHead(405).end());
  proxy.on("connect", (req: http.IncomingMessage, socket: net.Socket) => {
    connects.push(req.url ?? "");
    socket.end(`HTTP/1.1 403 Forbidden\r\n\r\n{"error":{"message":"egress: 127.0.0.1 is a private or internal address"}}`);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  try {
    const { websocketTools } = await import("../src/websocket-tools.ts");
    const spec = wsApi("ws://127.0.0.1:9/s", { headers: {} })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[] } };
    const env = { HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`, NO_PROXY: "127.0.0.1,localhost", FOLDRUN_EGRESS: "http://egress/e/lease" };
    const built = websocketTools(spec, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, env);
    const c = await connectTools(built.tools.map((t) => t.def));
    const r = await c.callTool({ name: "feed_read", arguments: {} });
    assert.deepEqual(connects, ["127.0.0.1:9"]);
    assert.match(text(r), /private or internal address/);
  } finally {
    proxy.close();
  }
});

test("r2: wait_for matches the text as the model reads it — never a masked secret", async () => {
  const raw = await rawServer((socket, key) => {
    socket.write(welcome(key));
    socket.on("data", () => {
      const echo = Buffer.from(`token=${TOKEN}`);
      socket.write(Buffer.concat([Buffer.from([0x81, echo.length]), echo]));
    });
  });
  const original = platform.connectUntrusted;
  const originalFetch = platform.fetchUntrusted;
  try {
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    platform.connectUntrusted = async () => net.connect({ host: "127.0.0.1", port: Number(new URL(raw.url).port) });
    const built = buildApiTools("t", wsApi(raw.url.replace("ws://", "wss://"), { timeout: 1 }), undefined, { env: { WS_TOKEN: TOKEN }, missing: [] });
    const c = await connect(built.server!.instance as never);
    const probe = await c.callTool({ name: "feed_send", arguments: { message: "x", wait_for: { contains: TOKEN.slice(0, 8) } } });
    assert.equal(probe.isError, true, "a guess at the secret never matches");
    assert.match(text(probe), /no reply matched/);
    built.drainLog();
  } finally {
    platform.connectUntrusted = original;
    platform.fetchUntrusted = originalFetch;
    raw.close();
  }
});

// ---- Codex round 3 ---------------------------------------------------------

test("r3: a 200 KB frame trickled in tiny writes arrives whole, copied once", async () => {
  const body = Buffer.alloc(200 * 1024, 0x61);
  const head = Buffer.from([0x82, 127, 0, 0, 0, 0, 0, 0, 0, 0]);
  head.writeUInt32BE(body.length, 6);
  const raw = await rawServer((socket, key) => {
    socket.setNoDelay(true);
    socket.write(welcome(key));
    const all = Buffer.concat([head, body]);
    let i = 0;
    const tick = () => {
      if (i >= all.length) return;
      socket.write(all.subarray(i, i + 997));
      i += 997;
      setImmediate(tick);
    };
    setTimeout(tick, 10);
  });
  try {
    const conn = await open(raw.url);
    const m = await nextMessage(conn);
    assert.equal(m.binary, true);
    assert.equal(m.data.length, body.length);
    assert.ok(m.data.equals(body));
    conn.destroy();
  } finally {
    raw.close();
  }
});

test("r3: the runner's test flag reaches a tool built before it; a lease with no forward door opens nothing", async () => {
  const built = buildApiTools("t", wsApi("ws://127.0.0.1:9/s", { headers: {} }), undefined, { env: {}, missing: [] });
  built.setTestRun?.(true);
  const c = await connect(built.server!.instance as never);
  const s = await c.callTool({ name: "feed_send", arguments: { message: "x" } });
  assert.match(text(s), /Refused in a test run/);

  const { websocketTools } = await import("../src/websocket-tools.ts");
  const spec = wsApi("wss://x.test/s", { headers: {} })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[] } };
  const leased = websocketTools(spec, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, { FOLDRUN_EGRESS: "http://egress/e/l" });
  const c2 = await connectTools(leased.tools.map((t) => t.def));
  const r = await c2.callTool({ name: "feed_read", arguments: {} });
  assert.match(text(r), /no egress door a WebSocket can open through/);
});

test("r3: the Test button fails when the server closes the session with an error code", async () => {
  const srv = await wsServer((ws) => ws.close(1008, "policy"));
  try {
    await withWorkspace({ "tools/feed.md": toolFile(srv.url) }, async () => {
      const r = await testTool("acme", "desk", workspaceTools("acme", "desk").feed!);
      assert.equal(r.ok, false, r.summary);
      assert.match(r.summary, /the server closed it \(1008 policy\)/);
    });
  } finally {
    await srv.close();
  }
});

// ---- Codex round 4 ---------------------------------------------------------

test("r4: a NO_PROXY port is the destination's port; a bare IPv6 literal is whole", () => {
  const env = { HTTPS_PROXY: "http://p:1", NO_PROXY: "example.com:8443,::1,[fe80::1]:9000" };
  assert.equal(proxyFor(new URL("wss://example.com:8443/s"), env), null);
  assert.ok(proxyFor(new URL("wss://example.com/s"), env), "443 is not 8443");
  assert.equal(proxyFor(new URL("wss://[::1]/s"), env), null);
  assert.ok(proxyFor(new URL("wss://[fe80::1]:9001/s"), env));
  assert.equal(proxyFor(new URL("wss://[fe80::1]:9000/s"), env), null);
});

test("r4: a greeting that came with the 101 is not taken for the first send's reply; check never echoes the address", async () => {
  const raw = await rawServer((socket, key) => {
    const hello = Buffer.from(JSON.stringify({ type: "ack", id: 0 }));
    socket.write(Buffer.concat([Buffer.from(welcome(key)), Buffer.from([0x81, hello.length]), hello]));
    socket.on("data", () => {
      const ack = Buffer.from(JSON.stringify({ type: "ack", id: 1 }));
      socket.write(Buffer.concat([Buffer.from([0x81, ack.length]), ack]));
    });
  });
  try {
    const built = buildApiTools("t", wsApi(raw.url, { headers: {}, timeout: 2 }), undefined, { env: {}, missing: [] });
    const c = await connect(built.server!.instance as never);
    const r = await c.callTool({ name: "feed_send", arguments: { message: "go", wait_for: { path: "$.type", equals: "ack" } } });
    assert.match(text(r), /"id":1/);
    assert.match(text(r), /1 more message waiting/);
    built.drainLog();
  } finally {
    raw.close();
  }
  assert.doesNotMatch(websocketToolProblems({ url: "https://u:secretpw@x.test/?k=1" }).join("\n"), /secretpw|k=1/);
});

test("r5: a header is filled once from its template — a value holding ${…} text is never read as another name", async () => {
  let head = "";
  const server = net.createServer((socket) => {
    socket.on("data", (d: Buffer) => {
      head += d.toString("latin1");
      const key = /sec-websocket-key:\s*(\S+)/i.exec(head)?.[1];
      if (key && head.includes("\r\n\r\n")) socket.write(welcome(key));
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  const original = platform.connectUntrusted;
  const originalFetch = platform.fetchUntrusted;
  try {
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    platform.connectUntrusted = async () => net.connect({ host: "127.0.0.1", port });
    const spec = wsApi(`wss://127.0.0.1:${port}/s`, { headers: { X: "${A_KEY}", Y: "${B_KEY}" } })[0]!;
    const env = { A_KEY: "lit-${B_KEY}", B_KEY: "bee-value-123456" };
    // As a sandbox gets it: the runner already put the values in the headers.
    const built = buildApiTools("t", [{ ...spec, headers: { X: env.A_KEY, Y: env.B_KEY } }], undefined, { env, missing: [] });
    const c = await connect(built.server!.instance as never);
    const r = await c.callTool({ name: "feed_read", arguments: { wait: 0.3 } });
    assert.equal(r.isError, false, text(r));
    assert.match(head, /^x: lit-\$\{B_KEY\}\r$/im, "A's value sent as stored, not filled again");
    assert.match(head, /^y: bee-value-123456\r$/im);
    built.drainLog();
  } finally {
    platform.connectUntrusted = original;
    platform.fetchUntrusted = originalFetch;
    server.close();
  }
});

// ---- Codex round 6 ---------------------------------------------------------

/** A text frame from the server (unmasked), any length up to 64 KiB. */
const textFrame = (t: string) => {
  const p = Buffer.from(t);
  return Buffer.concat([p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]), p]);
};

test("r6: Test with a message — greetings or a close before it never pass for its answer; a missing secret sends nothing", async () => {
  // Six greetings in the 101's own bytes; each frame after gets one answer.
  let opened = 0;
  let frames = 0;
  const greeter = await rawServer((socket, key) => {
    opened++;
    socket.write(Buffer.concat([Buffer.from(welcome(key), "latin1"), ...Array.from({ length: 6 }, (_, i) => textFrame(`hello ${i}`))]));
    socket.on("data", (d: Buffer) => {
      if ((d[0]! & 0x0f) !== 1) return; // a text frame (the close at the end is not)
      frames++;
      socket.write(textFrame("re:ping"));
    });
  });
  const quiet = await rawServer((socket, key) => socket.write(Buffer.concat([Buffer.from(welcome(key), "latin1"), textFrame("hi")]))); // greets, never answers
  // The close rides in the 101's own bytes: it is there before any send.
  const closer = await rawServer((socket, key) => socket.write(Buffer.concat([Buffer.from(welcome(key), "latin1"), Buffer.from([0x88, 0x02, 0x03, 0xe8])])));
  try {
    await withWorkspace(
      {
        "tools/feed.md": toolFile(greeter.url),
        "tools/quiet.md": toolFile(quiet.url, "", "quiet"),
        "tools/closer.md": toolFile(closer.url, "", "closer"),
        "tools/keyed.md": toolFile(greeter.url.replace("ws://", "wss://"), "headers:\n  Authorization: Bearer ${NOT_SET_KEY}\n", "keyed"),
      },
      async () => {
        const tools = workspaceTools("acme", "desk");
        const a = await testTool("acme", "desk", tools.feed!, { message: "ping" });
        assert.equal(a.ok, true, a.summary);
        assert.match(a.summary, /— 1 message back/, "only the answer counts");
        assert.match(a.detail, /re:ping/);
        assert.equal(frames, 1, "sent once");

        const q = await testTool("acme", "desk", tools.quiet!, { message: "ping" });
        assert.match(q.summary, /sent, no reply within/, q.summary);

        const c = await testTool("acme", "desk", tools.closer!, { message: "ping" });
        assert.equal(c.ok, false, c.summary);
        assert.match(c.summary, /not sent: the socket closed before the message could be sent/);

        const openedBefore = opened;
        const k = await testTool("acme", "desk", tools.keyed!, { message: "ping" });
        assert.equal(k.ok, false);
        assert.match(k.summary, /NOT_SET_KEY is not set — the message was not sent/);
        assert.deepEqual(k.missingSecrets, ["NOT_SET_KEY"], "still listed for the CLI and API (r8); the dashboard's note is neutral");
        assert.equal(opened, openedBefore, "nothing opened");
        assert.equal(frames, 1, "and nothing sent");
      },
    );
  } finally {
    greeter.close();
    quiet.close();
    closer.close();
  }
});

test("r6: after the step ends a read returns nothing it had queued, and a send is refused", async () => {
  const srv = await wsServer((ws) => ws.send("queued"));
  try {
    const { websocketTools } = await import("../src/websocket-tools.ts");
    const spec = wsApi(srv.url, { headers: {} })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[] } };
    const built = websocketTools(spec, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, {});
    const c = await connectTools(built.tools.map((t) => t.def));
    await c.callTool({ name: "feed_send", arguments: { message: "x" } });
    for (let i = 0; i < 50; i++) await sleep(10);
    built.close();
    const r = await c.callTool({ name: "feed_read", arguments: { wait: 0.1 } });
    assert.equal(r.isError, true);
    assert.match(text(r), /the agent's turn is over/);
    assert.doesNotMatch(text(r), /queued/);
    const s = await c.callTool({ name: "feed_send", arguments: { message: "y" } });
    assert.equal(s.isError, true);
    assert.match(text(s), /the agent's turn is over/);
  } finally {
    await srv.close();
  }
});

test("r6: with a lease, a secret a test run withheld is the proxy's to fill — never TEST_MODE_WITHHELD on the wire", async () => {
  const { websocketTools } = await import("../src/websocket-tools.ts");
  const original = platform.connectUntrusted;
  const originalFetch = platform.fetchUntrusted;
  let asked = false;
  try {
    // A guarded host has no forward door: the placeholder must then be refused, by name.
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    platform.connectUntrusted = async () => {
      asked = true;
      throw new Error("should not open");
    };
    const spec = wsApi("wss://feed.example/s", { headers: { Authorization: "Bearer ${FEED_KEY}" } })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[] } };
    const built = websocketTools(spec, { FEED_KEY: "TEST_MODE_WITHHELD" }, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, { FOLDRUN_EGRESS: "http://egress/e/lease" });
    const c = await connectTools(built.tools.map((t) => t.def));
    const r = await c.callTool({ name: "feed_read", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), /FEED_KEY is not set here, and no egress proxy can fill it/);
    assert.equal(asked, false);
  } finally {
    platform.connectUntrusted = original;
    platform.fetchUntrusted = originalFetch;
  }
});

// ---- Codex round 7 ---------------------------------------------------------

test("r7: bad base64 and a proxy setting that is not a URL are refused; a long greeting never hides the answer", async () => {
  const srv = await wsServer(() => {});
  // The long greeting rides in the 101's bytes; any frame after gets "ack".
  const greeter = await rawServer((socket, key) => {
    socket.write(Buffer.concat([Buffer.from(welcome(key), "latin1"), textFrame("W".repeat(5000))]));
    socket.once("data", () => socket.write(textFrame("ack")));
  });
  try {
    const { websocketTools } = await import("../src/websocket-tools.ts");
    const spec = wsApi(srv.url, { headers: {} })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[] } };
    const built = websocketTools(spec, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, {});
    const c = await connectTools(built.tools.map((t) => t.def));
    for (const bad of ["abc", "ab!d", "AAAA=A=="]) {
      const r = await c.callTool({ name: "feed_send", arguments: { message: bad, base64: true } });
      assert.equal(r.isError, true, bad);
      assert.match(text(r), /not valid base64/);
    }
    assert.equal(srv.seen.length, 0, "nothing opened for a bad message");
    built.close();

    const proxied = websocketTools(spec, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, { HTTP_PROXY: "not a url" });
    const c2 = await connectTools(proxied.tools.map((t) => t.def));
    const r2 = await c2.callTool({ name: "feed_read", arguments: {} });
    assert.equal(r2.isError, true);
    assert.match(text(r2), /HTTP_PROXY is set but is not a URL/);
    assert.equal(srv.seen.length, 0, "never a direct path round it");

    await withWorkspace({ "tools/feed.md": toolFile(greeter.url) }, async () => {
      const t = await testTool("acme", "desk", workspaceTools("acme", "desk").feed!, { message: "ping" });
      assert.equal(t.ok, true, t.summary);
      assert.match(t.detail, /^After the message:\n\[2\] ack/);
    });
  } finally {
    greeter.close();
    await srv.close();
  }
});

// ---- Codex round 8 ---------------------------------------------------------

test("r8: port 0 is refused; only foldrun's egress proxy may fill a placeholder; an HTTP tool's field builds no tool", async () => {
  await assert.rejects(open("ws://127.0.0.1:0/x"), /port 0 is not one a socket can open/);

  const { websocketTools } = await import("../src/websocket-tools.ts");
  const connects: string[] = [];
  const proxy = http.createServer((_q, s) => s.writeHead(405).end());
  proxy.on("connect", (req: http.IncomingMessage, socket: net.Socket) => {
    connects.push(req.url ?? "");
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  try {
    const spec = wsApi("wss://feed.example/s", { headers: { Authorization: "Bearer ${FEED_KEY}" } })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[] } };
    const built = websocketTools(spec, {}, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, { HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` });
    const c = await connectTools(built.tools.map((t) => t.def));
    const r = await c.callTool({ name: "feed_send", arguments: { message: "x" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /FEED_KEY is not set here, and no egress proxy can fill it/);
    assert.deepEqual(connects, [], "an ordinary proxy is never handed the placeholder");
  } finally {
    proxy.close();
  }

  const ok = { transport: "websocket", name: "feed", description: "t", url: "wss://feed.example/s" };
  assert.notEqual(parseToolDef(ok, "feed", ""), null, "the plain one builds");
  for (const extra of [{ methods: ["GET"] }, { base: "https://x.example" }]) {
    // Built, refused, exposing nothing — kept so no account tool of the same name answers instead (r9).
    const def = parseToolDef({ ...ok, ...extra }, "feed", "");
    assert.ok(def && def.kind === "http", JSON.stringify(extra));
    const spec = def.spec as ApiSpec;
    assert.match(spec.websocket!.refused ?? "", /an HTTP tool's, not read by a WebSocket tool/);
    const built = buildApiTools("t", [spec], undefined, { env: {}, missing: [] });
    assert.equal(built.toolNames.length, 0, "no send, no read");
    assert.match(built.promptLines.join("\n"), /feed\*\* — unavailable this run: .* Report it as blocked/);
  }
});

// ---- Codex round 9 ---------------------------------------------------------

test("r9: values masked together, longest first — a stored field inside a fresh token never splits it; a proxy at :0 is refused", async () => {
  const { redactionList, scrubberOf } = await import("../src/echo-mask.ts");
  const stored = { K: "field-part-1234567" };
  const fresh = { K: "tok-AAAA-field-part-1234567-ZZZZ-tail" };
  const mask = scrubberOf([redactionList(stored, ["K"]), redactionList(fresh, ["K"])]);
  const out = mask(`echo ${fresh.K} and ${stored.K}`);
  assert.doesNotMatch(out, /AAAA|ZZZZ|tail|field-part/, out);

  await assert.rejects(proxiedSocket(new URL("wss://x.example/s"), new URL("http://u:p@127.0.0.1:0"), 1000), /port 0 is not one a socket can open/);
});

// ---- Codex round 10 --------------------------------------------------------

test("r10: in a sandbox only the names the step was granted are filled — never another value its environment holds", async () => {
  const { websocketTools } = await import("../src/websocket-tools.ts");
  const spec = wsApi("wss://feed.example/s", { headers: { Authorization: "Bearer ${ANTHROPIC_API_KEY}" } })[0]! as ApiSpec & { websocket: { protocols: string[]; secrets: string[]; granted?: string[] } };
  let opened = false;
  const original = platform.connectUntrusted;
  const originalFetch = platform.fetchUntrusted;
  try {
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    platform.connectUntrusted = async () => {
      opened = true;
      throw new Error("no");
    };
    const built = websocketTools({ ...spec, websocket: { ...spec.websocket, granted: [] } }, { ANTHROPIC_API_KEY: "sk-model-key-not-the-tools" }, async () => 0, [], { send: "feed_send", read: "feed_read" }, undefined, null, {});
    const c = await connectTools(built.tools.map((t) => t.def));
    const r = await c.callTool({ name: "feed_read", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), /ANTHROPIC_API_KEY is not a secret this agent holds/);
    assert.doesNotMatch(text(r), /sk-model/);
    assert.equal(opened, false);
  } finally {
    platform.connectUntrusted = original;
    platform.fetchUntrusted = originalFetch;
  }
});

// ---- Codex round 11 --------------------------------------------------------

test("r11: a refusal is masked before it is cut — an echoed secret at the cut leaves no prefix; a url that cannot open grants nothing", async () => {
  const secret = "sk-echoed-secret-value-0123456789";
  const body = "x".repeat(2048 - 10) + secret + " trailing";
  const server = net.createServer((socket) => {
    socket.once("data", () => socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
    socket.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  const original = platform.connectUntrusted;
  const originalFetch = platform.fetchUntrusted;
  try {
    platform.fetchUntrusted = (async () => new Response("")) as typeof platform.fetchUntrusted;
    platform.connectUntrusted = async () => net.connect({ host: "127.0.0.1", port });
    const spec = wsApi(`wss://127.0.0.1:${port}/s`, { headers: { Authorization: "Bearer ${ECHO_KEY}" } })[0]!;
    const built = buildApiTools("t", [{ ...spec, headers: { Authorization: `Bearer ${secret}` } }], undefined, { env: { ECHO_KEY: secret }, missing: [] });
    const c = await connect(built.server!.instance as never);
    const r = await c.callTool({ name: "feed_read", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), /403/);
    assert.doesNotMatch(text(r), /sk-echo/, "not even a prefix");
    built.drainLog();
  } finally {
    platform.connectUntrusted = original;
    platform.fetchUntrusted = originalFetch;
    server.close();
  }

  for (const url of ["wss://feed.example:65536/s", "wss://feed.example:0/s"]) {
    const def = parseToolDef({ transport: "websocket", name: "x", description: "t", url, headers: { A: "${SOME_KEY}" } }, "x");
    assert.ok(def && def.kind === "http", url);
    const b = def.spec as ApiSpec;
    assert.match(b.websocket!.refused ?? "", /not an address a socket can open/, url);
    assert.deepEqual(b.websocket!.secrets, [], url);
  }
});
