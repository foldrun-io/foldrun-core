// FOL-121: no account content in a platform log line. The writer's rules,
// then the proof that matters — a process inside the boundary that tries
// every way to print a marker, watched from outside through the raw bytes
// of its stdout and stderr.
//
//   node --test tests/ops-log.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { opsLine, errorFields, errorClass, stackFrames, ERROR_CLASSES, FIELDS, withOpsReason, opsBoundaryInstalled } from "../src/ops-log.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
// All capitals and digits: the shape of a code and of an id, so every
// shape check is exercised rather than dodged by a lower-case letter.
const MARKER = "CANARYQ121ZZ";

test("a model call's line keeps the ids that find it: ours, the provider's and the caller's trace (FOL-506, FOL-510)", () => {
  const ids = { requestId: "req_fr_e0YJ_u87KaN_7LaW", upstreamId: "req_011CSHoEeqs5C35K2UUqR7Fy", traceId: "0af7651916cd43dd8448eb211c80319c" };
  assert.deepEqual(opsLine("info", "gateway.call", ids), { ops: 1, level: "info", event: "gateway.call", ...ids });
});

test("a field holds only its shape; a sentence, a URL, a path, an email address does not fit and is dropped by count", () => {
  const line = opsLine("info", "scheduler.queued", {
    tenant: "acme",
    workspace: "sales-desk",
    runId: "run-mh2k9x-ab12",
    count: 3,
    ms: 12.5,
    retrying: true,
    flow: "write the report about Q3",
    agent: "https://example.com/x",
    eval: "/data/tenants/acme",
    tool: "ana@example.com",
    prompt: "hello",
    errorClass: "disk_full",
    reason: "Because It Said So",
  });
  assert.deepEqual(line, {
    ops: 1, level: "info", event: "scheduler.queued",
    tenant: "acme", workspace: "sales-desk", runId: "run-mh2k9x-ab12", count: 3, ms: 12.5, retrying: true, errorClass: "disk_full",
    dropped: 6,
  });
  assert.equal(opsLine("info", "not an event").event, "invalid_event");
  assert.equal(opsLine("info", "x".repeat(65)).event, "invalid_event");
  assert.equal(opsLine("error", "x", { errorClass: "made_up" }).errorClass, undefined);
  assert.equal(opsLine("error", "x", { count: Number.NaN }).count, undefined);
});

test("an error gives its class, its class name, a known code, its status and frames of our real files — never its message", () => {
  const err = Object.assign(new Error(`could not parse: ${MARKER}`), { code: "ECONNREFUSED", syscall: "connect", status: 503 });
  const f = errorFields(err);
  assert.equal(f.errorClass, "network_error");
  assert.equal(f.errorName, "Error");
  assert.equal(f.code, "ECONNREFUSED");
  assert.equal(f.syscall, "connect");
  assert.equal(f.status, 503);
  assert.ok(Array.isArray(f.frames) && f.frames.some((x) => x.startsWith("ops-log.test.ts:")), `frames: ${JSON.stringify(f.frames)}`);
  assert.doesNotMatch(JSON.stringify(opsLine("error", "x", f)), new RegExp(MARKER));

  // A settable name and code are not taken at their word.
  class ModelKeyError extends Error {}
  const named = Object.assign(new ModelKeyError("x"), { name: MARKER, code: MARKER });
  const nf = errorFields(named);
  assert.equal(nf.errorName, "ModelKeyError", "the class's name, not the settable `name`");
  assert.equal(nf.code, undefined, "an upper-case word is not a code");
  assert.equal(errorFields(Object.assign(new Error("x"), { code: "23505" })).code, "23505", "a SQLSTATE is");
  assert.equal(errorFields(Object.assign(new Error("x"), { code: "ERR_INVALID_ARG_TYPE" })).code, "ERR_INVALID_ARG_TYPE");

  // A forged stack names files that are not there: no frame is kept.
  assert.deepEqual(stackFrames(`Error: x\n    at ${MARKER} (/app/foldrun-core/src/${MARKER}.ts:1:1)\n    at /tmp/acme/hooks/run.mjs:3:1`), []);
  // A reason our own code attached, when it is a word.
  assert.equal(errorFields(withOpsReason(new Error("needs FOLDRUN_EGRESS_URL"), "no_egress_url")).reason, "no_egress_url");
  // A getter that throws does not take the log down.
  const nasty = new Proxy({}, { get() { throw new Error("boom"); } });
  assert.equal(errorFields(nasty).errorClass, "platform_error");
});

test("the classes: a small closed set, chosen from codes and status, not prose", () => {
  assert.deepEqual([...ERROR_CLASSES], ["policy_denied", "timeout", "oom", "disk_full", "model_error", "network_error", "user_code_error", "not_found", "cancelled", "platform_error"]);
  const c = (props: Record<string, unknown>, message = "x") => errorClass(Object.assign(new Error(message), props));
  assert.equal(c({ code: "ENOSPC" }), "disk_full");
  assert.equal(c({ code: "ETIMEDOUT" }), "timeout");
  assert.equal(c({ name: "AbortError" }), "cancelled");
  assert.equal(c({ code: "ENOTFOUND" }), "network_error");
  assert.equal(c({ code: "ENOENT" }), "not_found");
  assert.equal(c({ status: 403 }), "policy_denied");
  assert.equal(c({ name: "BillingRefusal", status: 402, code: "credits_empty" }), "policy_denied", "a billing refusal");
  assert.equal(c({}, "container OOMKilled"), "oom");
  assert.equal(c({}, "Claude Code process exited with code 1"), "model_error");
  assert.equal(c({ errorClass: "user_code_error" }), "user_code_error", "our own code may say");
  assert.equal(c({}), "platform_error");
  assert.equal(FIELDS.errorClass, "class");
});

test("outside a hosted process there is no boundary, and this test process is outside", () => {
  assert.equal(opsBoundaryInstalled(), false);
});

function runChild(mode: string, env: Record<string, string> = {}): Promise<{ code: number | null; out: Buffer; err: Buffer }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", path.join(here, "ops-canary-child.ts")], {
      env: { ...process.env, CANARY_MARKER: MARKER, CANARY_MODE: mode, NODE_ENV: "production", FOLDRUN_LOG_MODE: "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    c.stdout.on("data", (d: Buffer) => out.push(d));
    c.stderr.on("data", (d: Buffer) => err.push(d));
    c.on("close", (code) => resolve({ code, out: Buffer.concat(out), err: Buffer.concat(err) }));
  });
}

const lines = (b: Buffer) => b.toString("utf8").split("\n").filter(Boolean);

test("inside the boundary, no way of printing gets the marker onto stdout or stderr — and every line is one the writer made", async () => {
  const { code, out, err } = await runChild("all");
  const all = Buffer.concat([out, err]).toString("utf8");
  assert.equal(code, 0, all.slice(0, 2000));
  assert.ok(!all.toLowerCase().includes(MARKER.toLowerCase()), `the marker reached the streams:\n${all.slice(0, 4000)}`);
  // Every byte is a line the writer built: JSON, ops: 1, known fields only.
  const parsed = [...lines(out), ...lines(err)].map((l) => JSON.parse(l) as Record<string, unknown>);
  for (const p of parsed) {
    assert.equal(p.ops, 1);
    for (const k of Object.keys(p)) assert.ok(["ops", "level", "event", "dropped"].includes(k) || k in FIELDS, `unknown field ${k}`);
  }
  const events = parsed.map((p) => p.event);
  // The raw calls arrived as what they are, with where they were made.
  assert.ok(events.filter((e) => e === "console").length >= 6, events.join(" "));
  assert.ok(events.includes("stream.raw"));
  assert.ok(parsed.some((p) => p.event === "console" && typeof p.at === "string" && /^ops-canary-child\.ts:\d+$/.test(p.at as string)), "a raw call says where it was made");
  const threw = parsed.find((p) => p.event === "console" && p.errorName === "CanaryFailure");
  assert.ok(threw, "a raw call handed an Error keeps its class name");
  assert.deepEqual(threw!.frames, [], "the forged stack's frames are not kept");
  const fields = parsed.find((p) => p.event === "canary.fields")!;
  assert.equal(fields.tenant, "acme");
  assert.equal(fields.count, 3);
  assert.equal(fields.dropped, 8);
  const fol107 = parsed.find((p) => p.event === "model.process_failed")!;
  assert.equal(fol107.errorClass, "model_error");
  assert.equal(fol107.where, "judge");
  assert.ok(events.includes("canary.done"), "the process got to the end");
});

test("a second copy of the module (a bundler's) writes through the boundary the first installed — never as a bare console line", async () => {
  const { code, out, err } = await runChild("second-copy");
  const all = Buffer.concat([out, err]).toString("utf8");
  assert.equal(code, 0, all);
  const parsed = [...lines(out), ...lines(err)].map((l) => JSON.parse(l) as Record<string, unknown>);
  const line = parsed.find((p) => p.event === "canary.second_copy");
  assert.ok(line, all);
  assert.equal(line!.tenant, "acme");
  assert.equal(line!.reason, "key_revoked");
  assert.ok(!parsed.some((p) => p.event === "console"), "no line turned into a bare console event");
});

for (const mode of ["rejection", "throw"]) {
  test(`inside the boundary, an uncaught ${mode} exits 1 and says only its class`, async () => {
    const { code, out, err } = await runChild(mode);
    const all = Buffer.concat([out, err]).toString("utf8");
    assert.equal(code, 1, all);
    assert.ok(!all.toLowerCase().includes(MARKER.toLowerCase()), all);
    const p = lines(err).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(p.some((l) => l.event === (mode === "throw" ? "process.uncaught_exception" : "process.unhandled_rejection") && l.errorName === "CanaryFailure"), all);
  });
}

test("FOLDRUN_LOG_MODE=raw keeps a process out of the boundary — the marker then prints, which is why manifests may not set it", async () => {
  const { out, err } = await runChild("all", { FOLDRUN_LOG_MODE: "raw" });
  assert.ok(Buffer.concat([out, err]).toString("utf8").includes(MARKER));
});

test("our files are recognised from where the module is, whatever the checkout's folder is called (dot-folder, worktree, CI workspace)", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-log-root-"));
  try {
    for (const name of [".prepush-foldrun-core-abc123-42", "checkout", "work tree"]) {
      const src = path.join(root, name, "src");
      fs.mkdirSync(src, { recursive: true });
      fs.copyFileSync(path.join(here, "..", "src", "ops-log.ts"), path.join(src, "ops-log.ts"));
      fs.writeFileSync(path.join(src, "thrower.ts"), 'export function boom(): Error { return new Error("x"); }\n');
      const log = await import(path.join(src, "ops-log.ts"));
      const thrower = await import(path.join(src, "thrower.ts"));
      const frames = log.stackFrames(thrower.boom().stack) as string[];
      assert.ok(frames.some((f) => f.startsWith("thrower.ts:")), `${name}: ${JSON.stringify(frames)}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("who asked: a member id, a key id, a request id and the surface fit; an email never does (D239 phase 1)", () => {
  const line = opsLine("warn", "auth.refused", { surface: "login", reason: "bad_password", tenant: "acme", user: "u_7Hk2", key: "k_91ab", requestId: "r-0f3a9c", status: 401 });
  assert.deepEqual(
    { surface: line.surface, user: line.user, key: line.key, requestId: line.requestId, dropped: line.dropped },
    { surface: "login", user: "u_7Hk2", key: "k_91ab", requestId: "r-0f3a9c", dropped: undefined },
  );
  // An email in any of them is dropped whole, never logged.
  const leak = opsLine("warn", "auth.refused", { user: "ana@example.com", key: "ana@example.com", requestId: "a b", surface: "Login Page" });
  assert.equal(leak.user, undefined);
  assert.equal(leak.key, undefined);
  assert.equal(leak.requestId, undefined);
  assert.equal(leak.surface, undefined);
  assert.equal(leak.dropped, 4);
});

test("the gateway's request shape fits whole: client and version, counts, flags — a free-text client or a word for a number does not (19 Nov 2026)", () => {
  const line = opsLine("info", "gateway.not_claude_code", { tenant: "acme", key: "k1", client: "Claude", clientVersion: "1.3.0", answered: true, model: "claude-haiku-5-5", maxTokens: 1, messages: 1, tools: 0, streaming: false, json: true, bytes: 120 });
  assert.equal(line.dropped, undefined, JSON.stringify(line));
  assert.deepEqual(
    { client: line.client, clientVersion: line.clientVersion, answered: line.answered, maxTokens: line.maxTokens, messages: line.messages, tools: line.tools, streaming: line.streaming, json: line.json },
    { client: "Claude", clientVersion: "1.3.0", answered: true, maxTokens: 1, messages: 1, tools: 0, streaming: false, json: true },
  );
  assert.equal(FIELDS.stream, "word", "stream stays the word it was (stdout, stderr)");
  const bad = opsLine("info", "gateway.not_claude_code", { client: "Claude/1.3.0", clientVersion: "1.3.0 (Electron; macOS)", answered: "yes", maxTokens: "4000", messages: [] as unknown as string, streaming: "true", json: 1 as unknown as boolean });
  for (const k of ["client", "clientVersion", "answered", "maxTokens", "messages", "streaming", "json"]) assert.equal(bad[k], undefined, k);
  assert.equal(bad.dropped, 7);
});

test("a gateway call's country is two lower-case letters and its size is a number; a name, a code or a header's raw text does not fit (26 Nov 2026)", () => {
  const line = opsLine("info", "gateway.call_end", { country: "ir", reqBytes: 2048, bytes: 9000, ms: 61000, outcome: "client_closed", phase: "stream" });
  assert.deepEqual([line.country, line.reqBytes, line.outcome, line.phase], ["ir", 2048, "client_closed", "stream"]);
  const bad = opsLine("info", "gateway.call_end", { country: "IR", reqBytes: "840" as unknown as number });
  for (const c of ["IR", "iran", "i", "t1", "xx1", "ir ", "ir,de", "::1"]) assert.equal(opsLine("info", "gateway.call_end", { country: c }).country, c === "ir" ? "ir" : undefined, c);
  assert.equal(bad.country, undefined);
  assert.equal(bad.reqBytes, undefined);
  assert.equal(bad.dropped, 2);
});

test("a wrapped error (drizzle's \"Failed query\") still gives the driver's SQLSTATE, syscall and class from its cause — never a message", () => {
  const driver = Object.assign(new Error("secret text"), { code: "08P01" });
  const wrapped = new Error("Failed query: select 1 params: x", { cause: driver });
  const f = errorFields(wrapped);
  assert.equal(f.code, "08P01");
  const reset = new Error("w", { cause: Object.assign(new Error("r"), { code: "ECONNRESET", syscall: "read" }) });
  assert.equal(errorFields(reset).syscall, "read");
  assert.equal(errorClass(reset), "network_error");
  const loop: Error & { cause?: unknown } = new Error("a");
  loop.cause = loop;
  assert.equal(errorClass(loop), "platform_error", "a cause that points at itself ends");
  assert.equal(opsLine("error", "x.y", { idle: 2, waiting: 5 }).waiting, 5);
});

test("errorFields of null, undefined or a plain value is NotAnError (the cause chain skips them)", () => {
  for (const v of [null, undefined, "x", 5]) {
    const f = errorFields(v);
    assert.equal(f.errorName, "NotAnError", String(v));
    assert.equal(f.errorClass, "platform_error", String(v));
    assert.equal(f.code, undefined);
  }
});

test("an API request line carries the route pattern and the method; a raw path, a query or a lower-case method does not fit (FOL-760)", () => {
  const line = opsLine("info", "api.request", { route: "/v1/projects/{workspace}/runs/{id}", method: "GET", status: 403, ms: 12, tenant: "acme" });
  assert.deepEqual([line.route, line.method, line.status, line.ms, line.tenant], ["/v1/projects/{workspace}/runs/{id}", "GET", 403, 12, "acme"]);
  assert.equal(opsLine("info", "api.request", { route: "unmatched" }).route, "unmatched");
  for (const r of ["v1/x", "unmatched2", "Unmatched", "/v1/x?key=1", "/v1/a b", "/v1/م", "https://x/v1", "/" + "a".repeat(130)]) assert.equal(opsLine("info", "api.request", { route: r }).route, undefined, r);
  // An unmatched request's shape (22 Dec 2026) is held to the same form: words and `{x}`, no query, no raw text.
  assert.equal(opsLine("info", "api.request", { route: "unmatched", shape: "/v1/hooks/{x}/main/..." }).shape, "/v1/hooks/{x}/main/...");
  for (const r of ["/v1/x?token=1", "/v1/a b", "/" + "a".repeat(130)]) assert.equal(opsLine("info", "api.request", { shape: r }).shape, undefined, r);
  for (const m of ["get", "GET ", "GETTTTTT", "G"]) assert.equal(opsLine("info", "api.request", { method: m }).method, undefined, m);
});

test("a CLI sign-in's line carries a keyed reference and two flags — never a sentence or an email (15 Dec 2026)", () => {
  const line = opsLine("info", "cli.login.viewed", { signin: "3f9a0c1d2e4b5a67", signedIn: true, sameNetwork: false, country: "ir" });
  assert.equal(line.signin, "3f9a0c1d2e4b5a67");
  assert.equal(line.signedIn, true);
  assert.equal(line.sameNetwork, false);
  assert.equal(line.dropped, undefined);
  // Only a sixteen-hex reference fits `signin`: never the code, the polling secret or a machine's name (Codex).
  for (const secret of ["XC3A-ATGE", "XC3AATGE", "a".repeat(48), "0123456789abcdef0", "DESKTOP-NIKA", "3F9A0C1D2E4B5A67"]) {
    const bad = opsLine("info", "cli.login.start", { signin: secret });
    assert.equal(bad.signin, undefined, secret);
    assert.equal(bad.dropped, 1);
  }
  assert.equal(opsLine("info", "cli.login.start", { hostname: "DESKTOP-NIKA" }).dropped, 1, "a machine's name is not a log field");
});
