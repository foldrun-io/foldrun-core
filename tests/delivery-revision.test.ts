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
const base = { name: "deb", trigger: "webhook", signature: null, signingSecret: null, filter: null, idempotency: null, delivery: undefined, hooks: ["shape", "gate"] } as const;

test("the webhook door's fingerprint, worked out again from disk, matches while nothing changed", () => {
  hook("shape", "webhook.before");
  hook("gate", "run.before");
  const door = resolveHooks({ workspaceRoot: ws, libraryRoot: lib, names: ["shape"] });
  const atDoor = deliveryRevision(base, ["gate"], door.hooks, { token: webhookToken("acme", "desk", "deb"), ...hookSecretsUsed("acme", "desk", door.hooks[0]!) });
  assert.equal(webhookDeliveryRevisionNow("acme", "desk", ws, lib, base), atDoor);
  assert.equal(hookOnOf(ws, lib, "gate"), "run.before");
});

test("anything the door checks changes it: settings, the start/delivery split, a delivery hook's code, a signing secret's value", () => {
  hook("shape", "webhook.before");
  hook("gate", "run.before");
  const now = () => webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  const was = now();
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, { ...base, filter: { action: ["opened"] } }), was);
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, { ...base, idempotency: "x-id" }), was);
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, { ...base, delivery: "file" }), was);
  hook("shape", "webhook.before", "export default () => ({ start: true, input: 'x' })");
  assert.notEqual(now(), was, "a delivery hook's code");
  hook("shape", "webhook.before");
  assert.equal(now(), was);
  hook("gate", "webhook.before");
  assert.notEqual(now(), was, "a start hook that became a delivery hook");
  hook("gate", "run.before");
  const signed = { ...base, signature: "github", signingSecret: "GH_SECRET" } as const;
  setSecret("acme", "GH_SECRET", "one", "desk");
  const one = webhookDeliveryRevisionNow("acme", "desk", ws, lib, signed);
  assert.equal(webhookDeliveryRevisionNow("acme", "desk", ws, lib, signed), one);
  setSecret("acme", "GH_SECRET", "two", "desk");
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, signed), one, "a rotated signing secret");
  assert.ok(!one.includes("one") && !one.includes("two"));
});

test("a delivery hook that cannot be read says so (the scheduler waits, then refuses); one that is gone is a changed door", () => {
  hook("shape", "webhook.before");
  hook("gate", "run.before");
  const was = webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  fs.rmSync(path.join(ws, "hooks", "shape", "run.mjs"));
  assert.ok("unreadable" in nowOf("acme", "desk", ws, lib, base));
  fs.rmSync(path.join(ws, "hooks", "shape"), { recursive: true });
  const gone = webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  assert.notEqual(gone, was);
  assert.match(gone, /^missing:shape$/);
  hook("shape", "webhook.before");
});

test("a project hook whose hook.md is unreadable shadows the library's start hook of the name, as the resolver does", () => {
  hook("shape", "webhook.before");
  fs.mkdirSync(path.join(lib, "hooks", "gate"), { recursive: true });
  fs.writeFileSync(path.join(lib, "hooks", "gate", "hook.md"), "---\non: run.before\n---\n");
  fs.writeFileSync(path.join(lib, "hooks", "gate", "run.mjs"), "export default () => ({ allow: true })");
  hook("gate", "run.before");
  fs.rmSync(path.join(ws, "hooks", "gate", "hook.md"));
  assert.equal(hookOnOf(ws, lib, "gate"), null);
  assert.ok("unreadable" in nowOf("acme", "desk", ws, lib, base), "taken as a delivery hook, which cannot be read");
  hook("gate", "run.before");
  fs.rmSync(path.join(lib, "hooks"), { recursive: true });
});

test("filter: as the matcher reads it — key order is the same door, a date is a date, an unset secret is never a value", () => {
  const f = (filter: unknown) => deliveryRevision({ ...base, filter }, [], [], {});
  assert.equal(f({ a: [1], b: { c: 2, d: 3 } }), f({ b: { d: 3, c: 2 }, a: [1] }));
  // A date and its text are not the same filter everywhere (starts_with wants a string): another door.
  assert.notEqual(f({ day: new Date("2026-10-01T00:00:00Z") }), f({ day: "2026-10-01" }));
  assert.notEqual(f({ day: new Date("2026-10-01T00:00:00Z") }), f({ day: "2026-10-01T00:00:00.000Z" }));
  const s = (v: string | null) => deliveryRevision(base, [], [], { "sign:K": v });
  const { signingUsed } = await_selector;
  assert.deepEqual(signingUsed("acme", "desk", { signature: null, signingSecret: "LEFTOVER" } as never), {}, "unsigned: a leftover secret is no check");
  assert.notEqual(s(null), s("\u0000unset"));
  assert.notEqual(s(null), s(""));
});

test("a rotated webhook token, and a hook secret newly bound to sites, are a changed door", () => {
  hook("shape", "webhook.before", "export default () => ({ start: true })", "secrets: [HOOK_KEY]\n");
  hook("gate", "run.before");
  setSecret("acme", "HOOK_KEY", "k", "desk");
  const was = webhookDeliveryRevisionNow("acme", "desk", ws, lib, base);
  setSecretSites("acme", "HOOK_KEY", ["api.example.com"], "desk");
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, base), was, "the hook may not hold it any more");
  setSecretSites("acme", "HOOK_KEY", [], "desk");
  assert.equal(webhookDeliveryRevisionNow("acme", "desk", ws, lib, base), was);
  rotateWebhook("acme", "desk", "deb");
  assert.notEqual(webhookDeliveryRevisionNow("acme", "desk", ws, lib, base), was, "the old URL's token");
  hook("shape", "webhook.before");
});

test("a filter that no delivery can have passed (cyclic, or past the size the matcher reads) is a changed door; infinity is not null", () => {
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.match(deliveryRevision({ ...base, filter: loop }), /^unsupported:/);
  assert.notEqual(deliveryRevision({ ...base, filter: { v: Infinity } }), deliveryRevision({ ...base, filter: { v: null } }));
  assert.notEqual(deliveryRevision({ ...base, filter: { v: Infinity } }), deliveryRevision({ ...base, filter: { v: { $number: "Infinity" } } }), "a literal map is not a number");
  assert.notEqual(deliveryRevision({ ...base, filter: { v: [1] } }), deliveryRevision({ ...base, filter: { v: { 0: 1 } } }));
  assert.notEqual(deliveryRevision({ ...base, filter: { v: "1" } }), deliveryRevision({ ...base, filter: { v: 1 } }));
  assert.equal(deliveryRevision({ ...base, filter: { v: -0 } }), deliveryRevision({ ...base, filter: { v: 0 } }), "-0 is 0 to the matcher");
});

test("where a chained or storage event must come from is part of its door (only the selectors its trigger reads); a header's case is not", () => {
  const { selectorRevision } = await_selector;
  const st = { ...base, trigger: "storage", path: "incoming/" } as never;
  assert.notEqual(selectorRevision(st), selectorRevision({ ...(st as object), path: "approved/" } as never));
  const ch = { ...base, trigger: "flow", after: "build", on: "completed" } as never;
  assert.notEqual(selectorRevision(ch), selectorRevision({ ...(ch as object), on: "failed" } as never));
  assert.notEqual(selectorRevision({ ...base, trigger: "webhook" } as never), selectorRevision({ ...base, trigger: "email" } as never));
  assert.equal(selectorRevision(st), selectorRevision({ ...(st as object), after: "leftover" } as never), "a storage flow never reads after:");
  const hs = (headers: Record<string, string>) => deliveryRevision({ ...base, socket: { protocol: "sse", url: "https://a.example/e", headers, query: {}, protocols: [], send: [], secrets: [] } as never });
  assert.equal(hs({ Authorization: "x" }), hs({ authorization: "x" }));
  const qs = (query: Record<string, string>) => deliveryRevision({ ...base, socket: { protocol: "sse", url: "https://a.example/e", headers: {}, query, protocols: [], send: [], secrets: [] } as never });
  assert.notEqual(qs({ a: "1", b: "2" }), qs({ b: "2", a: "1" }), "the query is written in its order");
  const storageWith = (extra: object) => selectorRevision({ ...base, trigger: "storage", path: "in/", ...extra } as never);
  assert.equal(storageWith({ signature: "hmac", signingSecret: "K" }), storageWith({}), "a webhook's settings are nothing to a storage flow");
});

test("a stream's source is part of its door", () => {
  const sock = (url: string) => deliveryRevision({ ...base, socket: { protocol: "sse", url, headers: {}, query: {}, protocols: [], send: [], secrets: [] } as never }, [], [], {});
  assert.notEqual(sock("https://a.example/events"), sock("https://b.example/events"));
  const two = (secrets: string[]) => deliveryRevision({ ...base, socket: { protocol: "sse", url: "https://a.example/e", headers: {}, query: {}, protocols: [], send: [], secrets } as never }, [], [], {});
  assert.equal(two(["A", "B"]), two(["B", "A"]), "headers reordered: the same stream");
});

test("a filter's lists are sets; a YAML date is not its text; a long value is compared by its hash", () => {
  assert.equal(deliveryRevision({ ...base, filter: { action: ["opened", "reopened"] } }), deliveryRevision({ ...base, filter: { action: ["reopened", "opened"] } }));
  assert.notEqual(deliveryRevision({ ...base, filter: { action: ["opened"] } }), deliveryRevision({ ...base, filter: { action: Array(33).fill("opened") } }), "repeats count against the matcher's limit");
  assert.notEqual(deliveryRevision({ ...base, filter: { d: { starts_with: new Date("2026-12-01") } } }), deliveryRevision({ ...base, filter: { d: { starts_with: "2026-12-01" } } }));
  const long = "x".repeat(100_000);
  const big = (tail: string) => deliveryRevision({ ...base, filter: { a: ["opened", long, long + tail] } });
  assert.equal(big("1"), big("1"), "a long value is compared by its hash: stable");
  assert.notEqual(big("1"), big("2"));
  assert.notEqual(big("\ud800"), big("\udc00"), "lone surrogates are not folded together");
});

test("an oauth2 credential: a provider's refresh-token rotation is the same credential, a new consent is not", async () => {
  const { setOAuth2Secret, getSecret, replaceOAuth2RefreshToken, credentialIdentity } = await import("../src/secrets.ts");
  setOAuth2Secret("acme", "FEED", { token_url: "https://auth.example.com/token", client_id: "c", refresh_token: "r1" }, "desk");
  const first = getSecret("acme", "FEED", "desk")!.value;
  assert.ok(replaceOAuth2RefreshToken("acme", "FEED", "desk", first, "r2"));
  const rotated = getSecret("acme", "FEED", "desk")!.value;
  assert.notEqual(rotated, first);
  assert.equal(credentialIdentity(rotated), credentialIdentity(first));
  setOAuth2Secret("acme", "FEED", { token_url: "https://auth.example.com/token", client_id: "c", refresh_token: "r2" }, "desk");
  assert.notEqual(credentialIdentity(getSecret("acme", "FEED", "desk")!.value), credentialIdentity(rotated), "set again: maybe another account");
  const { setSecret } = await import("../src/secrets.ts");
  const kept = JSON.parse(rotated.slice("@oauth2 ".length));
  setSecret("acme", "FEED", "@oauth2 " + JSON.stringify({ ...kept, refresh_token: "someone-else" }), "desk");
  assert.notEqual(credentialIdentity(getSecret("acme", "FEED", "desk")!.value), credentialIdentity(rotated), "a raw recipe keeping the old consent id is still a new consent");
  // Stored before consent ids: the record (where it is stored) and its client, not its current token…
  const before = (rt: string) => `@oauth2 ${JSON.stringify({ token_url: "https://auth.example.com/token", client_id: "c", refresh_token: rt })}`;
  assert.notEqual(credentialIdentity(before("a"), "workspace"), credentialIdentity(before("b"), "account"), "two records of one client: another grant");
  // …so its rotations (the same bytes an older proxy writes: nothing added) are the same credential.
  const { rotatedOAuth2Value } = await import("../src/secrets.ts");
  const once = rotatedOAuth2Value(before("a"), "a2");
  assert.equal(once, before("a2"), "byte for byte what a proxy from before consent ids writes");
  // Nothing tells its rotation from a reconnect to another account by a writer of then: a new grant, conservatively.
  assert.notEqual(credentialIdentity(once, "workspace"), credentialIdentity(before("a"), "workspace"));
  assert.notEqual(credentialIdentity(before("a"), "workspace"), credentialIdentity(before("a"), "account"), "and where it is stored still counts");
  const { tokenCacheKey } = await import("../src/secrets.ts");
  assert.equal(tokenCacheKey("oauth2", before("a")), tokenCacheKey("oauth2", before("a").replace(":", ": ")), "spacing is the same grant for the refresh cache");
});

test("a stream's headers that differ only in case are refused (which is sent would hang on their order); arrival readings never repeat", async () => {
  const { socketTriggerProblems } = await import("../src/socket-trigger.ts");
  const p = socketTriggerProblems({ trigger: "websocket", url: "wss://a.example/", headers: { Authorization: "Bearer ${A}", authorization: "Bearer ${B}" } });
  assert.ok(p.some((m) => /same header/.test(m)), p.join("; "));
  const nulled = socketTriggerProblems({ trigger: "websocket", url: "wss://a.example/", headers: { Authorization: null, authorization: "Bearer ${B}" } });
  assert.ok(!nulled.some((m) => /same header/.test(m)), "a null header is not sent: no clash");
  const { arrivalNow } = await import("../src/arrival.ts");
  const xs = Array.from({ length: 1000 }, () => arrivalNow());
  assert.ok(xs.every((x, i) => i === 0 || x > xs[i - 1]!));
});

test("a token exchange given its subjects looks them up there only: never the vault again, never made live on their own", async () => {
  const { materializeSecrets, setSecret } = await import("../src/secrets.ts");
  setSecret("acme", "SUBJ", "vault-subject-value", "desk");
  const tx = `@token-exchange ${JSON.stringify({ token_url: "https://127.0.0.1:1/token", client_id: "c", subject_secret: "SUBJ" })}`;
  // An empty map: the subject is missing as the caller read it, so the vault is not asked.
  await assert.rejects(materializeSecrets({ TX: tx }, { tenant: "acme", workspace: "desk", subjects: {} }), /subject SUBJ is not set/);
});

test("a captured subject is held to the sites its own record was bound to, not to whatever the vault says later", async () => {
  const { materializeSecrets } = await import("../src/secrets.ts");
  const tx = `@token-exchange ${JSON.stringify({ token_url: "https://auth.example.com/token", client_id: "c", subject_secret: "SUBJ2" })}`;
  // Captured as bound elsewhere: refused before any request, though the vault has no SUBJ2 at all now.
  await assert.rejects(
    materializeSecrets({ TX: tx }, { tenant: "acme", workspace: "desk", subjects: { SUBJ2: { value: "a-token-value", sites: ["other.example.com"] } } }),
    /bound to other\.example\.com/,
  );
});

test("a copy keeps its consent id; a copy with none is given one; a recipe the caller may store can always be stored again", async () => {
  const { setSecret, getSecret } = await import("../src/secrets.ts");
  const recipe = (extra: object) => `@oauth2 ${JSON.stringify({ token_url: "https://auth.example.com/token", client_id: "c", refresh_token: "r", ...extra })}`;
  // An id the vault made (taken from a stored grant) is kept by a copy…
  setSecret("acme", "ORIGINAL", recipe({}), "desk", "oauth2");
  const id = (JSON.parse(getSecret("acme", "ORIGINAL", "desk")!.value.slice("@oauth2 ".length)) as { consent: string }).consent;
  setSecret("acme", "COPY_A", recipe({ consent: id }), "desk", "oauth2", { keepConsent: true });
  assert.ok(getSecret("acme", "COPY_A", "desk")!.value.includes(`"consent":"${id}"`));
  // …one that only looks like it (a UUID written into a recipe before ids) is not.
  const typed = "0b9c3a52-6f1e-4c39-9d2a-1f2e3d4c5b6a";
  setSecret("acme", "COPY_T", recipe({ consent: typed }), "desk", "oauth2", { keepConsent: true });
  assert.ok(!getSecret("acme", "COPY_T", "desk")!.value.includes(typed));
  const { credentialIdentity } = await import("../src/secrets.ts");
  const legacyTyped = (rt: string) => recipe({ consent: typed, refresh_token: rt });
  assert.notEqual(credentialIdentity(legacyTyped("a"), "workspace"), credentialIdentity(legacyTyped("b"), "workspace"), "untracked: its token counts");
  setSecret("acme", "COPY_C", recipe({ consent: "x".repeat(5000) }), "desk", "oauth2", { keepConsent: true });
  assert.ok(!getSecret("acme", "COPY_C", "desk")!.value.includes("xxxx"), "not an id the vault makes: replaced");
  setSecret("acme", "COPY_B", recipe({}), "desk", "oauth2", { keepConsent: true });
  assert.match(getSecret("acme", "COPY_B", "desk")!.value, /"consent":"[0-9a-f-]{36}\.[0-9a-f]{16}"/, "stored before ids: given one");
  const near = recipe({ scope: "x".repeat(8192 - recipe({ scope: "" }).length) });
  assert.equal(near.length, 8192);
  setSecret("acme", "NEAR", near, "desk", "oauth2");
  const stored = getSecret("acme", "NEAR", "desk")!.value;
  assert.ok(stored.length > 8192, "the vault's id on top");
  setSecret("acme", "NEAR", stored, "desk", "oauth2", { keepConsent: true });
});

test("given a snapshot of the subjects, an exchange uses it alone: not env, not the vault", async () => {
  const { materializeSecrets } = await import("../src/secrets.ts");
  const tx = `@token-exchange ${JSON.stringify({ token_url: "https://auth.example.com/token", client_id: "c", subject_secret: "SUBJ3" })}`;
  await assert.rejects(materializeSecrets({ TX: tx, SUBJ3: "an-env-token" }, { tenant: "acme", workspace: "desk", subjects: {} }), /subject SUBJ3 is not set/);
});

test("identities are tagged by kind: a plain value never reads as a grant's identity; an oversized non-recipe is refused as written", async () => {
  const { credentialIdentity, setSecret } = await import("../src/secrets.ts");
  const legacy = `@oauth2 ${JSON.stringify({ token_url: "https://auth.example.com/token", client_id: "c", refresh_token: "r" })}`;
  const id = credentialIdentity(legacy, "workspace");
  assert.notEqual(credentialIdentity(id), id, "the identity itself stored as a plain value is another credential");
  assert.throws(() => setSecret("acme", "PAD", `@oauth2 [${" ".repeat(9000)}]`, "desk", "oauth2"), /too long/);
});

test("a consent field that is not the vault's id is a grant from before ids: told apart by where it is stored", async () => {
  const { credentialIdentity } = await import("../src/secrets.ts");
  const v = (rt: string) => `@oauth2 ${JSON.stringify({ token_url: "https://auth.example.com/token", client_id: "c", consent: "mine", refresh_token: rt })}`;
  assert.notEqual(credentialIdentity(v("a"), "account"), credentialIdentity(v("b"), "workspace"));
});

test("a watch's address is in its revision; a large accepted stream still has a stable one; the arrival clock is one per process", async () => {
  const { deliveryRevision } = await import("../src/delivery-revision.ts");
  const w = (url: string) => ({ name: "w", trigger: "watch", url, steps: [] }) as never;
  assert.notEqual(deliveryRevision(w("https://a.example/")), deliveryRevision(w("https://b.example/")));
  const query = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`k${i}`, "v"]));
  const big = { name: "s", trigger: "websocket", steps: [], socket: { url: "wss://a.example/", headers: {}, query, secrets: [] } } as never;
  assert.equal(deliveryRevision(big), deliveryRevision(big), "stable, never a fresh refusal");
  assert.ok(!String(deliveryRevision(big)).startsWith("unsupported:"));
  const a = await import("../src/arrival.ts");
  // A second copy of the module, as a second bundle loads it (the built test runs from .js).
  const b = await import(new URL(`../src/arrival.${import.meta.url.endsWith(".js") ? "js" : "ts"}?copy`, import.meta.url).href);
  const xs = Array.from({ length: 200 }, (_, i) => (i % 2 ? a : b).arrivalNow());
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i]! > xs[i - 1]!, "two copies of the module share the clock");
});

test("an OAuth refresh's health note is told whose it is, never the subjects the caller gave", async () => {
  const { registerPlatform, resetPlatform } = await import("../src/platform.ts");
  const { materializeSecrets } = await import("../src/secrets.ts");
  const seen: unknown[] = [];
  registerPlatform({ noteOAuthRefresh: async (ctx: unknown) => void seen.push(ctx) } as never);
  try {
    const rec = `@oauth2 ${JSON.stringify({ token_url: "https://127.0.0.1:1/token", client_id: "c", refresh_token: "r" })}`;
    await materializeSecrets({ T: rec }, { tenant: "acme", workspace: "desk", subjects: { S: { value: "secret-subject", sites: [] } } }).catch(() => {});
    assert.ok(seen.length >= 1);
    assert.ok(!JSON.stringify(seen).includes("secret-subject"));
    assert.deepEqual(seen[0], { tenant: "acme", workspace: "desk" });
  } finally {
    resetPlatform();
  }
});

test("a hook folder that cannot be looked at, or a vault that cannot be read, is unreadable — never a changed door", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { webhookDeliveryRevisionNow } = await import("../src/delivery-revision.ts");
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "fr-hooks-"));
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "fr-lib-"));
  fs.mkdirSync(path.join(ws, "hooks"), { recursive: true });
  fs.chmodSync(path.join(ws, "hooks"), 0o000);
  try {
    if (process.getuid?.() === 0) return; // root looks through any mode
    const r = webhookDeliveryRevisionNow("acme", "desk", ws, lib, { name: "f", trigger: "webhook", hooks: ["guard"] } as never);
    assert.ok("unreadable" in r, JSON.stringify(r));
  } finally {
    fs.chmodSync(path.join(ws, "hooks"), 0o755);
  }
});

test("a vault file that cannot be read is unreadable for the recheck, not secrets removed", async () => {
  const fs = await import("node:fs");
  const { vaultFilePath, vaultReadable, setSecret } = await import("../src/secrets.ts");
  const { webhookDeliveryRevisionNow } = await import("../src/delivery-revision.ts");
  setSecret("vaultcheck", "CHECK_KEY", "v");
  const file = vaultFilePath("vaultcheck");
  const before = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "{ not json");
  try {
    assert.equal(vaultReadable("vaultcheck"), false);
    const r = webhookDeliveryRevisionNow("vaultcheck", "desk", "/nonexistent-ws", "/nonexistent-lib", { name: "f", trigger: "webhook", signature: "github", signingSecret: "CHECK_KEY" } as never);
    assert.ok("unreadable" in r, "a signed door reads the vault: asked again later");
    const unsigned = webhookDeliveryRevisionNow("vaultcheck", "desk", "/nonexistent-ws", "/nonexistent-lib", { name: "f", trigger: "webhook" } as never);
    assert.ok("revision" in unsigned, "a door that reads no secret is not held up by the vault");
  } finally {
    fs.writeFileSync(file, before);
  }
  assert.equal(vaultReadable("vaultcheck"), true);
});
