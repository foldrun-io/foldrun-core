// The Test button for a gRPC tool (FOL-680), beside tool-test.ts's other
// transports. It calls the target from here (the web tier on a platform,
// through its guarded connection) with the tool file's metadata and the
// account's secrets, every secret the tool was sent masked in what comes back.
//
//   no operation  the server's own services by reflection, when the tool
//                 says `reflection: true`; else the standard health check
//                 (grpc.health.v1.Health/Check). UNIMPLEMENTED still proves
//                 the endpoint speaks gRPC and took the credentials.
//   operation     one method, and only one the .proto marks a read
//                 (`idempotency_level = NO_SIDE_EFFECTS`): a test never
//                 changes something.

import { resolveSecrets, secretSites, isRecipeValue } from "./secrets.ts";
import { siteCovers } from "./network.ts";
import { secretsUsedByApi } from "./api-tools.ts";
import type { ApiSpec } from "./store.ts";
import {
  dialerFor, decodeAnswer, encodeRequest, methodsOfRoot, protobufLib, reflectRoot, resolveGrpc, rootOf,
  type GrpcMethod, type GrpcSpec,
} from "./grpc-tools.ts";
import { codeName, grpcCall, metadataProblem, type CallResult } from "./grpc-wire.ts";
import type { ToolTestInput, ToolTestResult } from "./tool-test.ts";
import type * as Protobuf from "protobufjs";

const TIMEOUT_MS = 15_000;
const MAX_DETAIL = 4000;
const clip = (s: string) => (s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}\n… truncated` : s);

const HEALTH = `syntax = "proto3";
package grpc.health.v1;
message HealthCheckRequest { string service = 1; }
message HealthCheckResponse {
  enum ServingStatus { UNKNOWN = 0; SERVING = 1; NOT_SERVING = 2; SERVICE_UNKNOWN = 3; }
  ServingStatus status = 1;
}
`;

/** An argument as the button gives it (a string), read as its field wants:
 *  text stays text for a string, bytes or 64-bit field (an int64's decimal
 *  is kept exact as ProtoJSON's string), and is read as JSON for a number,
 *  a bool, a list, a map or a message. An unknown name is passed as it is,
 *  for the encoder to refuse. */
function argValue(type: Protobuf.Type, name: string, v: string): unknown {
  const field = type.fields[name] ?? type.fieldsArray.find((f) => f.name === name);
  const textual = field && !field.repeated && !field.map && ["string", "bytes", "int64", "uint64", "sint64", "fixed64", "sfixed64"].includes(field.type);
  if (textual) return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

export async function testGrpc(
  tenant: string,
  workspace: string,
  api: ApiSpec & { grpc: GrpcSpec },
  input: ToolTestInput,
  helpers: {
    liveSecrets: (env: Record<string, string>, ctx: { tenant: string; workspace?: string }) => Promise<{ env: Record<string, string> } | { error: string }>;
    scrubber: (env: Record<string, string>, names: readonly string[]) => (text: string) => string;
  },
): Promise<Omit<ToolTestResult, "ms">> {
  const transport = "http" as const;
  const grpc = api.grpc;
  const needed = secretsUsedByApi(api);
  const { env: stored, missing } = resolveSecrets(tenant, needed, workspace);
  const fail = (summary: string, detail = ""): Omit<ToolTestResult, "ms"> => ({ ok: false, transport, missingSecrets: missing, summary, detail });
  const live = await helpers.liveSecrets(stored, { tenant, workspace });
  if ("error" in live) return fail("a secret could not be refreshed", helpers.scrubber(stored, needed)(live.error));
  const env = live.env;
  const host = grpc.target.host;

  // A bound secret goes only to its sites, and only over TLS — here as in a
  // run, where the egress proxy is the only party that fills it.
  const bound = secretSites(tenant, needed, workspace);
  const offSite = Object.entries(bound).filter(([, sites]) => !sites.some((site) => siteCovers(site, host))).map(([n]) => n);
  if (offSite.length) {
    return fail(
      `${offSite.join(", ")} ${offSite.length === 1 ? "is" : "are"} bound to other sites than ${host} — not sent`,
      offSite.map((n) => `${n}: ${bound[n].join(", ")}`).join("\n"),
    );
  }
  if (grpc.target.plaintext && Object.keys(bound).length) {
    return fail(`${Object.keys(bound).join(", ")} ${Object.keys(bound).length === 1 ? "is" : "are"} bound to sites and go only over TLS — this target is plaintext; not sent`);
  }
  const scrub = helpers.scrubber(env, needed);

  const metadata: Record<string, string> = {};
  for (const [k, raw] of Object.entries(api.headers)) {
    const name = k.toLowerCase();
    const recipe = [...raw.matchAll(/\$\{([A-Z0-9_]+)\}/g)].map((x) => x[1]!).find((n) => typeof env[n] === "string" && isRecipeValue(env[n]!));
    if (recipe) return fail(`metadata ${name}: ${recipe} is a stored recipe (a client certificate or token config), not a value to send — not sent`);
    const value = raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_, n: string) => env[n] ?? "");
    const problem = metadataProblem(name, value);
    if (problem) return fail(scrub(problem));
    metadata[name] = value;
  }
  const dial = dialerFor(process.env, grpc.target, Object.keys(bound).length > 0);
  if ("error" in dial) return fail(dial.error);
  const where = `${host}:${grpc.target.port}`;
  const call = (path: string, request: Buffer, maxMessages: number, timeoutMs = TIMEOUT_MS, unary = false): Promise<CallResult> =>
    grpcCall(grpc.target, dial, { path, requests: [request], metadata, timeoutMs: Math.min(timeoutMs, TIMEOUT_MS, (api.timeout ?? 60) * 1000), maxMessages, ...(unary ? { unary: true } : {}) });
  const withMissing = (s: string) => (missing.length ? `${s}, but sent without ${missing.join(", ")}` : s);
  const statusLine = (path: string, got: CallResult) =>
    `${path} → ${codeName(got.code)}${got.message ? `: ${got.message}` : ""}`;

  // The methods a run would get: from the .proto files, or from the server.
  let root: Protobuf.Root | null = null;
  let methods: GrpcMethod[] = [];
  let notes: string[] = [];
  if (grpc.protos.length) {
    const resolved = resolveGrpc(grpc, (m) => m);
    methods = resolved.methods;
    notes = resolved.problems;
    if (!methods.length) return fail(grpc.listed ? "its services:/methods: list resolves no method, so a run gets no tools from it" : "its .proto files hold no method a run can call", notes.join("\n"));
    root = rootOf(resolved.descriptor ?? {});
  } else if (grpc.reflection) {
    try {
      // One deadline for the whole discovery: the tool's timeout, or the
      // test's own, whichever is shorter.
      const got = await reflectRoot(call, grpc, Math.min(TIMEOUT_MS, (api.timeout ?? 60) * 1000));
      if ("error" in got) return fail(scrub(withMissing(got.error)));
      root = got.root;
      const picked = methodsOfRoot(root, grpc, (m) => m, { typed: false });
      methods = picked.methods;
      notes = picked.problems;
    } catch (err) {
      return fail(scrub(err instanceof Error ? err.message : String(err)));
    }
  } else {
    return fail("neither proto: nor reflection: true — the tool has no methods to test");
  }
  const listed = methods.map((m) => `${m.service}/${m.name}${m.readOnly ? " (read)" : ""}${m.serverStreaming ? " (server streaming)" : ""}`).join("\n");

  if (!input.operation) {
    if (!grpc.protos.length) {
      // Reflection answered: the server is reachable, speaks gRPC and took
      // the credentials.
      return {
        ok: methods.length > 0 && missing.length === 0,
        transport,
        missingSecrets: missing,
        summary: scrub(withMissing(methods.length ? `reflection → ${methods.length} method${methods.length === 1 ? "" : "s"} a run may call` : "reflection → no method the services:/methods: list takes")),
        detail: clip(scrub([listed, ...notes.map((n) => `left out: ${n}`)].filter(Boolean).join("\n"))),
      };
    }
    try {
      const P = protobufLib();
      const health = P.parse(HEALTH, { keepCase: true }).root;
      const Req = health.lookupType("grpc.health.v1.HealthCheckRequest");
      const Res = health.lookupType("grpc.health.v1.HealthCheckResponse");
      const path = "/grpc.health.v1.Health/Check";
      const got = await call(path, Buffer.from(Req.encode(Req.create({})).finish()), 1, TIMEOUT_MS, true);
      const status = got.code === 0 && got.messages[0] ? String((decodeAnswer(Res, got.messages[0]) as { status?: string }).status ?? "UNKNOWN") : null;
      // UNIMPLEMENTED (or NOT_FOUND): no health service, but a gRPC server
      // that took the call — only when the status is the server's own, never
      // one mapped from an HTTP 404 page.
      const speaks = got.code === 0 || (got.fromServer === true && (got.code === 12 || got.code === 5));
      const ok = speaks && (status === null || status === "SERVING") && missing.length === 0;
      const said = got.code === 0 ? `health → ${status}` : got.code === 12 && got.fromServer ? `${where} answers gRPC (no health service: UNIMPLEMENTED)` : statusLine(path, got);
      return {
        ok,
        transport,
        missingSecrets: missing,
        summary: scrub(withMissing(`${said}; ${methods.length} method${methods.length === 1 ? "" : "s"} from its .proto files`)),
        detail: clip(scrub([listed, ...notes.map((n) => `left out: ${n}`)].join("\n"))),
      };
    } catch (err) {
      return fail(scrub(err instanceof Error ? err.message : String(err)));
    }
  }

  const want = input.operation.replace(/^\//, "");
  // The full name first (what the dashboard sends); a shorter one only when
  // it names one method — never the first of two in different packages.
  const exact = methods.filter((x) => `${x.service}/${x.name}` === want);
  const short = exact.length ? exact : methods.filter((x) => x.name === want || `${x.service.split(".").pop()}/${x.name}` === want || x.tool === want);
  if (short.length > 1) return fail(`"${input.operation}" names ${short.length} methods — give it as package.Service/Method`, `methods:\n${short.map((x) => `${x.service}/${x.name}`).join("\n")}`);
  const m = short[0];
  if (!m) return fail(`no method "${input.operation}" in this tool`, `methods:\n${listed}`);
  if (!m.readOnly) {
    return fail(
      `${m.name} is not marked a read (idempotency_level = NO_SIDE_EFFECTS in its .proto), and a test never calls one that might change something`,
      `methods:\n${listed}`,
    );
  }
  const json: Record<string, unknown> = {};
  const inType = root!.lookupType(m.input);
  for (const [k, v] of Object.entries(input.args ?? {})) json[k] = argValue(inType, k, v);
  const enc = encodeRequest(inType, json);
  if ("error" in enc) return fail(`the arguments do not fit ${m.input}: ${enc.error}`, `methods:\n${listed}`);
  try {
    const got = await call(m.path, enc.bytes, m.serverStreaming ? Math.min(grpc.maxMessages, 10) : 1, TIMEOUT_MS, !m.serverStreaming);
    const out = root!.lookupType(m.output);
    const answers = got.messages.map((b) => decodeAnswer(out, b));
    return {
      ok: got.code === 0 && missing.length === 0,
      transport,
      missingSecrets: missing,
      summary: scrub(withMissing(statusLine(m.path, got) + (m.serverStreaming ? ` (${answers.length} message${answers.length === 1 ? "" : "s"}${got.truncated ? ", more not read" : ""})` : ""))),
      detail: clip(scrub(answers.length ? JSON.stringify(m.serverStreaming ? answers : answers[0], null, 2) : "")),
    };
  } catch (err) {
    return fail(scrub(err instanceof Error ? err.message : String(err)));
  }
}
