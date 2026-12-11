import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-delrev-"));
process.env.FOLDRUN_DATA = root;
const { deliveryRevision, webhookDeliveryRevisionNow, hookOnOf } = await import("../src/delivery-revision.ts");
const { setSecret } = await import("../src/secrets.ts");
const { resolveHooks } = await import("../src/hooks.ts");

const ws = path.join(root, "acme", "workspaces", "desk");
const lib = path.join(root, "acme", "library");
function hook(name: string, on: string, code = "export default () => ({ start: true })", extra = "") {
  fs.mkdirSync(path.join(ws, "hooks", name), { recursive: true });
  fs.writeFileSync(path.join(ws, "hooks", name, "hook.md"), `---\non: ${on}\n${extra}---\n`);
  fs.writeFileSync(path.join(ws, "hooks", name, "run.mjs"), code);
}
const base = { signature: null, signingSecret: null, filter: null, idempotency: null, delivery: undefined, hooks: ["shape", "gate"] } as const;

test("the webhook door's fingerprint, worked out again from disk, matches while nothing changed", () => {
  hook("shape", "delivery");
  hook("gate", "start");
  const door = resolveHooks({ workspaceRoot: ws, libraryRoot: lib, names: ["shape"] });
  const atDoor = deliveryRevision(base, ["gate"], door.hooks, "");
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

test("a delivery hook that cannot be read gives a fingerprint no delivery has", () => {
  hook("shape", "delivery");
  hook("gate", "start");
  fs.rmSync(path.join(ws, "hooks", "shape", "run.mjs"));
  const a = webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  assert.notEqual(a, webhookDeliveryRevisionNow("acme", "desk", ws, lib, base));
  hook("shape", "delivery");
});
