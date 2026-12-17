// webhook.before hooks (on: webhook.before): customer code at a webhook's door, in a
// WebAssembly engine on a throwaway worker — refuse, respond, start — with
// nothing of Node or the platform in reach.

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoorHook, runDoorHooks, readAnswer, doorRequest, DOOR_FIXED_HEADERS } from "../src/door.ts";
import { readHookDef, runHook, type HookDef } from "../src/hooks.ts";

const def = (code: string, timeoutSec = 1) => ({ name: "door", code, timeoutSec });
const req = (over: Partial<Parameters<typeof doorRequest>[0]> = {}, secrets: Record<string, string> = {}) =>
  doorRequest({ method: "POST", url: "https://api.foldrun.dev/v1/inbound/webhook_example?token=t&x=1", headers: { "content-type": "application/x-www-form-urlencoded" }, body: Buffer.from("B=2&A=1&A=3"), ...over }, secrets);

test("the request a hook reads: query, form in order and by first name, JSON, exact bytes — built inside the engine", async () => {
  const r = req();
  assert.deepEqual(r.query, { token: "t", x: "1" });
  assert.equal(req({ body: Buffer.from([0xff, 0x00]) }).bodyBase64, "/wA=");
  const view = async (rq: ReturnType<typeof req>) => JSON.parse((await runDoorHook(def("export default (r) => ({ respond: { body: JSON.stringify({ p: r.formPairs, f: r.form, j: r.json }) } })"), rq)).respond!.body);
  assert.deepEqual(await view(r), { p: [["B", "2"], ["A", "1"], ["A", "3"]], f: { B: "2", A: "1" }, j: null });
  assert.deepEqual(await view(req({ body: Buffer.from("a=x+y%20z&b") })), { p: [["a", "x y z"], ["b", ""]], f: { a: "x y z", b: "" }, j: null });
  assert.deepEqual(await view(req({ headers: { "content-type": "application/json" }, body: Buffer.from('{"a":1}') })), { p: null, f: null, j: { a: 1 } });
});

test("a __proto__ key in the body or form is an own property, not a prototype", async () => {
  const a = await runDoorHook(def("export default (r) => ({ respond: { body: JSON.stringify([Object.getPrototypeOf(r.form) === Object.prototype, Object.keys(r.form), ({}).polluted === undefined]) } })"),
    req({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: Buffer.from("__proto__=x&polluted=1") }));
  const j = await runDoorHook(def("export default (r) => ({ respond: { body: JSON.stringify([Object.getPrototypeOf(r.json) === Object.prototype, ({}).polluted === undefined]) } })"),
    req({ headers: { "content-type": "application/json" }, body: Buffer.from('{"__proto__":{"polluted":1}}') }));
  assert.deepEqual(JSON.parse(j.respond!.body), [true, true]);
  assert.deepEqual(JSON.parse(a.respond!.body), [true, ["__proto__", "polluted"], true]);
});

test("one account's share: past perKey running at once it is busy, others still run", async () => {
  const slow = def("export default () => { const t = Date.now(); while (Date.now() - t < 600) {} return { start: true }; }", 2);
  const mine = [runDoorHook(slow, req(), { key: "acct-a" }), runDoorHook(slow, req(), { key: "acct-a" })];
  await new Promise((r) => setTimeout(r, 50));
  const third = await runDoorHook(slow, req(), { key: "acct-a" });
  assert.equal(third.busy, true);
  const other = runDoorHook(def("export default () => ({ start: true })"), req(), { key: "acct-b" });
  assert.equal((await other).start, true, "another account is not held up");
  for (const a of await Promise.all(mine)) assert.equal(a.start, true);
  assert.equal((await runDoorHook(slow, req(), { key: "acct-a" })).start, true, "the share comes back");
});

test("start, refuse, respond — and respond with start", async () => {
  assert.deepEqual((await runDoorHook(def("export default () => ({ start: true })"), req())).start, true);
  const r = await runDoorHook(def('export default () => ({ refuse: "bad signature", status: 403 })'), req());
  assert.equal(r.ok, true);
  assert.deepEqual(r.refuse, { status: 403, reason: "bad signature" });
  const echo = await runDoorHook(def('export default (req) => ({ respond: { status: 200, body: req.query.x } })'), req());
  assert.equal(echo.start, false);
  assert.equal(echo.respond?.body, "1");
  assert.equal(echo.respond?.headers["content-type"], "text/plain; charset=utf-8");
  for (const [k, v] of Object.entries(DOOR_FIXED_HEADERS)) assert.equal(echo.respond?.headers[k], v);
  const both = await runDoorHook(def('export default () => ({ start: true, input: "only this", respond: { headers: { "content-type": "text/xml" }, body: "<Response/>" } })'), req());
  assert.equal(both.start, true);
  assert.equal(both.input, "only this");
  assert.equal(both.respond?.headers["content-type"], "text/xml");
});

test("a signature checked with the host helpers and the hook's own secret", async () => {
  const secret = "s3cret";
  const r0 = req();
  const sig = crypto.createHmac("sha1", secret).update(r0.url + "A1A3B2").digest("base64");
  const code = `export default function (req, foldrun) {
    const pairs = [...req.formPairs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const want = foldrun.hmac("sha1", req.secrets.KEY, req.url + pairs.map(([k, v]) => k + v).join(""), "base64");
    return foldrun.equal(want, req.headers["x-signature"]) ? { start: true } : { refuse: "bad signature" };
  }`;
  const good = await runDoorHook(def(code), req({ headers: { "content-type": "application/x-www-form-urlencoded", "x-signature": sig } }, { KEY: secret }));
  assert.equal(good.start, true, JSON.stringify(good));
  const bad = await runDoorHook(def(code), req({ headers: { "content-type": "application/x-www-form-urlencoded", "x-signature": "nope" } }, { KEY: secret }));
  assert.equal(bad.refuse?.reason, "bad signature");
  // a base64 key (Svix's whsec_ secret is base64 bytes)
  const k = Buffer.from("rawkeybytes").toString("base64");
  const want = crypto.createHmac("sha256", Buffer.from(k, "base64")).update("id.1.body").digest("base64");
  const sv = await runDoorHook(def(`export default (req, f) => ({ respond: { body: f.hmac("sha256", { base64: "${k}" }, "id.1.body", "base64") } })`), req());
  assert.equal(sv.respond?.body, want);
});

test("fail closed: a throw, a loop, nothing, the wrong shape, no default export", async () => {
  const t0 = Date.now();
  const loop = await runDoorHook(def("export default () => { for (;;) {} }"), req());
  assert.equal(loop.ok, false);
  assert.equal(loop.failure, "timed out");
  assert.ok(Date.now() - t0 < 4000, "cut off near its deadline");
  for (const code of ['export default () => { throw new Error("x") }', "export default () => undefined", "export default () => ({ go: 1 })", "const x = 1;", "export default () => ({ respond: { status: 302 } })"]) {
    const a = await runDoorHook(def(code), req());
    assert.equal(a.ok, false, code);
    assert.equal(a.start, false, code);
  }
  const mem = await runDoorHook(def('export default () => { const a = []; for (;;) a.push("x".repeat(1e5)); }', 3), req());
  assert.equal(mem.ok, false);
});

test("nothing of Node or the platform is in reach", async () => {
  process.env.DOOR_TEST_SECRET = "leak";
  const probe = `export default () => ({ respond: { body: JSON.stringify({
    process: typeof process, require: typeof require, fetch: typeof fetch, XMLHttpRequest: typeof XMLHttpRequest,
    env: typeof process !== "undefined" && process.env ? process.env.DOOR_TEST_SECRET : null }) } })`;
  const a = await runDoorHook(def(probe), req());
  assert.deepEqual(JSON.parse(a.respond!.body), { process: "undefined", require: "undefined", fetch: "undefined", XMLHttpRequest: "undefined", env: null });
  const imp = await runDoorHook(def('import fs from "node:fs"; export default () => ({ start: true })'), req());
  assert.equal(imp.ok, false);
  delete process.env.DOOR_TEST_SECRET;
});

test("what a reply may carry: data types only, own x- headers, no redirects or cookies", () => {
  assert.equal(readAnswer({ respond: { headers: { "content-type": "text/html" }, body: "<script>" } }).ok, false);
  assert.equal(readAnswer({ respond: { headers: { "set-cookie": "a=1" } } }).ok, false);
  assert.equal(readAnswer({ respond: { headers: { location: "https://evil" } } }).ok, false);
  assert.equal(readAnswer({ respond: { headers: { "x-foldrun-x": "1" } } }).ok, false);
  assert.equal(readAnswer({ respond: { headers: { "x-mine": "a\r\nb" } } }).ok, false);
  assert.equal(readAnswer({ respond: { body: "x".repeat(70_000) } }).ok, false);
  assert.equal(readAnswer({ respond: { headers: { "X-Mine": "1" } } }).respond?.headers["x-mine"], "1");
  for (const h of ["x-accel-redirect", "X-Accel-Buffering", "x-sendfile", "x-middleware-rewrite", "x-nextjs-cache", "x-forwarded-for", "x-real-ip", "x-amz-meta", "x-ratelimit-limit", "x-request-id"]) {
    assert.equal(readAnswer({ respond: { headers: { [h]: "/internal" } } }).ok, false, h);
  }
  assert.equal(readAnswer({ respond: { headers: { "x-mine": "caf\u00e9" } } }).ok, false, "not ASCII");
  assert.equal(readAnswer({ respond: { headers: { "x-mine": "a\u0000b" } } }).ok, false, "a NUL");
  assert.equal(readAnswer({ respond: { headers: { "x-mine": "x".repeat(2000) } } }).ok, false, "too long");
  assert.equal(readAnswer({ respond: { status: 204, body: "x" } }).ok, false);
  assert.equal(readAnswer({ respond: { status: 204 } }).respond?.body, "");
  assert.equal(readAnswer({ respond: { body: { a: 1 } } }).respond?.headers["content-type"], "application/json");
  assert.deepEqual(readAnswer({ refuse: "x", status: 200 }).refuse, { status: 401, reason: "x" });
});

test("several hooks: the first refusal ends it, the first reply is kept, start only if all agree", async () => {
  const a = await runDoorHooks([def('export default () => ({ start: true, respond: { body: "one" } })'), def('export default () => ({ start: true, respond: { body: "two" } })')], () => req());
  assert.equal(a.start, true);
  assert.equal(a.respond?.body, "one");
  const b = await runDoorHooks([def("export default () => ({ start: true })"), def('export default () => ({ respond: { body: "no start" } })')], () => req());
  assert.equal(b.start, false);
  const c = await runDoorHooks([def('export default () => ({ refuse: "no" })'), def("export default () => { throw 1 }")], () => req());
  assert.equal(c.refuse?.reason, "no");
  assert.equal(c.hook, "door");
});

test("hook.md: on: webhook.before, its own timeout bounds; never spawned as a step's process", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-door-"));
  const h = path.join(dir, "sig");
  fs.mkdirSync(h);
  fs.writeFileSync(path.join(h, "run.mjs"), "export default () => ({ start: true })");
  fs.writeFileSync(path.join(h, "hook.md"), "---\non: webhook.before\nsecrets: [KEY]\n---\n");
  const d = readHookDef(h, "workspace") as HookDef;
  assert.equal(d.on, "webhook.before");
  assert.equal(d.timeoutSec, 1);
  fs.writeFileSync(path.join(h, "hook.md"), "---\non: webhook.before\ntimeout: 10\n---\n");
  assert.match((readHookDef(h, "workspace") as { error: string }).error, /1 to 3 for a webhook.before hook/);
  const spawned = await runHook(d, {}, { cwd: dir, env: {} });
  assert.equal(spawned.ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("doorSecrets: a plain key is handed over; a bound, mail-sender, structured or missing one is not", async () => {
  const { setSecret, setSecretSites } = await import("../src/secrets.ts");
  const { doorSecrets } = await import("../src/triggers.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-door-secrets-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "default", "workspaces", "w"), { recursive: true });
    setSecret("default", "SIGNING_KEY", "k1", "w");
    setSecret("default", "API_KEY", "k2", "w");
    setSecretSites("default", "API_KEY", ["api.example.com"], "w");
    assert.deepEqual(doorSecrets("default", "w", ["SIGNING_KEY"]), { secrets: { SIGNING_KEY: "k1" } });
    assert.match((doorSecrets("default", "w", ["API_KEY"]) as { error: string }).error, /bound to api\.example\.com/);
    assert.match((doorSecrets("default", "w", ["NOPE"]) as { error: string }).error, /not set/);
    assert.match((doorSecrets("default", "w", ["RESEND_API_KEY"]) as { error: string }).error, /mail sender/);
  } finally {
    process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
