// One door for every email: categories, preferences honoured at send time,
// and the RFC 8058 one-click unsubscribe token.
//
//   node --test tests/mail.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sendMail,
  unsubscribeToken,
  readUnsubscribeToken,
  unsubscribeHeaders,
  isRequiredCategory,
  MAIL_CATEGORIES,
} from "../src/mail.ts";
import { registerPlatform, resetPlatform } from "../src/platform.ts";

process.env.FOLDRUN_SECRET_KEY ??= "mail-test-install-key";

/** Every Resend call, answered 200; anything else is not expected here. */
function captureResend() {
  const sent: { to: unknown; subject: string; text: string; headers?: Record<string, string> }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    assert.match(String(url), /api\.resend\.com\/emails/);
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: "m1" }), { status: 200 });
  }) as typeof fetch;
  return { sent, restore: () => (globalThis.fetch = real) };
}

const mail = { key: "re_test", from: "foldrun <hello@foldrun.io>" };

test("the text preference is never an email category", async () => {
  const result = await sendMail({ tenant: "acme", mail, to: "a@example.test", subject: "Notice", text: "body", category: "texts" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.sent, []);
});

test("the categories: four required, five a person may refuse", () => {
  assert.deepEqual(MAIL_CATEGORIES.filter((c) => c.required).map((c) => c.id), ["security", "invites", "billing", "account"]);
  assert.deepEqual(MAIL_CATEGORIES.filter((c) => !c.required).map((c) => c.id), ["run-alerts", "approvals", "low-balance", "texts", "product-updates"]);
  assert.ok(MAIL_CATEGORIES.filter((c) => c.required).every((c) => c.why), "a required category says why");
  assert.equal(isRequiredCategory("security"), true);
  assert.equal(isRequiredCategory("run-alerts"), false);
});

test("an unsubscribe token reads back to who, what and which workspace", () => {
  const t = unsubscribeToken({ tenant: "acme", email: " Ops@Example.test ", category: "run-alerts", workspace: "seo-desk" });
  const r = readUnsubscribeToken(t);
  assert.ok("claim" in r, JSON.stringify(r));
  assert.equal(r.claim.tenant, "acme");
  assert.equal(r.claim.email, "ops@example.test", "the address is normalised");
  assert.equal(r.claim.category, "run-alerts");
  assert.equal(r.claim.workspace, "seo-desk");
});

test("a forged, altered or missing token is refused; an expired one says so", () => {
  const t = unsubscribeToken({ tenant: "acme", email: "a@example.test", category: "low-balance", workspace: null });
  const [payload, sig] = t.split(".");
  const other = Buffer.from(JSON.stringify({ t: "acme", e: "victim@example.test", c: "low-balance", w: null, x: Date.now() + 1e9 })).toString("base64url");
  assert.deepEqual(readUnsubscribeToken(`${other}.${sig}`), { error: "invalid token", status: 401 }, "a payload swapped under an old signature");
  assert.deepEqual(readUnsubscribeToken(`${payload}.${"A".repeat(sig.length)}`), { error: "invalid token", status: 401 });
  assert.deepEqual(readUnsubscribeToken("garbage"), { error: "invalid token", status: 401 });
  assert.equal((readUnsubscribeToken("") as { status: number }).status, 400);
  const old = unsubscribeToken({ tenant: "acme", email: "a@example.test", category: "low-balance", workspace: null, expiresAt: Date.now() - 1000 });
  const r = readUnsubscribeToken(old);
  assert.equal((r as { status: number }).status, 410);
  assert.match((r as { error: string }).error, /expired/);
});

test("a signature of the right length in characters but not in bytes is refused, not thrown", () => {
  const t = unsubscribeToken({ tenant: "acme", email: "a@example.test", category: "low-balance", workspace: null });
  const [payload, sig] = t.split(".");
  // "é" is two bytes: as many characters as the real signature, twice the bytes.
  assert.deepEqual(readUnsubscribeToken(`${payload}.${"é".repeat(sig.length)}`), { error: "invalid token", status: 401 });
  assert.deepEqual(readUnsubscribeToken(`${payload}.${"A".repeat(sig.length - 1)}é`), { error: "invalid token", status: 401 });
  assert.deepEqual(readUnsubscribeToken(`${payload}.${"+".repeat(sig.length)}`), { error: "invalid token", status: 401 }, "not base64url");
});

test("the RFC 8058 pair, only when the install knows its address", () => {
  const prev = process.env.FOLDRUN_PUBLIC_URL;
  try {
    delete process.env.FOLDRUN_PUBLIC_URL;
    assert.deepEqual(unsubscribeHeaders({ tenant: "acme", email: "a@example.test", category: "run-alerts", workspace: "w" }), {});
    process.env.FOLDRUN_PUBLIC_URL = "https://app.example.test/";
    const h = unsubscribeHeaders({ tenant: "acme", email: "a@example.test", category: "run-alerts", workspace: "w" });
    assert.match(h["List-Unsubscribe"], /^<https:\/\/app\.example\.test\/v1\/unsubscribe\?token=[^>]+>$/);
    assert.equal(h["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = prev;
  }
});

test("an optional mail is not sent to someone who turned it off — asked at send time, per workspace", async () => {
  const asked: unknown[][] = [];
  registerPlatform({
    mailPreference: async (tenant, email, category, workspace) => {
      asked.push([tenant, email, category, workspace]);
      return email !== "off@example.test";
    },
  });
  process.env.FOLDRUN_PUBLIC_URL = "https://app.example.test";
  const cap = captureResend();
  try {
    const r = await sendMail({ tenant: "acme", mail, to: "on@example.test, OFF@example.test", subject: "✗ publish failed", text: "body", category: "run-alerts", workspace: "desk" });
    assert.equal(r.ok, true);
    assert.deepEqual(r.sent, ["on@example.test"]);
    assert.deepEqual(r.suppressed, ["OFF@example.test"]);
    assert.deepEqual(asked, [["acme", "on@example.test", "run-alerts", "desk"], ["acme", "off@example.test", "run-alerts", "desk"]]);
    assert.equal(cap.sent.length, 1, "one copy, to the one who wants it");
    assert.equal(cap.sent[0].to, "on@example.test");
    assert.ok(cap.sent[0].headers?.["List-Unsubscribe"], "with its own unsubscribe");
    assert.match(cap.sent[0].html ?? "", />Stop run alerts from desk<\/a>/, "and in the HTML");
    assert.match(cap.sent[0].text, /Stop run alerts from desk: https:\/\/app\.example\.test\/unsubscribe\?token=/);
  } finally {
    cap.restore();
    resetPlatform();
    delete process.env.FOLDRUN_PUBLIC_URL;
  }
});

test("required mail is never held back and carries no unsubscribe", async () => {
  let asked = 0;
  registerPlatform({
    mailPreference: async () => {
      asked++;
      return false;
    },
  });
  process.env.FOLDRUN_PUBLIC_URL = "https://app.example.test";
  const cap = captureResend();
  try {
    const r = await sendMail({ tenant: "acme", mail, to: "me@example.test", subject: "Reset your password", text: "link", category: "security" });
    assert.equal(r.ok, true);
    assert.equal(asked, 0, "a required category is not even asked about");
    assert.equal(cap.sent.length, 1);
    assert.equal(cap.sent[0].headers, undefined);
    assert.doesNotMatch(cap.sent[0].text, /unsubscribe/i);
  } finally {
    cap.restore();
    resetPlatform();
    delete process.env.FOLDRUN_PUBLIC_URL;
  }
});

test("keyed optional copies have distinct keys and keep their full payload on retry", async (t) => {
  const createdAt = Date.now();
  const clock = t.mock.method(Date, "now", () => createdAt);
  const payloads = new Map<string, string>();
  const requests: { key: string; body: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const key = new Headers(init.headers).get("idempotency-key");
    assert.ok(key);
    const body = String(init.body);
    requests.push({ key, body });
    if (payloads.has(key) && payloads.get(key) !== body) return new Response("payload conflict", { status: 409 });
    payloads.set(key, body);
    if (requests.length === 2) throw new Error("timed out after acceptance");
    return new Response("{}", { status: 200 });
  });
  const to = ["one@example.test", "two@example.test"];
  const message = {
    tenant: "acme", mail, to, subject: "Run completed", text: "body", category: "run-alerts" as const,
    face: { origin: "https://app.example.test", cli: "foldrun", sender: () => mail },
    idempotency: { key: "run-event", createdAt },
  };
  const first = await sendMail(message);
  assert.equal(first.ok, false);
  assert.deepEqual(first.sent, [to[0]]);
  assert.equal(payloads.size, 2);
  for (const [index, { body }] of requests.entries()) {
    const payload = JSON.parse(body);
    const url = new URL(payload.headers["List-Unsubscribe"].slice(1, -1));
    const token = url.searchParams.get("token");
    const read = readUnsubscribeToken(token);
    assert.ok("claim" in read);
    assert.equal(read.claim.email, to[index]);
    assert.ok(payload.text.includes(`/unsubscribe?token=${token}`));
  }
  clock.mock.mockImplementation(() => createdAt + 60_000);
  const retried = await sendMail({ ...message, to: [...to].reverse(), idempotency: { ...message.idempotency } });
  assert.equal(retried.ok, true);
  assert.deepEqual(requests.slice(2).reverse(), requests.slice(0, 2));
});

test("a preference store that throws sends anyway — a missed alert is worse", async () => {
  registerPlatform({ mailPreference: async () => { throw new Error("db down"); } });
  const cap = captureResend();
  try {
    const r = await sendMail({ tenant: "acme", mail, to: "me@example.test", subject: "s", text: "t", category: "low-balance" });
    assert.equal(r.ok, true);
    assert.equal(cap.sent.length, 1);
  } finally {
    cap.restore();
    resetPlatform();
  }
});

test("every mail is posted in the layout, with its plain-text copy (FOL-536)", async () => {
  process.env.FOLDRUN_PUBLIC_URL = "https://app.example.test";
  const cap = captureResend();
  try {
    await sendMail({ tenant: "acme", mail, to: "me@example.test", subject: "Your sign-in code", text: "Your sign-in code: 123456\n\nIt works once.\n", category: "security" });
    const { html = "", text } = cap.sent[0];
    assert.match(html, /<!doctype html>[\s\S]*src="https:\/\/app\.example\.test\/mail\/foldrun\.png"/);
    assert.match(html, /letter-spacing:8px[^>]*>123456<\/div>/, "the code is the code box");
    assert.match(text, /123456[\s\S]*It works once\.[\s\S]*foldrun · foldrun\.io/);
    delete process.env.FOLDRUN_PUBLIC_URL;
    await sendMail({ tenant: "acme", mail, to: "me@example.test", subject: "s", text: "t", category: "security" });
    assert.doesNotMatch(cap.sent[1].html ?? "", /<img|border-radius:4px/, "no address: the name alone, no other brand's mark");
  } finally {
    cap.restore();
    delete process.env.FOLDRUN_PUBLIC_URL;
  }
});

test("too many mails in one second is waited out; a used-up quota or a bad request is not", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let calls = 0;
  const answers = (...list: [number, string, string?][]) => {
    calls = 0;
    globalThis.fetch = (async () => {
      const [status, body, after] = list[Math.min(calls++, list.length - 1)];
      return new Response(body, { status, headers: after ? { "retry-after": after } : {} });
    }) as typeof fetch;
  };
  const send = () => sendMail({ tenant: "acme", mail, to: "me@example.test", subject: "s", text: "t", category: "security" });
  const fast = '{"name":"rate_limit_exceeded"}';

  answers([429, fast, "0"], [429, fast, "0"], [200, "{}"]);
  const sent = await send();
  assert.deepEqual([sent.ok, sent.sent, sent.error, calls], [true, ["me@example.test"], undefined, 3]);

  answers([429, fast, "0"]);
  const refused = await send();
  assert.deepEqual([refused.ok, refused.status, refused.error, calls], [false, 429, fast, 3]);

  // Too fast, then no answer at all: the last try is what is reported.
  calls = 0;
  globalThis.fetch = (async () => {
    if (calls++) throw new Error("socket hang up");
    return new Response(fast, { status: 429, headers: { "retry-after": "0" } });
  }) as typeof fetch;
  const lost = await send();
  assert.deepEqual([lost.ok, lost.status, lost.error, calls], [false, undefined, "socket hang up", 2]);

  for (const once of [[429, '{"name":"daily_quota_exceeded"}', "0"], [429, fast, "3600"], [422, "bad address"]] as [number, string, string?][]) {
    answers(once);
    assert.equal((await send()).ok, false);
    assert.equal(calls, 1, once[1]);
  }
});
