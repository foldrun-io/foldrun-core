// gRPC as a tool (`transport: grpc`, FOL-680).
//
//   ---
//   transport: grpc
//   name: billing
//   target: billing.example.com:443        # host:port; 443 when no port
//   proto: [billing.proto]                 # beside the tool file; or reflection: true
//   headers:                               # metadata, ${SECRET} as an HTTP tool's
//     authorization: Bearer ${BILLING_TOKEN}
//   methods: [Invoices/GetInvoice]         # or services: — absent: every method
//   ---
//
// A gRPC tool is an API with one endpoint, so, like a GraphQL tool, it rides
// the ApiSpec the `apis:` path uses: the same `${SECRET}` resolution, the same
// egress grant for the target's host, the same `rate:`, `timeout:` and
// `limits:` key (the tool's name), the same crossing into a run container as
// plain JSON. What differs is the wire (grpc-wire.ts, HTTP/2) and this file:
//
//   grpcFromTool    — the tool file's own fields; its .proto files and the
//                     files they import read from beside it
//   resolveGrpc     — pure: the .proto files parsed, one method per typed
//                     tool, the allowlist applied (fails closed), with a
//                     sentence for anything left out
//   attachGrpc      — resolveGrpc for a list of ApiSpecs, host-side
//   grpcTools       — the tools a step gets: a typed tool per method, or,
//                     with `reflection: true` and no .proto, `<tool>_methods`
//                     and `<tool>_call` that ask the server what it offers
//
// Unary and server-streaming methods are offered (a stream is collected up
// to `max_messages`); client and bidirectional streaming are not, in this
// slice. Requests and answers are ProtoJSON (protobufjs's protojson).
//
// protobufjs is loaded on first use (createRequire), never at import, and the
// wire only when a call is made: a process that holds no gRPC tool pays for
// neither.

import { createRequire } from "node:module";
import type * as Protobuf from "protobufjs";
import type net from "node:net";
import { codeName, grpcCall, metadataProblem, proxyFor, MAX_CALL_BYTES, type GrpcTarget, type CallResult } from "./grpc-wire.ts";
import { platform, guardsUntrustedUrls } from "./platform.ts";
import { isRecipeValue } from "./secrets.ts";
import { siteCovers } from "./network.ts";
import { EGRESS_ENV } from "./egress.ts";
import { TEST_MODE_ENV } from "./test-mode.ts";
import { isModelEnvName } from "./model-credential.ts";
import { toolSort } from "./tool-sort.ts";

export type { GrpcTarget } from "./grpc-wire.ts";

/** A .proto file as the tool file gave it, or one an import named. */
export interface GrpcDocument {
  from: string;
  text?: string;
  error?: string;
  /** Reached only by Edition 2024's `import option`: checked to parse, but
   *  its services are never offered (Codex r6). */
  optionOnly?: boolean;
}

/** One method a typed tool calls. Plain JSON: it crosses into the run
 *  container as a value. */
export interface GrpcMethod {
  /** Fully qualified: `billing.v1.Invoices`. */
  service: string;
  name: string;
  /** `/billing.v1.Invoices/GetInvoice`. */
  path: string;
  /** Fully qualified message types. */
  input: string;
  output: string;
  serverStreaming: boolean;
  /** The .proto marks it `idempotency_level = NO_SIDE_EFFECTS`: a read. */
  readOnly: boolean;
  /** Its comment in the .proto, or "". */
  description: string;
  /** The tool's name for it: `<tool>_<Method>`, the service added when two
   *  methods share a name. Set by resolveGrpc. */
  tool: string;
}

export interface GrpcSpec {
  target: GrpcTarget;
  /** The .proto files, and every file they import (read beside the tool). */
  protos: GrpcDocument[];
  /** Ask the server (gRPC server reflection) when there is no .proto. */
  reflection: boolean;
  /** `services:` or `methods:` was written (even empty): only those. It
   *  fails closed, like an `openapi:` allowlist. */
  listed: boolean;
  services: string[];
  methods: string[];
  /** A server stream is read up to this many messages. */
  maxMessages: number;
  /** Filled by attachGrpc before the step is assembled. */
  resolved?: GrpcMethod[];
  /** The parsed .proto files as protobufjs JSON, for the run container. */
  descriptor?: Record<string, unknown>;
  problems?: string[];
}

/** The most methods one tool turns into tools (as GraphQL's and openapi's cap). */
export const MAX_GRPC_METHODS = 60;
/** The most .proto files one tool reads, imports included. */
export const MAX_PROTO_FILES = 50;
/** A server stream's default and ceiling, in messages. */
export const DEFAULT_MAX_MESSAGES = 100;
export const MAX_MAX_MESSAGES = 1000;
/** A call's deadline when the tool file sets no `timeout:`. */
export const DEFAULT_GRPC_TIMEOUT_S = 60;
/** The most services a reflection read describes. */
const MAX_REFLECTED_SERVICES = 30;
const fmtBudget = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${Number((ms / 1000).toFixed(1))}s`);

/** Well-known types whose ProtoJSON is not an object of their fields. */
const SPECIAL_JSON = new Set([
  "google.protobuf.Any", "google.protobuf.Timestamp", "google.protobuf.Duration", "google.protobuf.FieldMask",
  "google.protobuf.Struct", "google.protobuf.Value", "google.protobuf.ListValue", "google.protobuf.NullValue",
  "google.protobuf.DoubleValue", "google.protobuf.FloatValue", "google.protobuf.Int64Value", "google.protobuf.UInt64Value",
  "google.protobuf.Int32Value", "google.protobuf.UInt32Value", "google.protobuf.BoolValue", "google.protobuf.StringValue", "google.protobuf.BytesValue",
]);

/** Reflection as a whole: one deadline for every exchange, and the most its
 *  descriptors may be together (bytes, files), so one discovery is bounded. */
const REFLECTION_DEADLINE_MS = 60_000;
const MAX_REFLECTED_BYTES = 16 * 1024 * 1024;
const MAX_REFLECTED_FILES = 200;

const req = createRequire(import.meta.url);
type ProtoJson = { fromJson(type: Protobuf.Type, json: unknown): Protobuf.Message; toJson(type: Protobuf.Type, message: Protobuf.Message): unknown };
type DescriptorExt = { FileDescriptorProto: { decode(b: Uint8Array): unknown } };
let lib: typeof Protobuf | null = null;
/** protobufjs, loaded the first time a gRPC tool needs it. */
export function protobufLib(): typeof Protobuf {
  lib ??= req("protobufjs") as typeof Protobuf;
  return lib;
}
const protojson = (): ProtoJson => req("protobufjs/ext/protojson.js") as ProtoJson;
const descriptorExt = (): DescriptorExt => req("protobufjs/ext/descriptor.js") as DescriptorExt;

/** Is this tool file's frontmatter a gRPC tool (target:, proto: or
 *  reflection:, or an old `transport: grpc`)? Read by toolSort. */
export function isGrpcTool(data: Record<string, unknown>): boolean {
  return toolSort(data)?.protocol === "grpc";
}

/** A string in `proto:` that names a file. */
export function isProtoFileRef(s: string): boolean {
  return /^[^\s{}()"']+\.proto$/i.test(s.trim());
}

/**
 * `target:` read: `host:port`, `host` (port 443), `https://host[:port]`,
 * `http://host:port` (plaintext), `dns:///host:port`, `[v6]:port`. Null when
 * it does not read as one host and port.
 */
export function parseTarget(raw: unknown, plaintext = false): GrpcTarget | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let s = raw.trim().replace(/^dns:\/\/\/?/i, "");
  let clear = plaintext;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s);
  if (scheme) {
    const p = scheme[1]!.toLowerCase();
    if (p === "http") clear = true;
    else if (p !== "https" && p !== "grpcs" && p !== "grpc") return null;
    if (p === "grpc") clear = true;
    s = s.slice(scheme[0].length);
  }
  s = s.replace(/\/+$/, "");
  if (!s || /[/?#@\s]/.test(s)) return null;
  const m = /^(\[[0-9a-f:.]+\]|[^:]+)(?::(\d{1,5}))?$/i.exec(s);
  if (!m) return null;
  const host = m[1]!.replace(/^\[|\]$/g, "").toLowerCase();
  const port = m[2] ? Number(m[2]) : clear ? 80 : 443;
  if (!host || port < 1 || port > 65535) return null;
  if (!/^[a-z0-9.-]+$/.test(host) && !host.includes(":")) return null;
  return { host, port, plaintext: clear };
}

/** The base URL a gRPC target stands for in an ApiSpec: the scheme, the host
 *  and a port only when it is not the scheme's own — what hostOf turns into
 *  the host the egress grant names. */
export function targetBase(t: GrpcTarget): string {
  const host = t.host.includes(":") ? `[${t.host}]` : t.host;
  const scheme = t.plaintext ? "http" : "https";
  const dflt = t.plaintext ? 80 : 443;
  return `${scheme}://${host}${t.port === dflt ? "" : `:${t.port}`}`;
}

const strings = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);

/** Edition 2024's top-level `import option "x.proto";`, which the parser
 *  takes but does not list: read by protobufjs's tokenizer, so a string or
 *  a comment that only looks like one is not (Codex r5/r6). */
function optionImportsOf(text: string): string[] {
  const out: string[] = [];
  try {
    const t = protobufLib().tokenize(text, true);
    let depth = 0;
    const toks: string[] = [];
    for (let tok = t.next(); tok !== null; tok = t.next()) {
      if (tok === '"' || tok === "'") {
        // quote, the string's text, quote: one token, never read as code;
        // adjacent strings join, as protobufjs's readString does.
        const body = t.next() ?? "";
        t.next();
        const prev = toks[toks.length - 1];
        if (prev?.startsWith("\u0000")) toks[toks.length - 1] = prev + body;
        else toks.push(`\u0000${body}`);
        continue;
      }
      toks.push(tok);
    }
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i]!;
      if (tok === "{") depth++;
      else if (tok === "}") depth--;
      else if (depth === 0 && tok === "import" && toks[i + 1] === "option" && toks[i + 2]?.startsWith("\u0000") && toks[i - 1] !== "=" ) {
        if (i === 0 || toks[i - 1] === ";" || toks[i - 1] === "}") out.push(toks[i + 2]!.slice(1));
      }
    }
  } catch {
    // a file that does not tokenize is said by resolveGrpc
  }
  return out;
}

/** The files a .proto imports, as the parser reads them; a light read of
 *  its `import` lines when it does not parse (resolveGrpc says why then). */
function importsOf(text: string): string[] {
  try {
    const parsed = protobufLib().parse(text, { keepCase: true, alternateCommentMode: true }) as { imports?: string[]; weakImports?: string[] };
    return [...(parsed.imports ?? []), ...(parsed.weakImports ?? [])];
  } catch {
    // fall through to the light read
  }
  const out: string[] = [];
  // Comments out first, so a commented-out import is not read.
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  for (const m of code.matchAll(/(?:^|[;}\s])import\s+(?:weak\s+|public\s+|option\s+)?["']([^"']+)["']\s*;/g)) out.push(m[1]!);
  return out;
}

/** google/protobuf/* that protobufjs carries itself (any, duration, …). */
function commonJson(name: string): Record<string, unknown> | null {
  const common = (protobufLib() as unknown as { common: { get(n: string): { nested?: Record<string, unknown> } | null } }).common;
  const got = common.get(name);
  return got?.nested ?? null;
}

/**
 * The gRPC half of a `transport: grpc` tool file: its target, its .proto
 * files and the files they import (read through `readFile` when the caller
 * has the folder), the allowlist and the switches. Never parses a .proto;
 * resolveGrpc does.
 */
export function grpcFromTool(
  data: Record<string, unknown>,
  readFile?: (rel: string) => { text: string } | { error: string },
): GrpcSpec | null {
  const target = parseTarget(data.target, data.plaintext === true);
  if (!target) return null;
  // Either key written at all — even empty, which YAML reads as null — is a
  // list: only its methods. An allowlist that opened because its value went
  // missing is not one.
  const has = (k: string) => Object.prototype.hasOwnProperty.call(data, k);
  const listed = has("services") || has("methods");
  const protos: GrpcDocument[] = [];
  const seen = new Set<string>();
  // Each file with whether it is reached by an ordinary import (or named):
  // one reached only by `import option` is read and checked, never offered.
  const queue: { name: string; ordinary: boolean }[] = [];
  // Each file's ordinary imports: which files a run offers is worked out
  // from these edges once every file is read (Codex r7).
  const edges = new Map<string, string[]>();
  const roots: string[] = [];
  const named = Array.isArray(data.proto) ? data.proto : data.proto === undefined || data.proto === null ? [] : [data.proto];
  for (const [i, item] of named.entries()) {
    if (typeof item !== "string" || !isProtoFileRef(item)) {
      protos.push({ from: `proto entry ${i + 1}`, error: "is not a .proto file name beside the tool file" });
      continue;
    }
    queue.push({ name: item.trim(), ordinary: true });
    roots.push(item.trim());
  }
  while (queue.length) {
    const { name } = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    // Carried by protobufjs itself (any, duration, timestamp, empty, struct,
    // wrappers, field_mask): nothing to read.
    if (/^google\/protobuf\//.test(name) && commonJsonSafe(name)) continue;
    if (seen.size > MAX_PROTO_FILES) {
      protos.push({ from: name, error: `past the first ${MAX_PROTO_FILES} .proto files — left out` });
      continue;
    }
    if (!readFile) {
      protos.push({ from: name, error: `${name}: not read here` });
      continue;
    }
    const got = readFile(name);
    if ("error" in got) {
      protos.push({ from: name, error: got.error });
      continue;
    }
    protos.push({ from: name, text: got.text });
    const plainImports = importsOf(got.text);
    edges.set(name, plainImports);
    for (const imp of plainImports) queue.push({ name: imp, ordinary: true });
    for (const imp of optionImportsOf(got.text)) queue.push({ name: imp, ordinary: false });
  }
  // proto: written, but naming only files protobufjs carries itself: there
  // is no service in them, and it is not a request to ask the server either.
  const ordinary = new Set<string>();
  const walk = [...roots];
  while (walk.length) {
    const n = walk.pop()!;
    if (ordinary.has(n)) continue;
    ordinary.add(n);
    walk.push(...(edges.get(n) ?? []));
  }
  for (const d of protos) if (d.text !== undefined && !ordinary.has(d.from)) d.optionOnly = true;
  // proto: written but empty is not a request to ask the server either.
  if (has("proto") && !named.length) protos.push({ from: "proto", error: "is empty — name the .proto files, or leave proto: out to use reflection: true" });
  else if (named.length && !protos.length) protos.push({ from: "proto", error: "names only google/protobuf files, which hold no service to call" });
  const max = Number(data.max_messages);
  return {
    target,
    protos,
    reflection: data.reflection === true,
    listed,
    services: strings(data.services),
    methods: strings(data.methods),
    maxMessages: Number.isInteger(max) && max > 0 ? Math.min(max, MAX_MAX_MESSAGES) : DEFAULT_MAX_MESSAGES,
  };
}

/** commonJson without loading protobufjs for a name that is not one of its. */
function commonJsonSafe(name: string): boolean {
  return /^google\/protobuf\/(any|duration|timestamp|empty|struct|wrappers|field_mask)\.proto$/.test(name) && commonJson(name) !== null;
}

/** Every service under a namespace, nested packages included. */
function servicesOf(ns: Protobuf.NamespaceBase): Protobuf.Service[] {
  const P = protobufLib();
  const out: Protobuf.Service[] = [];
  for (const child of ns.nestedArray) {
    if (child instanceof P.Service) out.push(child);
    if (child instanceof P.Namespace || child instanceof P.Type) out.push(...servicesOf(child as Protobuf.NamespaceBase));
  }
  return out;
}

const fullName = (o: Protobuf.ReflectionObject) => o.fullName.replace(/^\./, "");
const shortOf = (service: string) => service.split(".").pop() ?? service;

/** Does the allowlist take this method? `services:` names a service (full or
 *  short); `methods:` names `Method`, `Service/Method`, `pkg.Service/Method`
 *  or `pkg.Service.Method`. Either list takes it. */
export function methodAllowed(spec: Pick<GrpcSpec, "listed" | "services" | "methods">, service: string, method: string): boolean {
  if (!spec.listed) return true;
  const short = shortOf(service);
  if (spec.services.some((s) => s === service || s === short)) return true;
  return spec.methods.some((raw) => entryNames(raw, service, method));
}

function entryNames(raw: string, service: string, method: string): boolean {
  const e = raw.replace(/^\//, "");
  if (e.includes("/")) {
    // Exactly one slash: `A/B/C` names nothing (the check says so), and
    // must never be read as `A/B`.
    const parts = e.split("/");
    if (parts.length !== 2) return false;
    const [svc, m] = parts;
    return m === method && (svc === service || svc === shortOf(service));
  }
  if (e.includes(".")) {
    const at = e.lastIndexOf(".");
    return e.slice(at + 1) === method && e.slice(0, at) === service;
  }
  return e === method;
}

/** A method of a resolved root, as a typed tool's description of it. */
function methodOf(m: Protobuf.Method, svc: Protobuf.Service): Omit<GrpcMethod, "tool"> {
  const service = fullName(svc);
  const opts = (m.options ?? {}) as Record<string, unknown>;
  return {
    service,
    name: m.name,
    path: `/${service}/${m.name}`,
    input: fullName(m.resolvedRequestType!),
    output: fullName(m.resolvedResponseType!),
    serverStreaming: m.responseStream === true,
    readOnly: opts.idempotency_level === "NO_SIDE_EFFECTS",
    description: (m.comment ?? "").trim(),
  };
}

/**
 * The methods a root offers under the allowlist, each named for its tool,
 * and a sentence for each one left out. Shared by the .proto path and a
 * reflection read, so both choose the same way.
 */
export function methodsOfRoot(
  root: Protobuf.Root,
  spec: Pick<GrpcSpec, "listed" | "services" | "methods">,
  toolName: (method: string) => string,
  /** Reflection calls by full path through one `_call` tool: flattened
   *  names may meet there without harm (Codex r7). */
  opts: { typed?: boolean } = { typed: true },
): { methods: GrpcMethod[]; problems: string[] } {
  const problems: string[] = [];
  const picked: Omit<GrpcMethod, "tool">[] = [];
  for (const svc of servicesOf(root)) {
    for (const m of svc.methodsArray) {
      const service = fullName(svc);
      if (!methodAllowed(spec, service, m.name)) continue;
      if (m.requestStream) {
        problems.push(`${service}/${m.name} streams its requests (${m.responseStream ? "bidirectional" : "client streaming"}) — not offered yet`);
        continue;
      }
      try {
        m.resolve();
        m.resolvedRequestType!.resolveAll();
        m.resolvedResponseType!.resolveAll();
      } catch (err) {
        problems.push(`${service}/${m.name}: ${(err as Error).message}`);
        continue;
      }
      // A well-known type as the whole request (Timestamp, Struct, a
      // wrapper…) has its own JSON form, not an object of its fields: a tool
      // whose arguments are its fields could never be called.
      const reqName = fullName(m.resolvedRequestType!);
      if (SPECIAL_JSON.has(reqName)) {
        problems.push(`${service}/${m.name} takes ${reqName} as its whole request — not offered yet (wrap it in a message of your own)`);
        continue;
      }
      if (picked.length >= MAX_GRPC_METHODS) {
        problems.push(`${service}/${m.name} is past the first ${MAX_GRPC_METHODS} methods — left out`);
        continue;
      }
      picked.push(methodOf(m, svc));
    }
  }
  // An allowlist entry that names nothing is a typo the check should name.
  if (spec.listed) {
    for (const s of spec.services) if (!servicesOf(root).some((svc) => fullName(svc) === s || svc.name === s)) problems.push(`services: ${s} names no service`);
    for (const e of spec.methods) if (!servicesOf(root).some((svc) => svc.methodsArray.some((m) => entryNames(e, fullName(svc), m.name)))) problems.push(`methods: ${e} names no method`);
  }
  const count = new Map<string, number>();
  for (const m of picked) count.set(m.name, (count.get(m.name) ?? 0) + 1);
  const shortCount = new Map<string, number>();
  for (const m of picked) shortCount.set(`${shortOf(m.service)}_${m.name}`, (shortCount.get(`${shortOf(m.service)}_${m.name}`) ?? 0) + 1);
  const labelled = picked.map((m) => {
    const short = `${shortOf(m.service)}_${m.name}`;
    const label = count.get(m.name)! === 1 ? m.name : shortCount.get(short)! === 1 ? short : `${m.service.replace(/\./g, "_")}_${m.name}`;
    return { m, label };
  });
  // A short label can still meet another method's (A/Get's `A_Get` and
  // C/A_Get's `A_Get`): every clash takes the full path, and one that still
  // clashes is left out — two tools of one name would not load at all.
  const seen = new Map<string, number>();
  for (const { label } of labelled) seen.set(label, (seen.get(label) ?? 0) + 1);
  const taken = new Set<string>();
  const methods: GrpcMethod[] = [];
  for (const { m, label } of labelled) {
    const name = toolName(seen.get(label)! > 1 ? `${m.service.replace(/\./g, "_")}_${m.name}` : label);
    if (taken.has(name) && opts.typed !== false) {
      // One name for two methods: the tool fails closed, whole, as when it
      // meets another tool's name (api-tools.ts).
      problems.push(`${m.service}/${m.name}: its tool name ${name} is another method's too — no method is offered until one is renamed or left off methods:`);
      return { methods: [], problems };
    }
    taken.add(name);
    methods.push({ ...m, tool: name });
  }
  return { methods, problems };
}

/**
 * The .proto files → a protobufjs root and the methods its tools call. Pure,
 * apart from loading protobufjs. A file that does not parse, a type that does
 * not resolve, a streaming-request method, each is a sentence in `problems`,
 * and the rest still resolve.
 */
export function resolveGrpc(
  spec: GrpcSpec,
  toolName: (method: string) => string = (m) => m,
): { methods: GrpcMethod[]; problems: string[]; descriptor?: Record<string, unknown> } {
  const problems: string[] = [];
  for (const doc of spec.protos) if (doc.error || doc.text === undefined) problems.push(`${doc.from}: ${(doc.error ?? "no text").replace(`${doc.from}: `, "")}`);
  const texts = spec.protos.filter((d) => d.text !== undefined);
  // A listed or imported file that cannot be read: what the rest declares
  // may lean on it, so nothing is offered (fails closed, said once).
  if (problems.length) return { methods: [], problems: texts.length ? [...problems, "a .proto file could not be read, so no method is offered until it can"] : problems };
  if (!texts.length) return { methods: [], problems };
  const P = protobufLib();
  const root = new P.Root();
  const added = new Set<string>();
  for (const doc of texts) {
    if (doc.optionOnly) {
      // Checked to parse, in a root of its own: its services are not offered.
      try {
        P.parse(doc.text!, new P.Root(), { keepCase: true, alternateCommentMode: true });
      } catch (err) {
        problems.push(`${doc.from}: ${(err as Error).message.split("\n")[0]}`);
        return { methods: [], problems: [...problems, "a .proto file does not parse, so no method is offered until it does"] };
      }
      continue;
    }
    for (const imp of importsOf(doc.text!)) {
      if (!/^google\/protobuf\//.test(imp) || added.has(imp)) continue;
      const json = commonJsonSafe(imp) ? commonJson(imp) : null;
      if (json) {
        root.addJSON(json as Protobuf.INamespace["nested"] & object);
        added.add(imp);
      }
    }
    try {
      P.parse(doc.text!, root, { keepCase: true, alternateCommentMode: true });
    } catch (err) {
      problems.push(`${doc.from}: ${(err as Error).message.split("\n")[0]}`);
      // What a failed parse got as far as is in the root already: a file
      // that does not parse offers nothing, and neither does the tool.
      return { methods: [], problems: [...problems, "a .proto file does not parse, so no method is offered until it does"] };
    }
  }
  const { methods, problems: more } = methodsOfRoot(root, spec, toolName);
  problems.push(...more);
  if (!servicesOf(root).length) problems.push(`${texts.map((d) => d.from).join(", ")}: no service — nothing to call`);
  let descriptor: Record<string, unknown> | undefined;
  try {
    descriptor = root.toJSON() as Record<string, unknown>;
    // What the step rebuilds must resolve as a whole, or it would offer no
    // tool while the prompt named them: fail closed here, said once.
    rootOf(descriptor).resolveAll();
  } catch (err) {
    problems.push(`the .proto files do not resolve as a whole, so no method is offered: ${(err as Error).message.split("\n")[0]}`);
    return { methods: [], problems };
  }
  return { methods, problems, ...(descriptor ? { descriptor } : {}) };
}

/**
 * What `foldrun check` says about a gRPC tool file (config/grpc-proto): no
 * or an unreadable `target:`, neither `proto:` nor `reflection: true`, a
 * .proto that does not parse or is not there, a method that cannot be a
 * tool, an allowlist that leaves the tool with none. Each a sentence; none
 * stops a deploy (the runtime says the same and fails closed).
 */
export function grpcToolProblems(
  data: Record<string, unknown>,
  readFile?: (rel: string) => { text: string } | { error: string },
): string[] {
  const out: string[] = [];
  if (typeof data.target !== "string" || !data.target.trim()) {
    out.push("transport: grpc needs target: — the server's host:port");
    return out;
  }
  const spec = grpcFromTool(data, readFile);
  if (!spec) {
    out.push(`target: ${String(data.target)} is not a host:port (or https://host:port)`);
    return out;
  }
  // Written at all, even empty: as grpcFromTool reads it.
  const hasProto = Object.prototype.hasOwnProperty.call(data, "proto");
  if (!hasProto && !spec.reflection) out.push("neither proto: nor reflection: true — the tool has no methods; name the .proto files beside it, or let the server describe itself");
  if (hasProto && spec.reflection) out.push("proto: and reflection: true — the .proto files are used, and the server is not asked");
  if (hasProto) {
    const { methods, problems } = resolveGrpc(spec);
    out.push(...problems);
    if (!methods.length && !problems.some((p) => /no service/.test(p))) {
      out.push(spec.listed
        ? "its services:/methods: list leaves no method, so the tool gives an agent nothing — name a unary or server-streaming method, or remove the list"
        : "no unary or server-streaming method in its .proto files, so the tool gives an agent nothing");
    }
  }
  const max = data.max_messages;
  if (max !== undefined && !(Number.isInteger(Number(max)) && Number(max) > 0)) out.push(`max_messages: ${String(max)} is not a whole number above 0 — ${DEFAULT_MAX_MESSAGES} is used`);
  return out;
}

/**
 * Resolve every gRPC spec's .proto files into `grpc.resolved`. A spec whose
 * allowlist resolves nothing keeps `resolved: []` and gets no tools this run
 * (fails closed); the reasons land in the warnings, named by tool.
 */
export function attachGrpc<T extends { name: string; grpc?: GrpcSpec }>(
  specs: T[],
  toolName: (api: string, method: string) => string,
): { specs: T[]; warnings: string[] } {
  const warnings: string[] = [];
  const out = specs.map((spec) => {
    if (!spec.grpc) return spec;
    // Reflection with no .proto: the server is asked inside the step.
    if (!spec.grpc.protos.length && spec.grpc.reflection) return { ...spec, grpc: { ...spec.grpc, resolved: [], problems: [] } };
    const { methods, problems, descriptor } = resolveGrpc(spec.grpc, (m) => toolName(spec.name, m));
    for (const p of problems) warnings.push(`grpc ${spec.name}: ${p}`);
    if (!methods.length) warnings.push(`grpc ${spec.name}: no method resolved, so it has no tools this run`);
    return { ...spec, grpc: { ...spec.grpc, resolved: methods, problems, ...(descriptor ? { descriptor } : {}) } };
  });
  return { specs: out, warnings };
}

// ---- types as an agent reads and writes them ------------------------------

const INT32 = new Set(["int32", "uint32", "sint32", "fixed32", "sfixed32"]);
const INT64 = new Set(["int64", "uint64", "sint64", "fixed64", "sfixed64"]);

/** A field's type in a word or two, for a description. */
function fieldWord(f: Protobuf.Field): string {
  const P = protobufLib();
  const base = f.resolvedType instanceof P.Enum
    ? `enum ${f.resolvedType.name} (${Object.keys(f.resolvedType.values).join(" | ")})`
    : f.resolvedType
      ? fullName(f.resolvedType)
      : INT64.has(f.type) ? `${f.type} (a string)` : f.type === "bytes" ? "bytes (base64)" : f.type;
  if (f.map) return `map<${(f as unknown as Protobuf.MapField).keyType}, ${base}>`;
  return f.repeated ? `repeated ${base}` : base;
}

/** A message's fields as text, a level of nested messages deep. */
export function messageText(type: Protobuf.Type, depth = 1): string {
  const P = protobufLib();
  const lines = type.fieldsArray.map((f) => {
    const nested = depth > 0 && f.resolvedType instanceof P.Type && !/^google\.protobuf\./.test(fullName(f.resolvedType))
      ? ` { ${messageText(f.resolvedType, depth - 1)} }`
      : "";
    return `${f.name}: ${fieldWord(f)}${nested}`;
  });
  return lines.join("; ") || "(no fields)";
}

/**
 * Zod for one request field: scalars typed, 64-bit integers a string or a
 * number (ProtoJSON writes them as strings), bytes base64, an enum its names
 * or number, a message (or a well-known type) the JSON value it is.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- zod's own types
function fieldSchema(z: any, f: Protobuf.Field): any {
  const P = protobufLib();
  const scalar = () => {
    if (f.resolvedType instanceof P.Enum) {
      const names = Object.keys(f.resolvedType.values);
      return names.length ? z.union([z.enum(names as [string, ...string[]]), z.number().int()]) : z.number().int();
    }
    if (f.resolvedType) return z.unknown();
    if (f.type === "double" || f.type === "float") return z.number();
    if (INT32.has(f.type)) return z.number().int();
    if (INT64.has(f.type)) return z.union([z.string(), z.number().int()]);
    if (f.type === "bool") return z.boolean();
    return z.string();
  };
  const one = scalar();
  const shape = f.map ? z.record(z.string(), one) : f.repeated ? z.array(one) : one;
  const text = `${fieldWord(f)}${f.comment ? ` — ${f.comment}` : ""}`;
  return shape.optional().describe(text);
}

/** The arguments of a typed tool: the request message's fields. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- zod's own types
export function requestShape(z: any, type: Protobuf.Type): Record<string, unknown> {
  const shape: Record<string, unknown> = {};
  for (const f of type.fieldsArray) shape[f.name] = fieldSchema(z, f);
  return shape;
}

/** A request from a JSON value, encoded; or why it cannot be. */
export function encodeRequest(type: Protobuf.Type, json: unknown): { bytes: Buffer } | { error: string } {
  try {
    const msg = protojson().fromJson(type, json ?? {});
    return { bytes: Buffer.from(type.encode(msg).finish()) };
  } catch (err) {
    return { error: (err as Error).message.replace(/^\.?[\w.]+: /, "") };
  }
}

/** An answer message as ProtoJSON; the raw bytes' size when it does not decode. */
/** An answer message that does not decode as its type: the call failed,
 *  whatever status the server sent. */
export class UndecodableAnswer extends Error {}

export function decodeAnswer(type: Protobuf.Type, bytes: Buffer): unknown {
  try {
    return protojson().toJson(type, type.decode(bytes));
  } catch (err) {
    throw new UndecodableAnswer(`${bytes.length} bytes that do not decode as ${fullName(type)}: ${(err as Error).message}`);
  }
}

/** A root from what crossed into the step (the parsed .proto files). */
export function rootOf(descriptor: Record<string, unknown>): Protobuf.Root {
  const P = protobufLib();
  return P.Root.fromJSON(descriptor as Protobuf.INamespace);
}

// ---- reflection ------------------------------------------------------------

const REFLECTION_PROTO = (pkg: string) => `syntax = "proto3";
package ${pkg};
message ServerReflectionRequest {
  string host = 1;
  oneof message_request {
    string file_by_filename = 3;
    string file_containing_symbol = 4;
    string all_extension_numbers_of_type = 6;
    string list_services = 7;
  }
}
message ServerReflectionResponse {
  string valid_host = 1;
  oneof message_response {
    FileDescriptorResponse file_descriptor_response = 4;
    ListServiceResponse list_services_response = 6;
    ErrorResponse error_response = 7;
  }
}
message FileDescriptorResponse { repeated bytes file_descriptor_proto = 1; }
message ListServiceResponse { repeated ServiceResponse service = 1; }
message ServiceResponse { string name = 1; }
message ErrorResponse { int32 error_code = 1; string error_message = 2; }
`;

type Caller = (path: string, request: Buffer, maxMessages: number, timeoutMs?: number) => Promise<CallResult>;

/** One reflection exchange, v1 first and v1alpha when the server has only that. */
async function reflect(call: Caller, request: Record<string, unknown>, memo: { pkg?: string; deadline: number; budget?: number }): Promise<{ answer: Record<string, unknown> } | { error: string; code?: number }> {
  const P = protobufLib();
  for (const pkg of memo.pkg ? [memo.pkg] : ["grpc.reflection.v1", "grpc.reflection.v1alpha"]) {
    const left = memo.deadline - Date.now();
    if (left <= 0) return { error: `reflection: the server took longer than ${fmtBudget(memo.budget ?? REFLECTION_DEADLINE_MS)} in all to describe itself`, code: 4 };
    const root = P.parse(REFLECTION_PROTO(pkg), { keepCase: true }).root;
    const Req = root.lookupType(`${pkg}.ServerReflectionRequest`);
    const Res = root.lookupType(`${pkg}.ServerReflectionResponse`);
    const got = await call(`/${pkg}.ServerReflection/ServerReflectionInfo`, Buffer.from(Req.encode(Req.fromObject(request)).finish()), 4, left);
    if (got.code === 12 && got.fromServer && !memo.pkg) continue; // the server's own UNIMPLEMENTED: try the older name
    if (got.code !== 0) return { error: `reflection: ${got.message || `status ${got.code}`}`, code: got.code };
    if (!got.messages.length) return { error: "reflection: the server answered nothing" };
    memo.pkg = pkg;
    let answer: Record<string, unknown>;
    try {
      answer = Res.toObject(Res.decode(got.messages[0]!), { bytes: Buffer as unknown as typeof String, defaults: false, arrays: true }) as Record<string, unknown>;
    } catch (err) {
      return { error: `reflection: the server's answer does not decode: ${(err as Error).message.slice(0, 200)}` };
    }
    const err = answer.error_response as { error_message?: string } | undefined;
    if (err) return { error: `reflection: ${err.error_message || "the server refused the question"}` };
    return { answer };
  }
  return { error: "reflection is not offered by this server (UNIMPLEMENTED) — name its .proto files under proto: instead", code: 12 };
}

/**
 * What the server says it offers, by gRPC server reflection: its services
 * (the allowlist applied: only those it could take are described), their
 * files and the files those import, as one root.
 */
export async function reflectRoot(
  call: Caller,
  spec: Pick<GrpcSpec, "listed" | "services" | "methods">,
  /** The caller's own budget for the whole discovery, if shorter. */
  budgetMs = REFLECTION_DEADLINE_MS,
): Promise<{ root: Protobuf.Root } | { error: string; code?: number }> {
  const P = protobufLib();
  const budget = Math.min(budgetMs, REFLECTION_DEADLINE_MS);
  const memo: { pkg?: string; deadline: number; budget: number } = { deadline: Date.now() + budget, budget };
  const listed = await reflect(call, { list_services: "" }, memo);
  if ("error" in listed) return listed;
  const names = ((listed.answer.list_services_response as { service?: { name?: string }[] } | undefined)?.service ?? [])
    .map((s) => String(s.name ?? ""))
    .filter((n) => n && !/^grpc\.reflection\./.test(n));
  // A service the allowlist cannot reach is not asked about.
  const wanted = names.filter((n) => !spec.listed || spec.services.some((s) => s === n || s === shortOf(n)) || spec.methods.some((e) => {
    const x = e.replace(/^\//, "");
    if (!x.includes("/") && !x.includes(".")) return true; // a bare method name: any service may hold it
    const svc = x.includes("/") ? x.split("/")[0] : x.slice(0, x.lastIndexOf("."));
    return svc === n || svc === shortOf(n);
  })).slice(0, MAX_REFLECTED_SERVICES);
  const files = new Map<string, unknown>();
  let bytesSeen = 0;
  const D = descriptorExt();
  for (const name of wanted) {
    const got = await reflect(call, { file_containing_symbol: name }, memo);
    if ("error" in got) return got;
    const list = ((got.answer.file_descriptor_response as { file_descriptor_proto?: Buffer[] } | undefined)?.file_descriptor_proto ?? []);
    for (const bytes of list) {
      bytesSeen += bytes.length;
      if (bytesSeen > MAX_REFLECTED_BYTES || files.size >= MAX_REFLECTED_FILES) {
        return { error: `reflection: the server's descriptors are more than ${MAX_REFLECTED_FILES} files or ${MAX_REFLECTED_BYTES / 1024 / 1024} MiB — name the services under services:, or its .proto files under proto:` };
      }
      let fd: { name?: string };
      try {
        fd = D.FileDescriptorProto.decode(bytes) as { name?: string };
      } catch (err) {
        return { error: `reflection: a descriptor from the server does not decode: ${(err as Error).message.slice(0, 200)}` };
      }
      const key = fd.name || `file#${files.size}`;
      if (!files.has(key)) files.set(key, fd);
    }
  }
  try {
    const root = (P.Root as unknown as { fromDescriptor(set: unknown, opts?: { keepCase?: boolean }): Protobuf.Root }).fromDescriptor({ file: [...files.values()] }, { keepCase: true });
    return { root };
  } catch (err) {
    return { error: `reflection: the server's descriptors could not be read: ${(err as Error).message}` };
  }
}

// ---- the tools -------------------------------------------------------------

/** What api-tools.ts hands the gRPC tools: the HTTP tools' own pieces. */
export interface GrpcToolContext {
  /** The tool's name, its description, the spec's headers and rate. */
  api: { name: string; description: string; base: string; headers: Record<string, string>; timeout?: number; guide?: string; rate?: { count: number; perSec: number } };
  grpc: GrpcSpec;
  /** The environment the step's tools read (values and placeholders). Its
   *  route variables are never used: the route is the process's own. */
  env: Record<string, string>;
  /** The secrets as they are now, live (an oauth2 recipe made a token). */
  live: () => Promise<Record<string, string>>;
  /** The per-step rate bucket; resolves with the milliseconds waited, or
   *  rejects (no token taken) when the turn could not start by `deadline`. */
  take: (deadline?: number) => Promise<number>;
  log: string[];
  rateSentence: string;
  toolName: (method: string) => string;
  /** A long answer kept where the agent can read it back (tool-output.ts). */
  keep: (text: string, label: string) => string;
  /** On a host (an in-process step): the sites each secret the tool names
   *  is bound to. A bound value goes only to its sites and only over TLS,
   *  as the egress proxy holds it in a sandbox. Absent in a run container,
   *  where a bound secret is a placeholder the proxy fills. */
  bound?: Record<string, string[]>;
}

type Reply = { content: { type: "text"; text: string }[]; isError: boolean };
const text = (t: string, isError: boolean): Reply => ({ content: [{ type: "text" as const, text: t }], isError });

/** Metadata to send: the tool file's headers filled with live values, each
 *  checked; a placeholder left only where the proxy will fill it. */
export function metadataFor(
  headers: Record<string, string>,
  live: Record<string, string>,
  route: { proxy: boolean; plaintext: boolean },
): { metadata: Record<string, string> } | { error: string } {
  const metadata: Record<string, string> = {};
  for (const [k, raw] of Object.entries(headers)) {
    const name = k.toLowerCase();
    // A stored recipe (a client certificate, an oauth2 config) is never
    // text to send: it is the run layer's to use (secrets.ts isRecipeValue).
    const recipe = [...raw.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1]!).find((n) => typeof live[n] === "string" && isRecipeValue(live[n]!));
    if (recipe) return { error: `metadata ${name}: ${recipe} is a stored recipe (a client certificate or token config), not a value to send — nothing was sent` };
    const value = raw.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, n: string) => live[n] ?? whole);
    const problem = metadataProblem(name, value);
    if (problem) return { error: problem };
    const left = [...value.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1]!);
    if (left.length) {
      // A name only the egress proxy fills: never in clear, and never where
      // no proxy will see the request (it would go out as the literal name).
      if (route.plaintext) return { error: `metadata ${name}: ${left.join(", ")} is filled only over TLS — this target is plaintext; nothing was sent` };
      if (!route.proxy) return { error: `metadata ${name}: ${left.join(", ")} is filled only by the platform's egress proxy, and this agent has none — nothing was sent` };
    }
    metadata[name] = value;
  }
  return { metadata };
}


/** How this process reaches a target: through the step's forward proxy, the
 *  platform's guarded connection on a host tier, or straight (a laptop). */
export function dialerFor(env: Record<string, string | undefined>, target: GrpcTarget, bound: boolean): { proxy: string | null; tcp?: (h: string, p: number, ms: number) => Promise<net.Socket> } | { error: string } {
  // `env` is the process's own environment, never the tool's: a declared
  // secret may be named HTTPS_PROXY, and the route is not a tool's to pick.
  // A run's sandbox (it has the forward door, FOLDRUN_EGRESS) goes through
  // its proxy; a host goes through its guarded connection whatever proxy
  // its environment names.
  const sandboxed = !!env[EGRESS_ENV];
  const proxy = proxyFor(env, target.host);
  if (sandboxed && proxy) return { proxy };
  // A step that has a forward proxy goes through it: NO_PROXY's internal
  // names (.svc, .cluster.local) are the platform's, never a tool's way
  // around the step's host checks.
  if (sandboxed && (env.HTTPS_PROXY || env.https_proxy)) return { error: `${target.host} is on this agent's NO_PROXY list, and a gRPC tool reaches only what the agent's forward proxy lets it — nothing was sent` };
  if (platform.openTcpUntrusted) {
    const open = platform.openTcpUntrusted.bind(platform);
    return { proxy: null, tcp: (h, p, ms) => open(h, p, { timeoutMs: ms, bound }) };
  }
  // A platform that guards what it fetches for a tenant, with no guarded
  // connection for gRPC: never a straight one from this tier.
  if (guardsUntrustedUrls()) return { error: "this platform has no guarded connection for gRPC on this tier — the call is made inside an agent's sandbox" };
  return { proxy };
}

/** A call's answer as the model reads it. */
function answerText(m: { path: string; serverStreaming: boolean }, got: CallResult, decode: (b: Buffer) => unknown, maxMessages: number): string {
  const head = got.code === 0 ? `gRPC OK — ${m.path}` : `gRPC ${codeName(got.code)} (${got.code}) — ${m.path}${got.message ? `: ${got.message}` : ""}`;
  const decoded = got.messages.map(decode);
  if (!m.serverStreaming) {
    if (!decoded.length) return got.code === 0 ? `${head}\n\n(no answer message)` : head;
    return `${head}\n\n${JSON.stringify(decoded[0], null, 2)}`;
  }
  const cut = got.truncated ? `, then stopped reading (max_messages ${maxMessages}, or ${MAX_CALL_BYTES / 1024 / 1024} MiB in all) — the stream had more` : "";
  return `${head}\n\n${decoded.length} message${decoded.length === 1 ? "" : "s"}${cut}\n${JSON.stringify(decoded, null, 2)}`;
}

/**
 * One call: the rate bucket, live metadata, the route, the wire. Every tool
 * shape (typed, reflection's call, reflection itself) goes through here.
 */
/** Variables the platform sets for a step's route and its own use: never a
 *  value a tool's metadata may be filled with. */
const ROUTE_ENV = /^(https?_proxy|no_proxy|all_proxy|FOLDRUN_.*)$/i;

/** The secret names a tool file's metadata uses. */
const namesIn = (headers: Record<string, string>) => [...new Set(Object.values(headers).flatMap((v) => [...v.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1]!)))];

async function callOnce(
  ctx: GrpcToolContext,
  path: string,
  requests: Buffer[],
  maxMessages: number,
  opts: { unary?: boolean; deadline?: number } = {},
): Promise<{ result: CallResult; waited: number } | { refused: string }> {
  const target = ctx.grpc.target;
  const names = namesIn(ctx.api.headers);
  // A secret bound to sites (on a host, where it is a value): only to them,
  // only over TLS — checked before anything is filled.
  const boundHere = names.filter((n) => ctx.bound?.[n]?.length);
  for (const n of boundHere) {
    if (!ctx.bound![n]!.some((site) => siteCovers(site, target.host))) return { refused: `${n} is bound to ${ctx.bound![n]!.join(", ")}, not ${target.host} — nothing was sent` };
    if (target.plaintext) return { refused: `${n} is bound to sites and goes only over TLS — this target is plaintext; nothing was sent` };
  }
  // One clock for the whole call: what the rate bucket takes counts against it.
  const deadline = opts.deadline ?? Date.now() + (ctx.api.timeout ?? DEFAULT_GRPC_TIMEOUT_S) * 1000;
  // The rate bucket is waited on only until the deadline: a turn that could
  // not start by then is given up and takes no token (api-tools.ts).
  let waited: number;
  try {
    waited = await ctx.take(deadline);
  } catch {
    return { refused: "its deadline would pass before the rate limit let it start — nothing was sent" };
  }
  if (deadline - Date.now() <= 0) return { refused: "its deadline passed while it waited for the rate limit — nothing was sent" };
  const all = await ctx.live();
  if (deadline - Date.now() <= 0) return { refused: "its deadline passed while its credentials were made ready — nothing was sent" };
  // Only the names the tool file uses, never a route variable, and in a run
  // container never the step's own model credentials (they are in the
  // process environment; a secret declared under such a name crosses as
  // FOLDRUN_DECLARED_<NAME>, and only then is it the tool's).
  const inContainer = ctx.bound === undefined && Object.keys(ctx.env).some((k) => k === EGRESS_ENV || k.startsWith("FOLDRUN_"));
  const usable = (n: string) => !ROUTE_ENV.test(n) && typeof all[n] === "string" && !(inContainer && isModelEnvName(n) && ctx.env[`FOLDRUN_DECLARED_${n}`] === undefined);
  const live = Object.fromEntries(names.filter(usable).map((n) => [n, all[n]!]));
  const dial = dialerFor(process.env, target, boundHere.length > 0);
  if ("error" in dial) return { refused: dial.error };
  const meta = metadataFor(ctx.api.headers, live, { proxy: !!dial.proxy, plaintext: target.plaintext });
  if ("error" in meta) return { refused: meta.error };
  const timeoutMs = Math.max(1, deadline - Date.now());
  const result = await grpcCall(target, dial, { path, requests, metadata: meta.metadata, timeoutMs, maxMessages, ...(opts.unary ? { unary: true } : {}) });
  return { result, waited };
}

const waitNote = (ms: number) => (ms >= 1000 ? ` [waited ${(ms / 1000).toFixed(1)}s for rate limit]` : "");

/**
 * The tools of one `transport: grpc` tool:
 *   - with .proto files: one typed tool per method the allowlist takes (its
 *     request's fields as arguments) — and nothing else (fails closed);
 *   - with `reflection: true` and no .proto: `<tool>_methods` (what the
 *     server offers, under the allowlist) and `<tool>_call` (one of them).
 */
export function grpcTools(
  ctx: GrpcToolContext,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's own types
  z: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's own types
  tool: (name: string, description: string, shape: any, run: (args: any) => Promise<Reply>) => any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's own types
): { tools: { def: any; name: string; method: string }[]; promptLines: string[] } {
  const { api, grpc, log } = ctx;
  const auth = "Authentication is added automatically — never ask the user for credentials.";
  const where = `${grpc.target.host}:${grpc.target.port}${grpc.target.plaintext ? " (plaintext)" : ""}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's own types
  const tools: { def: any; name: string; method: string }[] = [];

  const run = async (m: { path: string; serverStreaming: boolean; readOnly: boolean }, request: Buffer, decode: (b: Buffer) => unknown): Promise<Reply> => {
    const started = Date.now();
    // A test run changes nothing outside: a method the .proto does not mark
    // a read is not called. (An HTTP tool's write is decided at the proxy's
    // forward door; a gRPC call to a host with no secret is a tunnel the
    // proxy does not read, so the rule is kept here, before anything leaves.)
    if (!m.readOnly && (process.env[TEST_MODE_ENV] === "1" || ctx.env[TEST_MODE_ENV] === "1")) {
      log.push(`gRPC ${m.path} → not called: a test run`);
      return text(`Not called: this is a test run, and ${m.path} is not marked a read (idempotency_level = NO_SIDE_EFFECTS) — a test run changes nothing outside. Nothing was sent.`, true);
    }
    const max = m.serverStreaming ? grpc.maxMessages : 1;
    const got = await callOnce(ctx, m.path, [request], max, { unary: !m.serverStreaming });
    if ("refused" in got) {
      log.push(`gRPC ${m.path} → refused: ${got.refused}`);
      return text(`Refused: ${got.refused}`, true);
    }
    const { result, waited } = got;
    log.push(`gRPC ${m.path} → ${codeName(result.code)}${m.serverStreaming ? ` (${result.messages.length} messages${result.truncated ? ", cut" : ""})` : ""} (${Date.now() - started}ms)${waitNote(waited)}`);
    let said: string;
    try {
      said = answerText(m, result, decode, grpc.maxMessages);
    } catch (err) {
      if (!(err instanceof UndecodableAnswer)) throw err;
      log.push(`gRPC ${m.path} → an answer did not decode`);
      return text(`gRPC ${codeName(result.code)} — ${m.path}, but an answer message does not decode: ${err.message}`, true);
    }
    return text(ctx.keep(said, `${api.name}-${m.path.split("/").pop()}`), result.code !== 0);
  };

  if (grpc.protos.length || !grpc.reflection) {
    // Resolved host-side (attachGrpc) before the step; a caller that did not
    // (a laptop's direct call) resolves here, the same way.
    const late = grpc.resolved ? null : resolveGrpc(grpc, ctx.toolName);
    const methods = grpc.resolved ?? late!.methods;
    const descriptor = grpc.resolved ? grpc.descriptor : late!.descriptor;
    let root: Protobuf.Root | null = null;
    const rootNow = () => (root ??= rootOf(descriptor ?? {}));
    for (const m of methods) {
      let shape: Record<string, unknown> = {};
      let fields = "";
      try {
        const type = rootNow().lookupType(m.input);
        shape = requestShape(z, type);
        fields = messageText(type);
      } catch {
        continue; // resolved host-side, so a type that is gone here is a broken crossing: no tool
      }
      const description =
        `${m.description || `${m.service}/${m.name}`} — a gRPC ${m.serverStreaming ? "server-streaming " : ""}method on the ${api.name} API (${m.path}). ` +
        `The arguments are its request's fields (ProtoJSON: 64-bit integers as strings, bytes as base64, enums by name). ${auth}` +
        (m.serverStreaming ? ` The stream is read up to ${grpc.maxMessages} messages.` : "") +
        ctx.rateSentence + `\n\nRequest: ${m.input} { ${fields} }\nAnswer: ${m.output}`;
      tools.push({
        name: m.tool,
        method: m.readOnly ? "GET" : "POST",
        def: tool(m.tool, description, shape, async (args: Record<string, unknown>) => {
          const type = rootNow().lookupType(m.input);
          const json: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(args ?? {})) if (v !== undefined) json[k] = v;
          const enc = encodeRequest(type, json);
          if ("error" in enc) {
            log.push(`gRPC ${m.path} → refused: ${enc.error}`);
            return text(`Refused: the request does not fit ${m.input}: ${enc.error} — nothing was sent`, true);
          }
          const out = rootNow().lookupType(m.output);
          return run(m, enc.bytes, (b) => decodeAnswer(out, b));
        }),
      });
    }
    const listedNames = methods.slice(0, 40).map((m) => `  - \`${m.tool}\` — ${m.description || `${m.service}/${m.name}`}${m.serverStreaming ? " (server streaming)" : ""}`);
    const more = methods.length > 40 ? [`  - …and ${methods.length - 40} more`] : [];
    return {
      tools,
      promptLines: methods.length
        ? [
            `- **${api.name}** — ${api.description} gRPC at \`${where}\`. ${methods.length} method${methods.length === 1 ? "" : "s"}, each its own tool; nothing else on this server is reachable. Credentials are injected for you.`,
            ...listedNames,
            ...more,
            ...(api.guide ? [`  How to use it (from its tool.md):\n${api.guide}`] : []),
          ]
        : [`- **${api.name}** — unavailable this run: its .proto files and services:/methods: list resolved no method, so no tool is exposed. Report it as blocked; do not reach this server another way.`],
    };
  }

  // Reflection: the server describes itself, read once per step.
  const methodsName = ctx.toolName("methods");
  const callName = ctx.toolName("call");
  let read: { root: Protobuf.Root; methods: GrpcMethod[]; problems: string[] } | null = null;
  const reflected = async (): Promise<{ root: Protobuf.Root; methods: GrpcMethod[]; problems: string[] } | { error: string }> => {
    if (read) return read;
    const caller: Caller = async (path, request, max, timeoutMs) => {
      // What is left of the one discovery deadline (reflectRoot's, set from
      // the tool's timeout), counted from before the rate bucket.
      const got = await callOnce(ctx, path, [request], max, { deadline: Date.now() + (timeoutMs ?? (ctx.api.timeout ?? DEFAULT_GRPC_TIMEOUT_S) * 1000) });
      if ("refused" in got) return { code: 7, message: got.refused, messages: [], httpStatus: 0, headers: {}, trailers: {}, truncated: false, unsent: true };
      return got.result;
    };
    let got: Awaited<ReturnType<typeof reflectRoot>>;
    try {
      got = await reflectRoot(caller, grpc, (ctx.api.timeout ?? DEFAULT_GRPC_TIMEOUT_S) * 1000);
    } catch (err) {
      got = { error: `reflection: ${(err as Error).message.slice(0, 300)}` };
    }
    if ("error" in got) {
      log.push(`gRPC reflection → ${got.error}`);
      return got;
    }
    const { methods, problems } = methodsOfRoot(got.root, grpc, (m) => m, { typed: false });
    read = { root: got.root, methods, problems };
    log.push(`gRPC reflection → ${methods.length} methods`);
    return read;
  };
  tools.push({
    name: methodsName,
    method: "GET",
    def: tool(
      methodsName,
      `What the ${api.name} gRPC server offers, read from the server itself (gRPC server reflection): each method you may call with \`${callName}\`, ` +
        `with its request's fields. ${api.description}` + (api.guide ? `\n\nHow to use it (from its tool.md):\n${api.guide}` : ""),
      {},
      async () => {
        const got = await reflected();
        if ("error" in got) return text(got.error, true);
        const lines = got.methods.map((m) => {
          const input = got.root.lookupType(m.input);
          return `${m.service}/${m.name}${m.serverStreaming ? " (server streaming)" : ""}${m.description ? ` — ${m.description}` : ""}\n  request ${m.input} { ${messageText(input)} }\n  answer ${m.output}`;
        });
        const notes = got.problems.length ? `\n\nLeft out:\n${got.problems.map((p) => `- ${p}`).join("\n")}` : "";
        return text(ctx.keep(`${got.methods.length} method${got.methods.length === 1 ? "" : "s"} you may call:\n\n${lines.join("\n\n")}${notes}`, `${api.name}-methods`), false);
      },
    ),
  });
  tools.push({
    name: callName,
    method: "POST",
    def: tool(
      callName,
      `Call one method of the ${api.name} gRPC server, named as \`${methodsName}\` lists it (\`Service/Method\`), with its request as a JSON object ` +
        `(ProtoJSON). Only the methods \`${methodsName}\` lists can be called. ${auth}` + ctx.rateSentence,
      {
        method: z.string().describe("Service/Method, as the methods tool lists it"),
        request: z.record(z.string(), z.unknown()).optional().describe("The request message as JSON"),
      },
      async (args: { method: string; request?: Record<string, unknown> }) => {
        const got = await reflected();
        if ("error" in got) return text(got.error, true);
        const want = String(args.method ?? "").replace(/^\//, "");
        const exact = got.methods.filter((x) => `${x.service}/${x.name}` === want);
        const found = exact.length ? exact : got.methods.filter((x) => `${shortOf(x.service)}/${x.name}` === want);
        if (found.length > 1) return text(`Refused: ${want} names ${found.length} methods in different packages — give it as package.Service/Method (${found.map((x) => `${x.service}/${x.name}`).join(", ")}). Nothing was sent.`, true);
        const m = found[0];
        if (!m) {
          log.push(`gRPC call ${want} → refused: not offered`);
          return text(`Refused: ${want || "(no method)"} is not one of the methods this tool may call — list them with ${methodsName}. Nothing was sent.`, true);
        }
        const enc = encodeRequest(got.root.lookupType(m.input), args.request ?? {});
        if ("error" in enc) return text(`Refused: the request does not fit ${m.input}: ${enc.error} — nothing was sent`, true);
        const out = got.root.lookupType(m.output);
        return run(m, enc.bytes, (b) => decodeAnswer(out, b));
      },
    ),
  });
  return {
    tools,
    promptLines: [
      `- **${api.name}** — ${api.description} gRPC at \`${where}\`: \`${methodsName}\` lists what the server offers (by reflection)` +
        `${grpc.listed ? " under the tool file's services:/methods: list" : ""}, \`${callName}\` calls one. Credentials are injected for you.`,
    ],
  };
}
