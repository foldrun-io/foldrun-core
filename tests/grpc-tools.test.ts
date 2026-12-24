// gRPC as a tool (`transport: grpc`, FOL-680).
//
// The tool file read (target, .proto files beside it and never outside, the
// allowlist that fails closed), the parse (pure: .proto → methods), the check
// rule's sentences, the wire (frames, status, trailers-only answers, caps),
// and the built tools against a real gRPC server spun up here (@grpc/grpc-js):
// unary with metadata filled from a secret, server streaming collected up to
// its cap, a client-streaming method left out, server reflection, TLS with
// ALPN h2, and a call through an HTTP CONNECT proxy that checks its
// credential.
//
//   node --test tests/grpc-tools.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { ReflectionService } from "@grpc/reflection";

import {
  attachGrpc,
  decodeAnswer,
  dialerFor,
  grpcFromTool,
  grpcToolProblems,
  metadataFor,
  methodAllowed,
  parseTarget,
  resolveGrpc,
  rootOf,
  targetBase,
  UndecodableAnswer,
} from "../src/grpc-tools.ts";
import { decodeGrpcMessage, frame, grpcCall, grpcTimeout, noProxyCovers, proxyFor, tunnel } from "../src/grpc-wire.ts";
import { graphqlFileReader, graphqlListReader } from "../src/graphql-tools.ts";
import { parseToolDef, type ApiSpec } from "../src/store.ts";
import { buildApiTools, typedToolName } from "../src/api-tools.ts";
import { scanFiles } from "../src/scan.ts";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";
import { testTool } from "../src/tool-test.ts";
import { workspaceTools } from "../src/store.ts";

const PROTO = `syntax = "proto3";
package demo.v1;

import "google/protobuf/timestamp.proto";

// Greets people.
service Greeter {
  // Says hello to one person.
  rpc SayHello (HelloRequest) returns (HelloReply) {
    option idempotency_level = NO_SIDE_EFFECTS;
  }
  // Counts up to n, one message each.
  rpc Count (CountRequest) returns (stream HelloReply);
  // Takes many names.
  rpc Many (stream HelloRequest) returns (HelloReply);
  // Sets a greeting (a write).
  rpc SetGreeting (HelloRequest) returns (HelloReply);
}

service Admin {
  rpc Wipe (HelloRequest) returns (HelloReply);
}

enum Mood {
  MOOD_UNSPECIFIED = 0;
  HAPPY = 1;
}

message HelloRequest {
  string name = 1;
  int64 big = 2;
  Mood mood = 3;
  repeated string tags = 4;
  google.protobuf.Timestamp at = 5;
}

message CountRequest {
  int32 n = 1;
}

message HelloReply {
  string message = 1;
  string auth = 2;
}
`;

function protoDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-grpc-"));
  fs.writeFileSync(path.join(dir, "greeter.proto"), PROTO);
  return dir;
}

interface Started {
  port: number;
  hits: { method: string; auth?: string; request: unknown }[];
  close: () => Promise<void>;
}

async function startServer(opts: { dir: string; reflection?: boolean; tls?: { key: Buffer; cert: Buffer } }): Promise<Started> {
  const def = protoLoader.loadSync(path.join(opts.dir, "greeter.proto"), { keepCase: true, longs: String, enums: String, defaults: false, oneofs: true, includeDirs: [opts.dir] });
  const pkg = grpc.loadPackageDefinition(def) as unknown as { demo: { v1: { Greeter: { service: grpc.ServiceDefinition }; Admin: { service: grpc.ServiceDefinition } } } };
  const hits: Started["hits"] = [];
  const server = new grpc.Server();
  const auth = (md: grpc.Metadata) => (md.get("authorization")[0] as string | undefined);
  server.addService(pkg.demo.v1.Greeter.service, {
    SayHello: (call: grpc.ServerUnaryCall<{ name?: string; big?: string }, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      hits.push({ method: "SayHello", auth: auth(call.metadata), request: call.request });
      if (call.request.name === "fail") return cb({ code: grpc.status.NOT_FOUND, details: "no such pérson" });
      cb(null, { message: `hello ${call.request.name ?? ""} ${call.request.big ?? ""}`.trim(), auth: auth(call.metadata) ?? "" });
    },
    Count: (call: grpc.ServerWritableStream<{ n?: number }, unknown>) => {
      hits.push({ method: "Count", auth: auth(call.metadata), request: call.request });
      const n = call.request.n ?? 0;
      let i = 0;
      const next = () => {
        if (call.cancelled) return;
        if (i >= n) return call.end();
        i++;
        call.write({ message: `#${i}` }, next);
      };
      next();
    },
    Many: (call: grpc.ServerReadableStream<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      call.on("data", () => {});
      call.on("end", () => cb(null, { message: "many" }));
    },
    SetGreeting: (call: grpc.ServerUnaryCall<{ name?: string }, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      hits.push({ method: "SetGreeting", auth: auth(call.metadata), request: call.request });
      cb(null, { message: "set" });
    },
  });
  server.addService(pkg.demo.v1.Admin.service, {
    Wipe: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      hits.push({ method: "Wipe", request: call.request });
      cb(null, { message: "wiped" });
    },
  });
  if (opts.reflection) new ReflectionService(def).addToServer(server);
  const creds = opts.tls ? grpc.ServerCredentials.createSsl(null, [{ private_key: opts.tls.key, cert_chain: opts.tls.cert }], false) : grpc.ServerCredentials.createInsecure();
  const port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0", creds, (err, p) => (err ? reject(err) : resolve(p))));
  return { port, hits, close: () => new Promise<void>((r) => server.tryShutdown(() => r())) };
}

async function connect(instance: { connect: (t: unknown) => Promise<void> }) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await instance.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

/** A gRPC tool as a run gets it: parsed from frontmatter, .proto read beside it, methods attached. */
function grpcApi(dir: string, extra: Record<string, unknown>): ApiSpec[] {
  const def = parseToolDef(
    { transport: "grpc", name: "greet", description: "Greetings.", headers: { authorization: "Bearer ${GREET_TOKEN}" }, ...extra },
    "greet",
    "Say hello politely.",
    graphqlFileReader(dir),
  );
  assert.equal(def?.kind, "http");
  return attachGrpc([(def as { spec: ApiSpec }).spec], typedToolName).specs;
}

test("target: host:port, a URL, a default port, plaintext; the base the egress grant reads", () => {
  assert.deepEqual(parseTarget("api.example.com:8443"), { host: "api.example.com", port: 8443, plaintext: false });
  assert.deepEqual(parseTarget("api.example.com"), { host: "api.example.com", port: 443, plaintext: false });
  assert.deepEqual(parseTarget("https://API.example.com:443/"), { host: "api.example.com", port: 443, plaintext: false });
  assert.deepEqual(parseTarget("http://localhost:50051"), { host: "localhost", port: 50051, plaintext: true });
  assert.deepEqual(parseTarget("dns:///svc.local:50051"), { host: "svc.local", port: 50051, plaintext: false });
  assert.deepEqual(parseTarget("[::1]:50051", true), { host: "::1", port: 50051, plaintext: true });
  assert.equal(parseTarget("api.example.com/path"), null);
  assert.equal(parseTarget("user@api.example.com"), null);
  assert.equal(parseTarget("ftp://x:1"), null);
  assert.equal(parseTarget("x:99999"), null);
  assert.equal(parseTarget(""), null);
  assert.equal(targetBase({ host: "api.example.com", port: 443, plaintext: false }), "https://api.example.com");
  assert.equal(targetBase({ host: "api.example.com", port: 8443, plaintext: false }), "https://api.example.com:8443");
  assert.equal(targetBase({ host: "::1", port: 80, plaintext: true }), "http://[::1]");
});

test("the tool file: .proto files and their imports read beside it, never outside; google/protobuf from the library", () => {
  const dir = protoDir();
  fs.writeFileSync(path.join(dir, "a.proto"), `syntax = "proto3"; package a; import "sub/b.proto"; service S { rpc M (b.B) returns (b.B); }`);
  fs.mkdirSync(path.join(dir, "sub"));
  fs.writeFileSync(path.join(dir, "sub", "b.proto"), `syntax = "proto3"; package b; message B { string x = 1; }`);
  const spec = grpcFromTool({ transport: "grpc", target: "x.example:443", proto: ["a.proto", "greeter.proto"] }, graphqlFileReader(dir))!;
  assert.deepEqual(spec.protos.map((p) => [p.from, !!p.text, p.error ?? ""]), [["a.proto", true, ""], ["greeter.proto", true, ""], ["sub/b.proto", true, ""]]);
  const out = grpcFromTool({ transport: "grpc", target: "x.example", proto: ["../etc/passwd.proto", "nope.proto", "x.txt"] }, graphqlFileReader(dir))!;
  assert.match(out.protos.find((p) => p.from === "../etc/passwd.proto")!.error!, /not a path outside its folder/);
  assert.match(out.protos.find((p) => p.from === "nope.proto")!.error!, /no such file/);
  assert.match(out.protos.find((p) => p.from === "proto entry 3")!.error!, /not a \.proto file/);
  // A symlink out of the folder is refused too.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-grpc-out-"));
  fs.writeFileSync(path.join(outside, "secret.proto"), PROTO);
  fs.symlinkSync(path.join(outside, "secret.proto"), path.join(dir, "link.proto"));
  const linked = grpcFromTool({ transport: "grpc", target: "x.example", proto: "link.proto" }, graphqlFileReader(dir))!;
  assert.ok(linked.protos[0].error, "a link out of the folder is not read");
  // The same rule over a deploy's files in memory.
  const files = [{ path: "tools/greet/tool.md", content: "" }, { path: "tools/greet/greeter.proto", content: PROTO }, { path: "tools/other.proto", content: PROTO }];
  const mem = grpcFromTool({ transport: "grpc", target: "x.example", proto: ["greeter.proto", "../other.proto"] }, graphqlListReader(files, "tools/greet/tool.md"))!;
  assert.ok(mem.protos[0].text);
  assert.match(mem.protos[1].error!, /outside its folder/);
});

test("resolve: unary and server-streaming methods become tools; client streaming is left out with a reason", () => {
  const dir = protoDir();
  const spec = grpcFromTool({ transport: "grpc", target: "x.example", proto: "greeter.proto" }, graphqlFileReader(dir))!;
  const { methods, problems, descriptor } = resolveGrpc(spec, (m) => `greet_${m}`);
  assert.deepEqual(methods.map((m) => [m.tool, m.path, m.serverStreaming, m.readOnly]), [
    ["greet_SayHello", "/demo.v1.Greeter/SayHello", false, true],
    ["greet_Count", "/demo.v1.Greeter/Count", true, false],
    ["greet_SetGreeting", "/demo.v1.Greeter/SetGreeting", false, false],
    ["greet_Wipe", "/demo.v1.Admin/Wipe", false, false],
  ]);
  assert.equal(methods[0].description, "Says hello to one person.");
  assert.ok(problems.some((p) => /demo\.v1\.Greeter\/Many streams its requests \(client streaming\)/.test(p)), problems.join("\n"));
  assert.ok(descriptor && JSON.stringify(descriptor).includes("HelloRequest"));
  // A broken file is a sentence, not a throw.
  const bad = resolveGrpc({ ...spec, protos: [{ from: "x.proto", text: "service {" }] });
  assert.equal(bad.methods.length, 0);
  assert.match(bad.problems[0], /^x\.proto: /);
});

test("the allowlist: services:/methods: name what is offered, present-but-empty offers nothing (fails closed)", () => {
  const dir = protoDir();
  const read = graphqlFileReader(dir);
  const names = (extra: Record<string, unknown>) =>
    resolveGrpc(grpcFromTool({ transport: "grpc", target: "x.example", proto: "greeter.proto", ...extra }, read)!).methods.map((m) => m.name);
  assert.deepEqual(names({ methods: ["Greeter/SayHello", "demo.v1.Greeter.Count"] }), ["SayHello", "Count"]);
  assert.deepEqual(names({ services: ["Admin"] }), ["Wipe"]);
  assert.deepEqual(names({ services: "demo.v1.Admin", methods: "SayHello" }), ["SayHello", "Wipe"]);
  assert.deepEqual(names({ methods: null }), [], "written but empty: nothing");
  assert.deepEqual(names({ methods: [] }), []);
  assert.deepEqual(names({ methods: ["Other/SayHello"] }), [], "another service's name does not reach it");
  assert.equal(methodAllowed({ listed: false, services: [], methods: [] }, "a.B", "C"), true);
  const typo = resolveGrpc(grpcFromTool({ transport: "grpc", target: "x.example", proto: "greeter.proto", methods: ["Greeter/SayHelo"] }, read)!);
  assert.ok(typo.problems.includes("methods: Greeter/SayHelo names no method"));
});

test("check: config/grpc-proto names what is wrong, on the line; the frontmatter schema takes the keys", () => {
  const dir = protoDir();
  const read = graphqlFileReader(dir);
  assert.deepEqual(grpcToolProblems({ transport: "grpc" }), ["transport: grpc needs target: — the server's host:port"]);
  assert.match(grpcToolProblems({ transport: "grpc", target: "a/b" })[0], /not a host:port/);
  assert.match(grpcToolProblems({ transport: "grpc", target: "a.example" })[0], /neither proto: nor reflection: true/);
  assert.deepEqual(grpcToolProblems({ transport: "grpc", target: "a.example", reflection: true }), []);
  assert.ok(grpcToolProblems({ transport: "grpc", target: "a.example", proto: "greeter.proto", methods: [] }, read).some((p) => /leaves no method/.test(p)));
  assert.ok(grpcToolProblems({ transport: "grpc", target: "a.example", proto: "missing.proto" }, read).some((p) => /missing\.proto: no such file/.test(p)));
  assert.ok(grpcToolProblems({ transport: "grpc", target: "a.example", proto: "greeter.proto", max_messages: 0 }, read).some((p) => /max_messages/.test(p)));

  const files = [
    { path: "tools/greet/tool.md", content: "---\ntransport: grpc\nname: greet\ntarget: api.example.com:443\nproto: [greeter.proto, gone.proto]\nmethods: [Greeter/SayHello]\n---\n" },
    { path: "tools/greet/greeter.proto", content: PROTO },
  ];
  const found = scanFiles(files).filter((f) => f.rule === "config/grpc-proto");
  assert.ok(found.some((f) => /gone\.proto: no such file/.test(f.message)), JSON.stringify(found));
  assert.equal(found[0].level, "warn");
  assert.equal(found[0].line, 5, "on the proto: line");
  // The keys and the transport are known to the schema; methods: under grpc takes Service/Method.
  const schema = frontmatterProblems("tool", { description: "Look up a record", transport: "grpc", name: "g", target: "a:1", proto: ["a.proto"], reflection: false, plaintext: false, services: ["S"], methods: ["S/M", "pkg.S.M"], max_messages: 10 }, () => null);
  assert.deepEqual(schema, []);
  assert.ok(frontmatterProblems("tool", { description: "Look up a record", transport: "http", methods: ["S/M"] }, () => null).length, "an HTTP tool's methods are still verbs");
});

test("the wire's pieces: frames, timeouts, percent-decoded messages, NO_PROXY", () => {
  assert.deepEqual([...frame(Buffer.from([1, 2]))], [0, 0, 0, 0, 2, 1, 2]);
  assert.equal(grpcTimeout(1500), "1500m");
  assert.equal(grpcTimeout(1e9), "1000000S");
  assert.equal(decodeGrpcMessage("no%20such%20p%C3%A9rson"), "no such pérson");
  assert.equal(decodeGrpcMessage("100%"), "100%");
  assert.equal(noProxyCovers("localhost,.svc,.cluster.local,10.0.0.5", "x.default.svc"), true);
  assert.equal(noProxyCovers("localhost,.svc", "api.example.com"), false);
  assert.equal(noProxyCovers("*", "a"), true);
  assert.equal(proxyFor({ HTTPS_PROXY: "http://u:p@proxy:3128", NO_PROXY: ".svc" }, "api.example.com"), "http://u:p@proxy:3128");
  assert.equal(proxyFor({ https_proxy: "http://u:p@proxy:3128", no_proxy: "api.example.com" }, "api.example.com"), null);
  assert.equal(proxyFor({}, "api.example.com"), null);
});

test("metadata: filled from live values; a name the proxy fills is never sent in clear or without a proxy", () => {
  assert.deepEqual(metadataFor({ Authorization: "Bearer ${T}" }, { T: "v" }, { proxy: false, plaintext: true }), { metadata: { authorization: "Bearer v" } });
  assert.deepEqual(metadataFor({ authorization: "Bearer ${T}" }, {}, { proxy: true, plaintext: false }), { metadata: { authorization: "Bearer ${T}" } });
  assert.match((metadataFor({ authorization: "Bearer ${T}" }, {}, { proxy: true, plaintext: true }) as { error: string }).error, /only over TLS/);
  assert.match((metadataFor({ authorization: "Bearer ${T}" }, {}, { proxy: false, plaintext: false }) as { error: string }).error, /egress proxy/);
  assert.match((metadataFor({ "grpc-timeout": "1" }, {}, { proxy: false, plaintext: false }) as { error: string }).error, /set by gRPC itself/);
  assert.match((metadataFor({ te: "x" }, {}, { proxy: false, plaintext: false }) as { error: string }).error, /set by gRPC itself/);
  assert.match((metadataFor({ "x-a": "a\r\nb" }, {}, { proxy: false, plaintext: false }) as { error: string }).error, /line break/);
});

test("built tools against a real server: unary with the secret as metadata, streaming to its cap, errors as gRPC status", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir });
  try {
    const apis = grpcApi(dir, { target: `http://127.0.0.1:${srv.port}`, proto: "greeter.proto", max_messages: 3, methods: ["Greeter/SayHello", "Greeter/Count", "Greeter/Many"] });
    const built = buildApiTools("t", apis, undefined, { env: { GREET_TOKEN: "sekrit" }, missing: [] });
    assert.deepEqual(built.toolNames, ["mcp__foldrun_apis__greet_SayHello", "mcp__foldrun_apis__greet_Count"]);
    assert.deepEqual(built.methods, { mcp__foldrun_apis__greet_SayHello: "GET", mcp__foldrun_apis__greet_Count: "POST" });
    assert.equal(built.owners.mcp__foldrun_apis__greet_SayHello, "greet", "limits: key is the tool's name");
    assert.match(built.promptLines[0], /2 methods, each its own tool; nothing else on this server is reachable/);
    assert.match(built.promptLines.join("\n"), /Say hello politely/, "the tool.md guide rides with it");

    const client = await connect(built.server!.instance as never);
    const listed = await client.listTools();
    const hello = listed.tools.find((t) => t.name === "greet_SayHello")!;
    const props = hello.inputSchema.properties as Record<string, unknown>;
    assert.deepEqual(Object.keys(props), ["name", "big", "mood", "tags", "at"]);
    assert.match(JSON.stringify(props.mood), /HAPPY/);
    assert.match(hello.description!, /Says hello to one person/);

    const r = await client.callTool({ name: "greet_SayHello", arguments: { name: "ana", big: "9007199254740993", mood: "HAPPY", at: "2026-12-03T00:00:00Z" } });
    assert.equal(r.isError, false, text(r));
    assert.match(text(r), /^gRPC OK — \/demo\.v1\.Greeter\/SayHello/);
    assert.match(text(r), /"message": "hello ana 9007199254740993"/, "an int64 past 2^53 arrives exact");
    assert.equal(srv.hits[0].auth, "Bearer sekrit");

    const s = await client.callTool({ name: "greet_Count", arguments: { n: 10 } });
    assert.equal(s.isError, false, text(s));
    assert.match(text(s), /3 messages, then stopped reading \(max_messages 3/);
    assert.match(text(s), /"#3"/);
    assert.doesNotMatch(text(s), /"#4"/);
    const all = await client.callTool({ name: "greet_Count", arguments: { n: 2 } });
    assert.match(text(all), /^gRPC OK[\s\S]*2 messages\n/);
    const none = await client.callTool({ name: "greet_Count", arguments: { n: 0 } });
    assert.match(text(none), /0 messages/);

    const nf = await client.callTool({ name: "greet_SayHello", arguments: { name: "fail" } });
    assert.equal(nf.isError, true);
    assert.match(text(nf), /gRPC NOT_FOUND \(5\) — \/demo\.v1\.Greeter\/SayHello: no such pérson/);

    const wrong = await client.callTool({ name: "greet_SayHello", arguments: { big: "not a number" } });
    assert.equal(wrong.isError, true);
    assert.match(text(wrong), /does not fit demo\.v1\.HelloRequest[\s\S]*nothing was sent/);
    assert.equal(srv.hits.filter((h) => h.method === "SayHello").length, 2, "the refused call never reached the server");
    assert.ok(built.drainLog().some((l) => /gRPC \/demo\.v1\.Greeter\/Count → OK \(3 messages, cut\)/.test(l)));
    await client.close();
  } finally {
    await srv.close();
  }
});

test("a list that resolves nothing gives no tools and says so (fails closed)", () => {
  const dir = protoDir();
  const apis = grpcApi(dir, { target: "http://127.0.0.1:1", proto: "greeter.proto", methods: ["Nope/Nothing"] });
  const built = buildApiTools("t", apis, undefined, { env: {}, missing: [] });
  assert.deepEqual(built.toolNames, []);
  assert.match(built.promptLines[0], /unavailable this run/);
  const { warnings } = attachGrpc([(parseToolDef({ transport: "grpc", name: "g", target: "a.example", proto: "greeter.proto", methods: [] }, "g", "", graphqlFileReader(dir)) as { spec: ApiSpec }).spec], typedToolName);
  assert.ok(warnings.includes("grpc g: no method resolved, so it has no tools this run"));
});

test("reflection: the server describes itself; the list holds; a method off it is refused unsent", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir, reflection: true });
  try {
    const apis = grpcApi(dir, { target: `http://127.0.0.1:${srv.port}`, reflection: true, services: ["Greeter"] });
    const built = buildApiTools("t", apis, undefined, { env: { GREET_TOKEN: "r" }, missing: [] });
    assert.deepEqual(built.toolNames, ["mcp__foldrun_apis__greet_methods", "mcp__foldrun_apis__greet_call"]);
    const client = await connect(built.server!.instance as never);
    const m = await client.callTool({ name: "greet_methods", arguments: {} });
    assert.equal(m.isError, false, text(m));
    assert.match(text(m), /Greeter\/SayHello — Says hello|Greeter\/SayHello/);
    assert.match(text(m), /Greeter\/Count \(server streaming\)/);
    assert.doesNotMatch(text(m), /Admin\/Wipe/, "a service off the list is not offered");
    assert.match(text(m), /Many streams its requests/);
    const c = await client.callTool({ name: "greet_call", arguments: { method: "Greeter/SayHello", request: { name: "bo" } } });
    assert.equal(c.isError, false, text(c));
    assert.match(text(c), /"message": "hello bo"/);
    const off = await client.callTool({ name: "greet_call", arguments: { method: "Admin/Wipe", request: {} } });
    assert.equal(off.isError, true);
    assert.match(text(off), /not one of the methods this tool may call/);
    assert.equal(srv.hits.filter((h) => h.method === "Wipe").length, 0);
    await client.close();
  } finally {
    await srv.close();
  }
});

test("reflection on a server without it: UNIMPLEMENTED, said plainly", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir });
  try {
    const built = buildApiTools("t", grpcApi(dir, { target: `http://127.0.0.1:${srv.port}`, reflection: true }), undefined, { env: { GREET_TOKEN: "r" }, missing: [] });
    const client = await connect(built.server!.instance as never);
    const m = await client.callTool({ name: "greet_methods", arguments: {} });
    assert.equal(m.isError, true);
    assert.match(text(m), /reflection is not offered by this server/);
    await client.close();
  } finally {
    await srv.close();
  }
});

function selfSigned(): { key: Buffer; cert: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-grpc-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem"), "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-days", "1"], { stdio: "ignore" });
  return { key: fs.readFileSync(path.join(dir, "k.pem")), cert: fs.readFileSync(path.join(dir, "c.pem")) };
}

/** A CONNECT proxy that wants `foldrun:<token>` and records what it was asked. */
async function startProxy(token: string): Promise<{ url: string; asked: string[]; close: () => Promise<void> }> {
  const asked: string[] = [];
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on("connect", (req, socket, head) => {
    asked.push(String(req.url));
    const want = `Basic ${Buffer.from(`foldrun:${token}`).toString("base64")}`;
    if (req.headers["proxy-authorization"] !== want) {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\ncontent-type: text/plain\r\n\r\nthe proxy wants its lease");
      return;
    }
    const [host, port] = String(req.url).split(":");
    if (host === "refused.example") {
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nrefused.example is not on this step's network: list");
      return;
    }
    const up = net.connect(Number(port), host === "localhost" ? "127.0.0.1" : host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return { url: `http://foldrun:${token}@127.0.0.1:${port}`, asked, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

test("TLS with ALPN h2 through an HTTP CONNECT proxy, its credential sent; a refusal is the proxy's own sentence", async () => {
  const dir = protoDir();
  const pair = selfSigned();
  const srv = await startServer({ dir, tls: pair });
  const proxy = await startProxy("lease-token-0123456789abcdef");
  try {
    const { encodeRequest, decodeAnswer, rootOf } = await import("../src/grpc-tools.ts");
    const spec = grpcFromTool({ transport: "grpc", target: `localhost:${srv.port}`, proto: "greeter.proto" }, graphqlFileReader(dir))!;
    const { descriptor } = resolveGrpc(spec);
    const root = rootOf(descriptor!);
    const enc = encodeRequest(root.lookupType("demo.v1.HelloRequest"), { name: "tls" });
    assert.ok("bytes" in enc);
    const got = await grpcCall(spec.target, { proxy: proxy.url, ca: pair.cert.toString() }, {
      path: "/demo.v1.Greeter/SayHello", requests: [enc.bytes], metadata: { authorization: "Bearer t" }, timeoutMs: 10_000, maxMessages: 1,
    });
    assert.equal(got.code, 0, got.message);
    assert.deepEqual(decodeAnswer(root.lookupType("demo.v1.HelloReply"), got.messages[0]), { message: "hello tls", auth: "Bearer t" });
    assert.deepEqual(proxy.asked, [`localhost:${srv.port}`]);

    const untrusted = await grpcCall(spec.target, { proxy: proxy.url }, { path: "/demo.v1.Greeter/SayHello", requests: [enc.bytes], metadata: {}, timeoutMs: 10_000, maxMessages: 1 });
    assert.equal(untrusted.code, 14);
    assert.equal(untrusted.unsent, true, "a certificate the client does not trust: nothing sent");

    const badLease = await grpcCall(spec.target, { proxy: proxy.url.replace("lease-token", "wrong-token") }, { path: "/x/y", requests: [], metadata: {}, timeoutMs: 5000, maxMessages: 1 });
    assert.match(badLease.message, /egress proxy refused localhost:\d+: the proxy wants its lease/);
    await assert.rejects(tunnel(proxy.url, "refused.example", 443, 5000), /refused\.example is not on this step's network: list/);
  } finally {
    await proxy.close();
    await srv.close();
  }
});

test("a deadline cancels the call; a server that is not gRPC is said to be one", async () => {
  // Accepts h2c and never answers.
  const http2 = await import("node:http2");
  const silent = http2.createServer();
  silent.on("stream", () => {});
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
  const notGrpc = http2.createServer();
  notGrpc.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "text/html" });
    stream.end("<html>");
  });
  await new Promise<void>((r) => notGrpc.listen(0, "127.0.0.1", () => r()));
  try {
    const t0 = Date.now();
    const got = await grpcCall({ host: "127.0.0.1", port: (silent.address() as { port: number }).port, plaintext: true }, { proxy: null }, { path: "/a/b", requests: [Buffer.alloc(0)], metadata: {}, timeoutMs: 400, maxMessages: 1 });
    assert.equal(got.code, 4);
    assert.ok(Date.now() - t0 < 3000);
    const html = await grpcCall({ host: "127.0.0.1", port: (notGrpc.address() as { port: number }).port, plaintext: true }, { proxy: null }, { path: "/a/b", requests: [Buffer.alloc(0)], metadata: {}, timeoutMs: 2000, maxMessages: 1 });
    assert.equal(html.code, 2);
    assert.match(html.message, /text\/html, not application\/grpc/);
    const closed = await grpcCall({ host: "127.0.0.1", port: 1, plaintext: true }, { proxy: null }, { path: "/a/b", requests: [], metadata: {}, timeoutMs: 2000, maxMessages: 1 });
    assert.equal(closed.code, 14);
    assert.equal(closed.unsent, true);
  } finally {
    silent.close();
    notGrpc.close();
  }
});

// ---- the Test button ------------------------------------------------------

function withWorkspace(files: Record<string, string>, run: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-grpc-test-"));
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

const grpcFile = (target: string, extra = "") =>
  `---\ntransport: grpc\nname: greet\ndescription: t\ntarget: ${target}\nheaders:\n  authorization: Bearer \${GREET_TOKEN}\n${extra}---\n`;

test("tool test: no operation checks health (UNIMPLEMENTED still speaks gRPC); a read runs; a write never does; the key is masked", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir });
  try {
    await withWorkspace({ "tools/greet/tool.md": grpcFile(`http://127.0.0.1:${srv.port}`, "proto: [greeter.proto]\n"), "tools/greet/greeter.proto": PROTO }, async () => {
      const { setSecret } = await import("../src/secrets.ts");
      setSecret("acme", "GREET_TOKEN", "grpc-test-value-not-a-key");
      const def = workspaceTools("acme", "desk").greet!;
      const plain = await testTool("acme", "desk", def);
      assert.equal(plain.ok, true, plain.summary);
      assert.equal(plain.transport, "http");
      assert.match(plain.summary, /answers gRPC \(no health service: UNIMPLEMENTED\); 4 methods from its \.proto files/);
      assert.match(plain.detail, /Greeter\/SayHello \(read\)/);

      const read = await testTool("acme", "desk", def, { operation: "Greeter/SayHello", args: { name: "ana", big: "7" } });
      assert.equal(read.ok, true, read.summary);
      assert.match(read.summary, /\/demo\.v1\.Greeter\/SayHello → OK/);
      assert.match(read.detail, /"message": "hello ana 7"/);
      assert.doesNotMatch(read.detail, /grpc-test-value-not-a-key/, "an echoed key is masked");
      assert.equal(srv.hits.at(-1)!.auth, "Bearer grpc-test-value-not-a-key");

      const before = srv.hits.length;
      const write = await testTool("acme", "desk", def, { operation: "SetGreeting", args: { name: "x" } });
      assert.equal(write.ok, false);
      assert.match(write.summary, /not marked a read/);
      const typo = await testTool("acme", "desk", def, { operation: "Nope" });
      assert.match(typo.summary, /no method "Nope"/);
      const nf = await testTool("acme", "desk", def, { operation: "SayHello", args: { name: "fail" } });
      assert.equal(nf.ok, false);
      assert.match(nf.summary, /NOT_FOUND: no such pérson/);
      assert.equal(srv.hits.length, before + 1, "only the read reached the server");
    });
  } finally {
    await srv.close();
  }
});

test("tool test: reflection lists what a run may call; a bound secret is never sent to plaintext or another site", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir, reflection: true });
  try {
    await withWorkspace({ "tools/greet/tool.md": grpcFile(`http://127.0.0.1:${srv.port}`, "reflection: true\nservices: [Greeter]\n") }, async () => {
      const { setSecret, setSecretSites } = await import("../src/secrets.ts");
      setSecret("acme", "GREET_TOKEN", "grpc-test-value-not-a-key");
      const def = workspaceTools("acme", "desk").greet!;
      const r = await testTool("acme", "desk", def);
      assert.equal(r.ok, true, r.summary);
      assert.match(r.summary, /reflection → 3 methods a run may call/);
      assert.match(r.detail, /left out: .*Many streams its requests/);

      setSecretSites("acme", "GREET_TOKEN", ["127.0.0.1"]);
      const hits = srv.hits.length;
      const clear = await testTool("acme", "desk", def);
      assert.equal(clear.ok, false);
      assert.match(clear.summary, /go only over TLS — this target is plaintext; not sent/);
      setSecretSites("acme", "GREET_TOKEN", ["api.example.com"]);
      const off = await testTool("acme", "desk", def);
      assert.match(off.summary, /bound to other sites than 127\.0\.0\.1 — not sent/);
      assert.equal(srv.hits.length, hits, "nothing was sent");
    });
  } finally {
    await srv.close();
  }
});

// ---- Codex round 1 (FOL-680) ----------------------------------------------

test("the allowlist reads an entry exactly: Service/Method/extra names nothing", () => {
  const spec = { listed: true, services: [], methods: ["Greeter/SayHello/extra"] };
  assert.equal(methodAllowed(spec, "demo.v1.Greeter", "SayHello"), false);
  assert.equal(methodAllowed({ ...spec, methods: ["Greeter/SayHello"] }, "demo.v1.Greeter", "SayHello"), true);
});

test("metadata: a stored recipe is never sent as text", () => {
  const got = metadataFor({ authorization: "Bearer ${CERT}" }, { CERT: "@client-cert {\"cert\":\"x\",\"key\":\"y\"}" }, { proxy: false, plaintext: false });
  assert.match((got as { error: string }).error, /stored recipe/);
});

test("an answer that does not decode is a failure, not a value", () => {
  const { methods, descriptor } = resolveGrpc(grpcFromTool({ transport: "grpc", target: "a:1", proto: "greeter.proto" }, graphqlFileReader(protoDir()))!);
  const out = rootOf(descriptor ?? {}).lookupType(methods.find((m) => m.name === "SayHello")!.output);
  assert.throws(() => decodeAnswer(out, Buffer.from([0x0a, 0xff, 0xff, 0xff])), UndecodableAnswer);
});

test("unary: a second message is an error, and the server's status after the message is read; an HTTP 404 is not the server's UNIMPLEMENTED", async () => {
  const http2 = await import("node:http2");
  const srv = http2.createServer();
  srv.on("stream", (stream, headers) => {
    if (headers[":path"] === "/two") {
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.write(frame(Buffer.from("a")));
      stream.end(frame(Buffer.from("b")));
    } else if (headers[":path"] === "/late") {
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "13", "grpc-message": "late" }));
      stream.end(frame(Buffer.from("a")));
    } else {
      stream.respond({ ":status": 404, "content-type": "text/html" });
      stream.end("<html>not found</html>");
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const target = { host: "127.0.0.1", port: (srv.address() as { port: number }).port, plaintext: true };
  try {
    const call = (p: string) => grpcCall(target, { proxy: null }, { path: p, requests: [Buffer.alloc(0)], metadata: {}, timeoutMs: 2000, maxMessages: 1, unary: true });
    const two = await call("/two");
    assert.equal(two.code, 13);
    assert.match(two.message, /more than one message/);
    const late = await call("/late");
    assert.equal(late.code, 13, "the status in the trailers after the one message is the call's");
    assert.equal(late.message, "late");
    assert.equal(late.fromServer, true);
    const nf = await call("/nope");
    assert.equal(nf.code, 12);
    assert.notEqual(nf.fromServer, true, "mapped from HTTP 404, not said by a gRPC server");
  } finally {
    srv.close();
  }
});

test("the route and the metadata are not the tool environment's: a declared HTTPS_PROXY neither routes nor fills", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir });
  try {
    const apis = grpcApi(dir, { target: `http://127.0.0.1:${srv.port}`, proto: "greeter.proto", headers: { authorization: "Bearer ${HTTPS_PROXY}" } });
    const built = buildApiTools("t", apis, undefined, { env: { HTTPS_PROXY: "http://user:lease-secret@proxy.invalid:3128" }, missing: [] });
    const client = await connect(built.server!.instance as never);
    const r = await client.callTool({ name: "greet_SayHello", arguments: { name: "ana" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /HTTPS_PROXY is filled only/, "left as a name, which only a proxy fills");
    assert.doesNotMatch(text(r), /lease-secret/);
    assert.equal(srv.hits.length, 0, "nothing reached the server, and no proxy was dialled");
    await client.close();
  } finally {
    await srv.close();
  }
});

test("a test run calls reads only: a method not marked a read is not called", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir });
  const saved = process.env.FOLDRUN_TEST_MODE;
  process.env.FOLDRUN_TEST_MODE = "1";
  try {
    const apis = grpcApi(dir, { target: `http://127.0.0.1:${srv.port}`, proto: "greeter.proto" });
    const built = buildApiTools("t", apis, undefined, { env: { GREET_TOKEN: "v" }, missing: [] });
    const client = await connect(built.server!.instance as never);
    const w = await client.callTool({ name: "greet_SetGreeting", arguments: { name: "x" } });
    assert.equal(w.isError, true);
    assert.match(text(w), /test run[\s\S]*not marked a read/);
    const r = await client.callTool({ name: "greet_SayHello", arguments: { name: "007" } });
    assert.equal(r.isError, false, text(r));
    assert.deepEqual(srv.hits.map((h) => h.method), ["SayHello"]);
    await client.close();
  } finally {
    if (saved === undefined) delete process.env.FOLDRUN_TEST_MODE;
    else process.env.FOLDRUN_TEST_MODE = saved;
    await srv.close();
  }
});

test("tool test: a string field keeps its text; an HTML 404 does not pass as a gRPC server", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir });
  const http2 = await import("node:http2");
  const web = http2.createServer();
  web.on("stream", (stream) => {
    stream.respond({ ":status": 404, "content-type": "text/html" });
    stream.end("<html>not found</html>");
  });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", () => r()));
  try {
    await withWorkspace({
      "tools/greet/tool.md": grpcFile(`http://127.0.0.1:${srv.port}`, "proto: [greeter.proto]\n"),
      "tools/greet/greeter.proto": PROTO,
      "tools/site/tool.md": grpcFile(`http://127.0.0.1:${(web.address() as { port: number }).port}`, "proto: [greeter.proto]\n").replace("name: greet", "name: site"),
      "tools/site/greeter.proto": PROTO,
    }, async () => {
      const { setSecret } = await import("../src/secrets.ts");
      setSecret("acme", "GREET_TOKEN", "v");
      const tools = workspaceTools("acme", "desk");
      const read = await testTool("acme", "desk", tools.greet!, { operation: "demo.v1.Greeter/SayHello", args: { name: "007", big: "9007199254740993" } });
      assert.equal(read.ok, true, read.summary);
      assert.match(read.detail, /"message": "hello 007 9007199254740993"/, "text stays text, an int64 exact");
      const page = await testTool("acme", "desk", tools.site!);
      assert.equal(page.ok, false, page.summary);
    });
  } finally {
    await srv.close();
    web.close();
  }
});

// ---- Codex round 2 (FOL-680) ----------------------------------------------

test("tool names never clash: A/Get, B/Get and C/A_Get each get their own", () => {
  const proto = `syntax = "proto3"; package p; message M {}
service A { rpc Get (M) returns (M); } service B { rpc Get (M) returns (M); } service C { rpc A_Get (M) returns (M); }`;
  const spec = grpcFromTool({ transport: "grpc", target: "a:1", proto: ["x.proto"] }, (rel) => (rel === "x.proto" ? { text: proto } : { error: "no" }))!;
  const { methods } = resolveGrpc(spec);
  const names = methods.map((m) => m.tool);
  assert.equal(new Set(names).size, names.length, names.join(", "));
  assert.equal(methods.length, 3);
});

test("a .proto that does not resolve as a whole offers nothing, and says why", () => {
  const proto = `syntax = "proto3"; package p; message M {} message Orphan { Missing x = 1; }
service S { rpc Get (M) returns (M); }`;
  const spec = grpcFromTool({ transport: "grpc", target: "a:1", proto: ["x.proto"] }, (rel) => (rel === "x.proto" ? { text: proto } : { error: "no" }))!;
  const { methods, problems } = resolveGrpc(spec);
  assert.equal(methods.length, 0);
  assert.ok(problems.some((p) => /do not resolve as a whole/.test(p)), problems.join("\n"));
});

test("the wire: an undefined compression flag, grpc-web, and a header status with data but no trailers all fail", async () => {
  const http2 = await import("node:http2");
  const srv = http2.createServer();
  srv.on("stream", (stream, headers) => {
    const p = headers[":path"];
    if (p === "/flag") {
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      const f = frame(Buffer.from("a"));
      f.writeUInt8(2, 0);
      stream.end(f);
    } else if (p === "/web") {
      stream.respond({ ":status": 200, "content-type": "application/grpc-web+proto", "grpc-status": "0" }, { endStream: true });
    } else {
      stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "0" });
      stream.end(frame(Buffer.from("a")));
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const target = { host: "127.0.0.1", port: (srv.address() as { port: number }).port, plaintext: true };
  try {
    const call = (p: string) => grpcCall(target, { proxy: null }, { path: p, requests: [Buffer.alloc(0)], metadata: {}, timeoutMs: 2000, maxMessages: 1, unary: true });
    assert.equal((await call("/flag")).code, 13);
    const web = await call("/web");
    assert.notEqual(web.fromServer, true, "grpc-web is not gRPC");
    assert.notEqual(web.code, 0, "and is not an OK");
    const noTrailers = await call("/early");
    assert.equal(noTrailers.code, 13);
    assert.match(noTrailers.message, /no grpc-status in its trailers/);
  } finally {
    srv.close();
  }
});

test("a sandbox's route: through its forward proxy, never around it by NO_PROXY", () => {
  const target = { host: "api.svc", port: 443, plaintext: false };
  const env = { FOLDRUN_EGRESS: "http://egress", HTTPS_PROXY: "http://lease@proxy:3128", NO_PROXY: ".svc" };
  assert.match((dialerFor(env, target, false) as { error: string }).error, /NO_PROXY/);
  assert.deepEqual(dialerFor({ ...env, NO_PROXY: "" }, target, false), { proxy: "http://lease@proxy:3128" });
});

test("in a run container the step's own model key never fills a tool's metadata; a declared one does", async () => {
  const dir = protoDir();
  const srv = await startServer({ dir });
  try {
    const apis = grpcApi(dir, { target: `http://127.0.0.1:${srv.port}`, proto: "greeter.proto", headers: { authorization: "Bearer ${ANTHROPIC_API_KEY}" } });
    const run = async (env: Record<string, string>) => {
      const built = buildApiTools("", apis, undefined, { env, missing: [] });
      const client = await connect(built.server!.instance as never);
      const r = await client.callTool({ name: "greet_SayHello", arguments: { name: "a" } });
      await client.close();
      return r;
    };
    const runtime = await run({ FOLDRUN_RUN_ID: "r1", ANTHROPIC_API_KEY: "the-step-model-key" });
    assert.equal(runtime.isError, true);
    assert.doesNotMatch(text(runtime), /the-step-model-key/);
    assert.equal(srv.hits.length, 0);
    const declared = await run({ FOLDRUN_RUN_ID: "r1", ANTHROPIC_API_KEY: "declared-value", FOLDRUN_DECLARED_ANTHROPIC_API_KEY: "declared-value" });
    assert.equal(declared.isError, false, text(declared));
    assert.equal(srv.hits[0]!.auth, "Bearer declared-value");
  } finally {
    await srv.close();
  }
});

// ---- Codex round 3 (FOL-680) ----------------------------------------------

test("a unary trailers-only OK with no message fails; a proxy that hangs up before CONNECT's answer is said at once", async () => {
  const http2 = await import("node:http2");
  const srv = http2.createServer();
  srv.on("stream", (stream) => stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "0" }, { endStream: true }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const hangup = net.createServer((s) => s.once("data", () => s.end()));
  await new Promise<void>((r) => hangup.listen(0, "127.0.0.1", () => r()));
  try {
    const got = await grpcCall({ host: "127.0.0.1", port: (srv.address() as { port: number }).port, plaintext: true }, { proxy: null }, { path: "/a/b", requests: [Buffer.alloc(0)], metadata: {}, timeoutMs: 2000, maxMessages: 1, unary: true });
    assert.equal(got.code, 13);
    const t0 = Date.now();
    await assert.rejects(tunnel(`http://127.0.0.1:${(hangup.address() as { port: number }).port}`, "x.example", 443, 5000), /closed the connection before it opened a tunnel/);
    assert.ok(Date.now() - t0 < 2000, "not left to the deadline");
  } finally {
    srv.close();
    hangup.close();
  }
});

test("a .proto that does not parse offers nothing; a well-known type as the whole request is left out", () => {
  const broken = `syntax = "proto3"; package p; message M {} service S { rpc Get (M) returns (M); } !!!`;
  const one = resolveGrpc(grpcFromTool({ transport: "grpc", target: "a:1", proto: ["x.proto"] }, () => ({ text: broken }))!);
  assert.equal(one.methods.length, 0);
  assert.ok(one.problems.some((p) => /does not parse/.test(p)), one.problems.join("\n"));
  const wk = `syntax = "proto3"; package p; import "google/protobuf/timestamp.proto"; import "google/protobuf/empty.proto"; message M {}
service S { rpc At (google.protobuf.Timestamp) returns (M); rpc Ping (google.protobuf.Empty) returns (M); }`;
  const two = resolveGrpc(grpcFromTool({ transport: "grpc", target: "a:1", proto: ["x.proto"] }, () => ({ text: wk }))!);
  assert.deepEqual(two.methods.map((m) => m.name), ["Ping"]);
  assert.ok(two.problems.some((p) => /At takes google\.protobuf\.Timestamp as its whole request/.test(p)), two.problems.join("\n"));
});

test("two gRPC tools whose names meet are not registered twice", () => {
  const p1 = `syntax = "proto3"; package a; message M {} service S { rpc admin_list (M) returns (M); }`;
  const p2 = `syntax = "proto3"; package b; message M {} service S { rpc list (M) returns (M); }`;
  const mk = (name: string, proto: string) => {
    const def = parseToolDef({ transport: "grpc", name, description: "d", target: "a.example:443", proto: "x.proto" }, name, "", () => ({ text: proto }));
    return (def as { spec: ApiSpec }).spec;
  };
  const apis = attachGrpc([mk("crm", p1), mk("crm_admin", p2)], typedToolName).specs;
  const built = buildApiTools("", apis, undefined, { env: {}, missing: [] });
  assert.deepEqual(built.toolNames, ["mcp__foldrun_apis__crm_admin_list"]);
  assert.equal(built.owners.mcp__foldrun_apis__crm_admin_list, "crm");
  assert.match(built.promptLines.join("\n"), /crm_admin\*\* — not offered/);
});

// ---- Codex round 4 (FOL-680) ----------------------------------------------

test("proto: naming only built-in files is not a request for reflection; adjacent imports are both read", () => {
  const only = grpcFromTool({ transport: "grpc", target: "a:1", proto: "google/protobuf/empty.proto", reflection: true }, () => ({ text: "" }))!;
  assert.ok(only.protos.some((d) => d.error), "a problem, not an empty list");
  assert.equal(resolveGrpc(only).methods.length, 0);
  const files: Record<string, string> = {
    "x.proto": `syntax = "proto3"; package p; import "a.proto";import "missing.proto"; service S { rpc Get (A) returns (A); }`,
    "a.proto": `syntax = "proto3"; package p; message A {}`,
  };
  const spec = grpcFromTool({ transport: "grpc", target: "a:1", proto: "x.proto" }, (rel) => (rel in files ? { text: files[rel]! } : { error: `${rel}: not found` }))!;
  assert.ok(spec.protos.some((d) => d.from === "missing.proto" && d.error));
  assert.equal(resolveGrpc(spec).methods.length, 0);
});

test("a google.protobuf.* message that is an ordinary object is offered", () => {
  const p = `syntax = "proto3"; package google.protobuf.compiler; message Req { string x = 1; } service S { rpc Gen (Req) returns (Req); }`;
  const got = resolveGrpc(grpcFromTool({ transport: "grpc", target: "a:1", proto: "x.proto" }, () => ({ text: p }))!);
  assert.deepEqual(got.methods.map((m) => m.name), ["Gen"]);
});

test("a rate-bucket turn given up at its deadline takes no token", async () => {
  const { TokenBucket } = await import("../src/api-tools.ts");
  const b = new TokenBucket(1, 1 / 3600);
  await b.take();
  await assert.rejects(b.take(Date.now() + 50));
  // the next caller is not held behind a spent token: still one per hour, so it also gives up at its own deadline, quickly
  const t0 = Date.now();
  await assert.rejects(b.take(Date.now() + 50));
  assert.ok(Date.now() - t0 < 1000);
});

// ---- Codex round 5 (FOL-680) ----------------------------------------------

test("proto: [] is a problem, not reflection; NO_PROXY reads IPv6; a queued bucket caller gives up on time", async () => {
  const empty = grpcFromTool({ transport: "grpc", target: "a:1", proto: [], reflection: true }, () => ({ text: "" }))!;
  assert.ok(empty.protos.some((d) => d.error && /is empty/.test(d.error)));
  assert.equal(noProxyCovers("[::1]", "::1"), true);
  assert.equal(noProxyCovers("[::1]:443", "[::1]"), true);
  assert.equal(noProxyCovers("::1", "::1"), true);
  assert.equal(noProxyCovers("::1", "::2"), false);
  const { TokenBucket } = await import("../src/api-tools.ts");
  const b = new TokenBucket(1, 5); // one token, back in 200 ms
  await b.take();
  const first = b.take(); // waits ~200 ms for a refill
  // Which one ends first, not a clock: a busy machine stretches both.
  const ended: string[] = [];
  await Promise.all([
    first.then(() => ended.push("refill")),
    assert.rejects(b.take(Date.now() + 25)).then(() => ended.push("gave up")),
  ]);
  assert.deepEqual(ended, ["gave up", "refill"]);
});

// ---- Codex round 6 (FOL-680) ----------------------------------------------

test("import option: read and checked, its services never offered; a quoted look-alike is not an import", () => {
  const files: Record<string, string> = {
    "main.proto": `edition = "2024"; package app; import option "opts.proto"; option java_package = " import option 'fake.proto';"; message M {} service Main { rpc Get (M) returns (M); }`,
    "opts.proto": `syntax = "proto3"; package lib; message T {} service Support { rpc Test (T) returns (T); }`,
  };
  const read = (rel: string) => (rel in files ? { text: files[rel]! } : { error: `${rel}: not found` });
  const spec = grpcFromTool({ transport: "grpc", target: "a:1", proto: "main.proto" }, read)!;
  assert.deepEqual(spec.protos.map((d) => [d.from, !!d.optionOnly, !!d.error]), [["main.proto", false, false], ["opts.proto", true, false]]);
  const got = resolveGrpc(spec);
  assert.ok(!got.methods.some((m) => m.service === "lib.Support"), JSON.stringify(got.methods.map((m) => m.service)));
});

test("two methods flattening to one tool name: nothing is offered; IPv6 NO_PROXY in any spelling; empty proto: checked", () => {
  const p = `syntax = "proto3"; package a.b; message M {} service S { rpc Get (M) returns (M); }`;
  const q = `syntax = "proto3"; package a_b; message M {} service S { rpc Get (M) returns (M); }`;
  const files: Record<string, string> = { "p.proto": p, "q.proto": q };
  const got = resolveGrpc(grpcFromTool({ transport: "grpc", target: "a:1", proto: ["p.proto", "q.proto"] }, (rel) => ({ text: files[rel]! }))!);
  assert.equal(got.methods.length, 0);
  assert.equal(noProxyCovers("[0:0:0:0:0:0:0:1]", "::1"), true);
  assert.ok(grpcToolProblems({ transport: "grpc", target: "a:1", proto: null, reflection: true }).length > 0);
});

// ---- Codex round 7 (FOL-680) ----------------------------------------------

test("a file reached by import option and also ordinarily keeps its ordinary imports offered; adjacent strings join", () => {
  const files: Record<string, string> = {
    "main.proto": `edition = "2024"; package app; import option "sha" "red.proto"; import "bridge.proto"; message M {} service Main { rpc Get (M) returns (M); }`,
    "bridge.proto": `syntax = "proto3"; package app; import "shared.proto";`,
    "shared.proto": `syntax = "proto3"; package app; import "leaf.proto";`,
    "leaf.proto": `syntax = "proto3"; package app; message L {} service Leaf { rpc Ping (L) returns (L); }`,
  };
  const spec = grpcFromTool({ transport: "grpc", target: "a:1", proto: "main.proto" }, (rel) => (rel in files ? { text: files[rel]! } : { error: `${rel}: not found` }))!;
  assert.ok(!spec.protos.some((d) => d.error), JSON.stringify(spec.protos.map((d) => [d.from, d.error])));
  assert.ok(spec.protos.every((d) => !d.optionOnly));
  const got = resolveGrpc(spec);
  assert.deepEqual(got.methods.map((m) => m.name).sort(), ["Get", "Ping"]);
});

test("a partial message then a failing status: the status is the outcome", async () => {
  const http2 = await import("node:http2");
  const srv = http2.createServer();
  srv.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "14", "grpc-message": "egress%3A%20gone" }));
    stream.end(Buffer.from([0, 0, 0, 0, 10, 1, 2]));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  try {
    const got = await grpcCall({ host: "127.0.0.1", port: (srv.address() as { port: number }).port, plaintext: true }, { proxy: null }, { path: "/a/b", requests: [Buffer.alloc(0)], metadata: {}, timeoutMs: 30 * 24 * 3600 * 1000, maxMessages: 1, unary: true });
    assert.equal(got.code, 14);
    assert.match(got.message, /gone/);
  } finally {
    srv.close();
  }
});


test("a WebSocket tool whose send or read name a gRPC tool already has is left out whole (rebase onto FOL-681)", () => {
  const proto = `syntax = "proto3"; package p; message M {} service S { rpc send (M) returns (M); }`;
  const g = (parseToolDef({ transport: "grpc", name: "feed", description: "d", target: "a.example:443", proto: "x.proto" }, "feed", "", () => ({ text: proto })) as { spec: ApiSpec }).spec;
  const w = (parseToolDef({ transport: "websocket", name: "feed", description: "d", url: "wss://a.example/s" }, "feed", "") as { spec: ApiSpec }).spec;
  const apis = attachGrpc([g, w], typedToolName).specs;
  const built = buildApiTools("", apis, undefined, { env: {}, missing: [] });
  assert.deepEqual(built.toolNames, ["mcp__foldrun_apis__feed_send"]);
  assert.match(built.promptLines.join("\n"), /feed\*\* — not offered/);
  for (const c of built.closers ?? []) void c();
});
