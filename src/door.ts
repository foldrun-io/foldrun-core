// Delivery hooks (`on: webhook.before`): the customer's own code at a webhook's
// door, before any run exists. foldrun ships no rule per sender — a
// signature scheme, a GET handshake that echoes a challenge, an immediate
// reply the sender expects — the hook is all of them: it reads the request
// and answers refuse, respond, start, or respond and start.
//
// It is customer code running on foldrun's web servers, so it never runs
// as Node. It runs in QuickJS compiled to WebAssembly: no filesystem, no
// network, no process, no require — only the request, the secrets its
// hook.md names, and a few host helpers (hmac, hash, equal, base64). Each
// call is a fresh worker thread holding a fresh engine with a memory cap and
// an interrupt deadline; the worker itself is killed if the deadline is
// overrun, so a hook that loops cannot hold the web server's event loop.
// A cap on how many run at once turns a flood into 503s, not a stall.
//
// The answer is fail-closed: a hook that throws, times out, answers nothing
// or answers the wrong shape refuses the delivery.

import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import type { HookDef } from "./hooks.ts";

/** What a delivery hook is handed as its first argument. */
export interface DoorRequest {
  method: string;
  /** The public URL the sender called, query string included. */
  url: string;
  path: string;
  /** Query parameters, the first value of each. */
  query: Record<string, string>;
  /** The sender's headers, lower case, foldrun's own left out. */
  headers: Record<string, string>;
  /** The body as text; `bodyBase64` holds the exact bytes when they are not UTF-8. */
  body: string;
  bodyBase64?: string;
  /** A form-encoded body, every field in order — `form` keeps the first of each name. */
  formPairs: [string, string][] | null;
  form: Record<string, string> | null;
  /** A JSON body, parsed; null when it is not JSON. */
  json: unknown;
  /** The secrets its hook.md lists, by name. */
  secrets: Record<string, string>;
}

/** What the sender is answered with, when a hook says so. */
export interface DoorResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface DoorAnswer {
  ok: boolean;
  /** start the run (every hook that answered agreed). */
  start: boolean;
  /** The reply a hook chose; absent → foldrun's own. */
  respond?: DoorResponse;
  /** A refusal: its status and the reason (said to the sender). */
  refuse?: { status: number; reason: string };
  /** What the run is handed in place of the body, when a hook chose. */
  input?: string;
  /** Why the hook failed — a failure refuses. */
  failure?: string;
  /** Not run: too many delivery hooks running (this account's share, or the
   *  process's) — the sender is told to try again (503), not refused. */
  busy?: boolean;
  /** console.log lines, for a test and the trail. */
  logs: string[];
  ms: number;
}

export const DOOR_LIMITS = {
  timeoutDefaultSec: 1,
  timeoutMaxSec: 3,
  memoryMb: 64,
  /** Delivery hooks running at once in one process; past it, 503. */
  concurrent: 8,
  /** …and for one account (the key the caller passes), so one account's
   *  slow hooks never take the others' turns. */
  perKey: 2,
  /** The most of a body a delivery hook is handed; a flow with delivery
   *  hooks refuses a bigger delivery (413). */
  bodyBytes: 5 * 1024 * 1024,
  responseHeaders: 20,
  responseHeaderChars: 1024,
  responseBodyBytes: 64 * 1024,
  inputChars: 20_000,
  logLines: 50,
} as const;

/** The content types a hook may answer with: data, never a page. An HTML
 *  answer from the API's own origin would run script there. */
export const DOOR_CONTENT_TYPES = ["text/plain", "application/json", "application/xml", "text/xml", "application/x-www-form-urlencoded"];

/** Added to every reply a hook writes, whatever it asked for. */
export const DOOR_FIXED_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cache-control": "no-store",
};

/** Response headers a hook may never set, though they start x-: what a
 *  proxy in front (nginx's X-Accel-*, X-Sendfile), the framework (Next's
 *  middleware headers) or the platform (rate limits, request ids) would
 *  read as an instruction or as its own. */
const DENIED_HEADER = /^x-(foldrun-|accel-|sendfile|middleware-|nextjs-|forwarded-|real-ip|amz-|amzn-|ratelimit-|request-id|powered-by|frame-options|content-type-options|xss-|permitted-cross-domain|dns-prefetch|download-options|robots-tag)/;

let running = 0;
const runningBy = new Map<string, number>();

/** Whether another delivery hook may start now — in this process, and for
 *  `key` (an account) when given. */
export function doorBusy(key?: string): boolean {
  return running >= DOOR_LIMITS.concurrent || (key !== undefined && (runningBy.get(key) ?? 0) >= DOOR_LIMITS.perKey);
}

let wasm: Promise<WebAssembly.Module> | null = null;
/** The engine compiled once per process and handed to every worker, which
 *  instantiates it — no compile per delivery. */
function compiledEngine(variantPath: string): Promise<WebAssembly.Module> {
  wasm ??= WebAssembly.compile(fs.readFileSync(path.join(path.dirname(variantPath), "emscripten-module.wasm"))).catch((err) => {
    wasm = null;
    throw err;
  });
  return wasm;
}

function resolvePackages(): { core: string; variant: string } {
  const tries = [import.meta.url, path.join(process.cwd(), "index.js")];
  let last: unknown;
  for (const from of tries) {
    try {
      const req = createRequire(from);
      return { core: req.resolve("quickjs-emscripten-core"), variant: req.resolve("@jitl/quickjs-wasmfile-release-sync") };
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`the delivery-hook engine is not installed (${(last as Error)?.message ?? "quickjs-emscripten-core"})`);
}

// Runs inside the engine: the request a hook reads, from the wire string.
const BUILD_REQUEST = `(function (raw) {
  var r = JSON.parse(raw);
  var ct = String(r.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  var dec = function (x) { try { return decodeURIComponent(x.replace(/\\+/g, " ")); } catch (e) { return x; } };
  r.formPairs = null; r.form = null; r.json = null;
  if (ct === "application/x-www-form-urlencoded") {
    r.formPairs = r.body ? r.body.split("&").filter(function (p) { return p.length; }).map(function (p) {
      var i = p.indexOf("="); return i < 0 ? [dec(p), ""] : [dec(p.slice(0, i)), dec(p.slice(i + 1))];
    }) : [];
    r.form = {};
    r.formPairs.forEach(function (kv) { if (!Object.prototype.hasOwnProperty.call(r.form, kv[0])) Object.defineProperty(r.form, kv[0], { value: kv[1], enumerable: true, writable: true, configurable: true }); });
  }
  if (r.body && r.body.trim()) { try { r.json = JSON.parse(r.body); } catch (e) { r.json = null; } }
  return r;
})`;

// The worker: CommonJS, evaluated from this string, so it needs no file of
// its own next to a bundled server. It loads the engine by absolute path,
// runs one hook, posts one answer, and is thrown away — nothing it allocated
// is freed by hand, the thread's end frees it all.
const WORKER = String.raw`
const BUILD = ${JSON.stringify(BUILD_REQUEST)};
const { parentPort, workerData } = require("node:worker_threads");
const crypto = require("node:crypto");
const { newQuickJSWASMModuleFromVariant, newVariant, shouldInterruptAfterDeadline } = require(workerData.paths.core);
const variantMod = require(workerData.paths.variant);
(async () => {
  const logs = [];
  try {
    const base = variantMod.default ?? variantMod;
    const mod = await newQuickJSWASMModuleFromVariant(workerData.wasmModule ? newVariant(base, { wasmModule: workerData.wasmModule }) : base);
    const rt = mod.newRuntime();
    rt.setMemoryLimit(workerData.memoryMb * 1024 * 1024);
    rt.setMaxStackSize(512 * 1024);
    rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + workerData.timeoutMs));
    const vm = rt.newContext();
    const bytes = (v) => {
      if (v && typeof v === "object" && typeof v.base64 === "string") return Buffer.from(v.base64, "base64");
      if (v && typeof v === "object" && typeof v.hex === "string") return Buffer.from(v.hex, "hex");
      if (typeof v === "string") return Buffer.from(v, "utf8");
      throw new Error("a key or data is a string, {base64} or {hex}");
    };
    const enc = (b, e) => {
      const how = e || "hex";
      if (!["hex", "base64", "base64url"].includes(how)) throw new Error("encoding is hex, base64 or base64url");
      return b.toString(how);
    };
    const ALGS = ["sha1", "sha256", "sha512"];
    const fn = (name, impl) => vm.newFunction(name, (...args) => {
      try {
        const out = impl(...args.map((h) => vm.dump(h)));
        if (typeof out === "boolean") return out ? vm.true : vm.false;
        if (out === undefined) return vm.undefined;
        return vm.newString(String(out));
      } catch (e) {
        return { error: vm.newError(String(e && e.message || e)) };
      }
    });
    const helpers = vm.newObject();
    vm.setProp(helpers, "hmac", fn("hmac", (alg, key, data, e) => {
      if (!ALGS.includes(alg)) throw new Error("hmac: alg is sha1, sha256 or sha512");
      return enc(crypto.createHmac(alg, bytes(key)).update(bytes(data)).digest(), e);
    }));
    vm.setProp(helpers, "hash", fn("hash", (alg, data, e) => {
      if (!ALGS.includes(alg)) throw new Error("hash: alg is sha1, sha256 or sha512");
      return enc(crypto.createHash(alg).update(bytes(data)).digest(), e);
    }));
    vm.setProp(helpers, "equal", fn("equal", (a, b) => {
      const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""));
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    }));
    vm.setProp(helpers, "fromBase64", fn("fromBase64", (s) => Buffer.from(String(s), "base64").toString("utf8")));
    vm.setProp(helpers, "toBase64", fn("toBase64", (s) => Buffer.from(String(s), "utf8").toString("base64")));
    vm.setProp(helpers, "now", fn("now", () => String(Math.floor(Date.now() / 1000))));
    const consoleObj = vm.newObject();
    const log = fn("log", (...a) => { if (logs.length < workerData.logLines) logs.push(a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ").slice(0, 500)); });
    vm.setProp(consoleObj, "log", log);
    vm.setProp(consoleObj, "error", log);
    vm.setProp(vm.global, "console", consoleObj);

    const ns = vm.unwrapResult(vm.evalCode(workerData.code, "run.mjs", { type: "module" }));
    let exportsH = ns;
    const st0 = vm.getPromiseState(ns);
    if (st0.type === "fulfilled") exportsH = st0.value;
    else if (st0.type === "rejected") throw new Error("run.mjs did not load: " + JSON.stringify(vm.dump(st0.error)));
    const def = vm.getProp(exportsH, "default");
    if (vm.typeof(def) !== "function") throw new Error("run.mjs has no default export function — export default function (req, foldrun) { … }");
    // The request crosses as one string and is parsed in the engine: a key
    // such as __proto__ is an own property there (JSON.parse), and the form
    // and JSON views are built inside the hook's own memory, not the host's.
    // A start hook (on: run.before) is handed its input as plain JSON, parsed in the engine the same way.
    const build = vm.unwrapResult(vm.evalCode(workerData.plain ? "(function (raw) { return JSON.parse(raw); })" : BUILD));
    const reqH = vm.unwrapResult(vm.callFunction(build, vm.undefined, vm.newString(workerData.request)));
    let res = vm.unwrapResult(vm.callFunction(def, vm.undefined, reqH, helpers));
    const st = vm.getPromiseState(res);
    if (st.type === "pending") {
      rt.executePendingJobs();
      const again = vm.getPromiseState(res);
      if (again.type === "pending") throw new Error("the hook's promise did not settle (no I/O exists here; answer at once)");
      if (again.type === "rejected") throw new Error(JSON.stringify(vm.dump(again.error)));
      res = again.value;
    } else if (st.type === "rejected") throw new Error(JSON.stringify(vm.dump(st.error)));
    else if (st.type === "fulfilled" && st.value) res = st.value;
    parentPort.postMessage({ ok: true, answer: vm.dump(res), logs });
  } catch (e) {
    const msg = String(e && (e.message || e.name) || e);
    parentPort.postMessage({ ok: false, failure: /interrupted/i.test(msg) ? "timed out" : msg.slice(0, 500), logs });
  }
})();
`;

/** Run one delivery hook on one request. Never throws: a failure is an
 *  answer. `key` (the account) holds it to that account's share of the
 *  engine; past it, or past the process's, it is not run (`busy`). */
export async function runDoorHook(def: Pick<HookDef, "name" | "code" | "timeoutSec">, request: DoorRequest, opts: { key?: string } = {}): Promise<DoorAnswer> {
  // Busy before the request is made into text, and that inside the never-throws boundary (Codex S3 r1).
  if (doorBusy(opts.key)) return { ok: false, start: false, failure: "busy: too many webhook.before hooks running at once", logs: [], ms: 0, busy: true };
  let payload: string;
  try {
    payload = JSON.stringify(request);
  } catch (err) {
    return { ok: false, start: false, failure: `the request could not be handed to the hook (${(err as Error).message})`, logs: [], ms: 0 };
  }
  const r = await runInEngine(def, payload, { ...opts, plain: false });
  if (r.ok) return { ...readAnswer(r.answer), logs: r.logs, ms: r.ms };
  return { ok: false, start: false, failure: r.failure, logs: r.logs, ms: r.ms, ...(r.busy ? { busy: true } : {}) };
}

/** What one engine call gave back, before a hook kind's own answer is read. */
export type EngineResult = { ok: true; answer: unknown; logs: string[]; ms: number } | { ok: false; failure: string; logs: string[]; ms: number; busy?: boolean };

/** One hook's code in the sandbox (QuickJS in a worker thread), handed one
 *  JSON payload: delivery hooks (`plain: false`, the request views built in
 *  the engine) and start hooks (`plain: true`) alike. Never throws. The
 *  account's and the process's caps are shared by both kinds. `timeoutMs`
 *  narrows the hook's own timeout (a start chain's remaining budget). */
export async function runInEngine(def: Pick<HookDef, "name" | "code" | "timeoutSec">, payload: string, opts: { key?: string; plain: boolean; timeoutMs?: number; /** An absolute time (ms) past which nothing starts and the worker is ended (start hooks' chain, Codex S3 r3). */ deadline?: number }): Promise<EngineResult> {
  const started = Date.now();
  let timeoutMs = Math.max(1, Math.min(def.timeoutSec * 1000, DOOR_LIMITS.timeoutMaxSec * 1000, opts.timeoutMs ?? Infinity));
  const fail = (failure: string, logs: string[] = [], extra: { busy?: boolean } = {}): EngineResult => ({ ok: false, failure, logs, ms: Date.now() - started, ...extra });
  if (doorBusy(opts.key)) return fail("busy: too many webhook.before hooks running at once", [], { busy: true });
  let paths: { core: string; variant: string };
  let wasmModule: WebAssembly.Module | undefined;
  try {
    paths = resolvePackages();
    wasmModule = await compiledEngine(paths.variant).catch(() => undefined);
  } catch (err) {
    return fail((err as Error).message);
  }
  // Checked again: the compile above may have yielded to other deliveries.
  if (doorBusy(opts.key)) return fail("busy: too many webhook.before hooks running at once", [], { busy: true });
  // A compile that ate the caller's time starts no worker; one that ate some of it gets only what is left.
  if (opts.deadline !== undefined) {
    const left = opts.deadline - Date.now();
    if (left <= 0) return fail("out of time before the hook could start");
    timeoutMs = Math.max(1, Math.min(timeoutMs, left));
  }
  const key = opts.key;
  running++;
  if (key !== undefined) runningBy.set(key, (runningBy.get(key) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    running--;
    if (key !== undefined) {
      const n = (runningBy.get(key) ?? 1) - 1;
      if (n <= 0) runningBy.delete(key);
      else runningBy.set(key, n);
    }
  };
  return new Promise<EngineResult>((resolve) => {
    let done = false;
    let worker: Worker;
    let kill: ReturnType<typeof setTimeout> | undefined;
    const finish = (a: EngineResult) => {
      if (done) return;
      done = true;
      if (kill) clearTimeout(kill);
      release();
      void worker?.terminate().catch(() => {});
      resolve(a);
    };
    try {
      worker = new Worker(WORKER, {
        eval: true,
        workerData: { paths, wasmModule, code: def.code, request: payload, plain: opts.plain, timeoutMs, memoryMb: DOOR_LIMITS.memoryMb, logLines: DOOR_LIMITS.logLines },
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
        // A worker inherits the process environment unless told otherwise:
        // nothing of the platform's reaches even the thread.
        env: {},
        stdout: true,
        stderr: true,
      });
    } catch (err) {
      // A thread that cannot start (no memory, too many threads) is a
      // failure like any other — and gives its turn back.
      finish(fail(`the engine could not start (${(err as Error).message})`));
      return;
    }
    // The engine's own deadline interrupts a loop; this is for a worker that
    // never gets that far (the wasm still compiling under load) or hangs.
    // A start hook's caller is waiting within one budget for the whole chain: a shorter grace (S3).
    kill = setTimeout(() => finish(fail("timed out")), timeoutMs + (opts.plain ? 500 : 2000));
    worker.once("message", (m: { ok: boolean; answer?: unknown; failure?: string; logs: string[] }) => {
      finish(m.ok ? { ok: true, answer: m.answer, logs: m.logs, ms: Date.now() - started } : fail(m.failure ?? "failed", m.logs));
    });
    worker.once("error", (err: Error) => finish(fail(err.message)));
    worker.once("exit", (code) => finish(fail(`stopped (${code})`)));
  });
}

/** A hook's answer, checked and cut to what is allowed. Any other shape refuses. */
export function readAnswer(raw: unknown): Omit<DoorAnswer, "logs" | "ms"> {
  const bad = (why: string) => ({ ok: false, start: false, failure: `answered ${why} — return { start: true }, { refuse: "why" } or { respond: { status, headers, body }, start? }` });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("nothing usable");
  const a = raw as Record<string, unknown>;
  if (a.refuse !== undefined) {
    const status = typeof a.status === "number" && a.status >= 400 && a.status <= 499 ? Math.trunc(a.status) : 401;
    return { ok: true, start: false, refuse: { status, reason: String(a.refuse || "refused").slice(0, 300) } };
  }
  const out: Omit<DoorAnswer, "logs" | "ms"> = { ok: true, start: a.start === true };
  if (a.input !== undefined) {
    if (typeof a.input !== "string") return bad("an input that is not text");
    out.input = a.input.slice(0, DOOR_LIMITS.inputChars);
  }
  if (a.respond !== undefined) {
    const r = a.respond as Record<string, unknown>;
    if (!r || typeof r !== "object" || Array.isArray(r)) return bad("a respond that is not an object");
    const status = r.status === undefined ? 200 : Number(r.status);
    if (!Number.isInteger(status) || status < 200 || status > 599 || (status >= 300 && status < 400)) return bad(`status ${String(r.status)} (200–299 or 400–599)`);
    let body = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    // 204 and 205 carry no body: one given is a mistake, said as one.
    if ((status === 204 || status === 205) && body) return bad(`a body with status ${status} (it carries none)`);
    if (status === 204 || status === 205) body = "";
    if (Buffer.byteLength(body) > DOOR_LIMITS.responseBodyBytes) return bad(`a body over ${DOOR_LIMITS.responseBodyBytes / 1024} KB`);
    const headers: Record<string, string> = {};
    const given = (r.headers ?? {}) as Record<string, unknown>;
    if (typeof given !== "object" || Array.isArray(given)) return bad("headers that are not an object");
    if (Object.keys(given).length > DOOR_LIMITS.responseHeaders) return bad(`more than ${DOOR_LIMITS.responseHeaders} headers`);
    for (const [k0, v] of Object.entries(given)) {
      const k = k0.toLowerCase();
      // Printable ASCII only: anything else cannot be sent as a header and
      // would fail after the run had started.
      if (typeof v !== "string" || v.length > DOOR_LIMITS.responseHeaderChars || !/^[\x20-\x7e\t]*$/.test(v) || !/^[a-z0-9-]{1,64}$/.test(k)) return bad(`a header ${k0} that cannot be sent`);
      if (k === "content-type") {
        const base = v.split(";")[0]!.trim().toLowerCase();
        if (!DOOR_CONTENT_TYPES.includes(base)) return bad(`content-type ${base} (allowed: ${DOOR_CONTENT_TYPES.join(", ")})`);
        headers[k] = v;
      } else if (k.startsWith("x-") && !DENIED_HEADER.test(k)) headers[k] = v;
      else return bad(`header ${k0} (only content-type and x-… headers of your own; not a proxy's or the platform's)`);
    }
    if (!headers["content-type"]) headers["content-type"] = typeof r.body === "string" || r.body === undefined ? "text/plain; charset=utf-8" : "application/json";
    out.respond = { status, headers: { ...headers, ...DOOR_FIXED_HEADERS }, body };
  }
  if (!out.start && !out.respond) return bad("neither start nor respond");
  return out;
}

/** Every delivery hook of a flow, in order: the first refusal ends it; the
 *  first reply is kept; the run starts only if every hook said start. */
export async function runDoorHooks(
  defs: Pick<HookDef, "name" | "code" | "timeoutSec">[],
  requestFor: (def: Pick<HookDef, "name" | "code" | "timeoutSec">) => DoorRequest,
  opts: { key?: string } = {},
): Promise<DoorAnswer & { hook?: string }> {
  let start = true;
  let respond: DoorResponse | undefined;
  let input: string | undefined;
  const logs: string[] = [];
  let ms = 0;
  for (const def of defs) {
    const a = await runDoorHook(def, requestFor(def), opts);
    ms += a.ms;
    logs.push(...a.logs);
    if (!a.ok) return { ...a, logs, ms, hook: def.name };
    if (a.refuse) return { ...a, logs, ms, hook: def.name };
    start &&= a.start;
    respond ??= a.respond;
    if (a.input !== undefined) input = a.input;
  }
  return { ok: true, start, ...(respond ? { respond } : {}), ...(input !== undefined ? { input } : {}), logs, ms };
}

/** The request a delivery hook reads, as it crosses to the engine: the
 *  form and JSON views (`formPairs`, `form`, `json`) are built inside it.
 *  `headers` already stripped of foldrun's own (triggers.ts senderHeaders);
 *  `secrets` the hook's own. */
export function doorRequest(req: { method: string; url: string; headers: Record<string, string>; body: Buffer }, secrets: Record<string, string>): DoorRequest {
  const u = new URL(req.url);
  const query: Record<string, string> = {};
  for (const [k, v] of u.searchParams) if (!Object.prototype.hasOwnProperty.call(query, k)) query[k] = v;
  const text = req.body.toString("utf8");
  const exact = Buffer.from(text, "utf8").equals(req.body);
  return { method: req.method, url: req.url, path: u.pathname, query, headers: req.headers, body: text, ...(exact ? {} : { bodyBase64: req.body.toString("base64") }), formPairs: null, form: null, json: null, secrets };
}
