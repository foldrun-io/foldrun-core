import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-delrev-"));
process.env.FOLDRUN_DATA = root;
const { deliveryRevision, webhookDeliveryRevisionNow: nowOf, hookOnOf, hookSecretsUsed } = await import("../src/delivery-revision.ts");
const { webhookToken, rotateWebhook } = await import("../src/webhook.ts");
const { setSecretSites } = await import("../src/secrets.ts");
const await_selector = await import("../src/delivery-revision.ts");
const webhookDeliveryRevisionNow = (...a: Parameters<typeof nowOf>) => {
  const r = nowOf(...a);
  return "revision" in r ? r.revision : `UNREADABLE ${r.unreadable}`;
};
const { setSecret } = await import("../src/secrets.ts");
const { resolveHooks } = await import("../src/hooks.ts");

const ws = path.join(root, "acme", "workspaces", "desk");
const lib = path.join(root, "acme", "library");
function hook(name: string, on: string, code = "export default () => ({ start: true })", extra = "") {
  fs.mkdirSync(path.join(ws, "hooks", name), { recursive: true });
  fs.writeFileSync(path.join(ws, "hooks", name, "hook.md"), `---\non: ${on}\n${extra}---\n`);
  fs.writeFileSync(path.join(ws, "hooks", name, "run.mjs"), code);
}
const base = { name: "deb", signature: null, signingSecret: null, filter: null, idempotency: null, delivery: undefined, hooks: ["shape", "gate"] } as const;

test("the webhook door's fingerprint, worked out again from disk, matches while nothing changed", () => {
  hook("shape", "delivery");
  hook("gate", "start");
  const door = resolveHooks({ workspaceRoot: ws, libraryRoot: lib, names: ["shape"] });
  const atDoor = deliveryRevision(base, ["gate"], door.hooks, { token: webhookToken("acme", "desk", "deb"), ...hookSecretsUsed("acme", "desk", door.hooks[0]!) });
  assert.equal(webhookDeliveryRevisionNow("acme", "desk", ws, lib, base), atDoor);
  assert.equal(hookOnOf(ws, lib, "gate"), "start");
});

test("anything the door checks changes it: settings, the start/delivery split, a delivery hook's code, a signing secret's value", () => {
  hook("shape", "delivery");
  hook("gate", "start");
  const now = () => webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  const was = now();
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, { ...base, filter: { action: ["opened"] } }), was);
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, { ...base, idempotency: "x-id" }), was);
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, { ...base, delivery: "file" }), was);
  hook("shape", "delivery", "export default () => ({ start: true, input: 'x' })");
  assert.notEqual(now(), was, "a delivery hook's code");
  hook("shape", "delivery");
  assert.equal(now(), was);
  hook("gate", "delivery");
  assert.notEqual(now(), was, "a start hook that became a delivery hook");
  hook("gate", "start");
  const signed = { ...base, signature: "github", signingSecret: "GH_SECRET" } as const;
  setSecret("acme", "GH_SECRET", "one", "desk");
  const one = webhookDeliveryRevisionNow("acme", "desk", ws, lib, signed);
  assert.equal(webhookDeliveryRevisionNow("acme", "desk", ws, lib, signed), one);
  setSecret("acme", "GH_SECRET", "two", "desk");
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, signed), one, "a rotated signing secret");
  assert.ok(!one.includes("one") && !one.includes("two"));
});

test("a delivery hook that cannot be read says so (the scheduler waits, then refuses); one that is gone is a changed door", () => {
  hook("shape", "delivery");
  hook("gate", "start");
  const was = webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  fs.rmSync(path.join(ws, "hooks", "shape", "run.mjs"));
  assert.ok("unreadable" in nowOf("acme", "desk", ws, lib, base));
  fs.rmSync(path.join(ws, "hooks", "shape"), { recursive: true });
  const gone = webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  assert.notEqual(gone, was);
  assert.match(gone, /^missing:shape$/);
  hook("shape", "delivery");
});

test("a project hook whose hook.md is unreadable shadows the library's start hook of the name, as the resolver does", () => {
  hook("shape", "delivery");
  fs.mkdirSync(path.join(lib, "hooks", "gate"), { recursive: true });
  fs.writeFileSync(path.join(lib, "hooks", "gate", "hook.md"), "---\non: start\n---\n");
  fs.writeFileSync(path.join(lib, "hooks", "gate", "run.mjs"), "export default () => ({ allow: true })");
  hook("gate", "start");
  fs.rmSync(path.join(ws, "hooks", "gate", "hook.md"));
  assert.equal(hookOnOf(ws, lib, "gate"), null);
  assert.ok("unreadable" in nowOf("acme", "desk", ws, lib, base), "taken as a delivery hook, which cannot be read");
  hook("gate", "start");
  fs.rmSync(path.join(lib, "hooks"), { recursive: true });
});

test("filter: as the matcher reads it — key order is the same door, a date is its day, an unset secret is never a value", () => {
  const f = (filter: unknown) => deliveryRevision({ ...base, filter }, [], [], {});
  assert.equal(f({ a: [1], b: { c: 2, d: 3 } }), f({ b: { d: 3, c: 2 }, a: [1] }));
  assert.equal(f({ day: new Date("2026-10-01T00:00:00Z") }), f({ day: "2026-10-01" }));
  assert.notEqual(f({ day: new Date("2026-10-01T00:00:00Z") }), f({ day: "2026-10-01T00:00:00.000Z" }));
  const s = (v: string | null) => deliveryRevision(base, [], [], { "sign:K": v });
  assert.notEqual(s(null), s("\u0000unset"));
  assert.notEqual(s(null), s(""));
});

test("a rotated webhook token, and a hook secret newly bound to sites, are a changed door", () => {
  hook("shape", "delivery", "export default () => ({ start: true })", "secrets: [HOOK_KEY]\n");
  hook("gate", "start");
  setSecret("acme", "HOOK_KEY", "k", "desk");
  const was = webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  setSecretSites("acme", "HOOK_KEY", ["api.example.com"], "desk");
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, base), was, "the hook may not hold it any more");
  setSecretSites("acme", "HOOK_KEY", [], "desk");
  assert.equal(webhookDeliveryRevisionNow("acme", "desk", ws, lib, base), was);
  rotateWebhook("acme", "desk", "deb");
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, base), was, "the old URL's token");
  hook("shape", "delivery");
});

test("a filter that no delivery can have passed (cyclic, or past the size the matcher reads) is a changed door; infinity is not null", () => {
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.match(deliveryRevision({ ...base, filter: loop }), /^unsupported:/);
  assert.notEqual(deliveryRevision({ ...base, filter: { v: Infinity } }), deliveryRevision({ ...base, filter: { v: null } }));
  assert.notEqual(deliveryRevision({ ...base, filter: { v: Infinity } }), deliveryRevision({ ...base, filter: { v: { $number: "Infinity" } } }), "a literal map is not a number");
  assert.notEqual(deliveryRevision({ ...base, filter: { v: [1] } }), deliveryRevision({ ...base, filter: { v: { 0: 1 } } }));
  assert.notEqual(deliveryRevision({ ...base, filter: { v: "1" } }), deliveryRevision({ ...base, filter: { v: 1 } }));
});

test("where a chained or storage event must come from is part of its door", () => {
  const { selectorRevision } = await_selector;
  const st = { ...base, trigger: "storage", path: "incoming/" } as never;
  assert.notEqual(selectorRevision(st), selectorRevision({ ...(st as object), path: "approved/" } as never));
  const ch = { ...base, trigger: "flow", after: "build", on: "completed" } as never;
  assert.notEqual(selectorRevision(ch), selectorRevision({ ...(ch as object), on: "failed" } as never));
  assert.notEqual(selectorRevision({ ...base, trigger: "webhook" } as never), selectorRevision({ ...base, trigger: "email" } as never));
});

test("a stream's source is part of its door", () => {
  const sock = (url: string) => deliveryRevision({ ...base, socket: { protocol: "sse", url, headers: {}, query: {}, protocols: [], send: [], secrets: [] } as never }, [], [], {});
  assert.notEqual(sock("https://a.example/events"), sock("https://b.example/events"));
  const two = (secrets: string[]) => deliveryRevision({ ...base, socket: { protocol: "sse", url: "https://a.example/e", headers: {}, query: {}, protocols: [], send: [], secrets } as never }, [], [], {});
  assert.equal(two(["A", "B"]), two(["B", "A"]), "headers reordered: the same stream");
});
