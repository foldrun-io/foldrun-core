// A team's mail wears its own face (CloudAgent plan, owner 6 Dec 2026: a
// CloudAgent team never sees foldrun): the platform's mailFace hook picks
// the sender, the address the mail's links go to and the CLI's word.
//
//   node --test tests/mail-face.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { sendMail } from "../src/mail.ts";
import { approvalLinks } from "../src/notify.ts";
import { registerPlatform, resetPlatform, type MailFace } from "../src/platform.ts";

process.env.FOLDRUN_SECRET_KEY ??= "mail-face-test-install-key";
process.env.FOLDRUN_PUBLIC_URL = "https://dash.foldrun.io";

function captureResend() {
  const sent: { from: string; text: string; headers?: Record<string, string>; key?: string }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "");
    sent.push({ ...JSON.parse(String(init?.body)), key: auth.replace(/^Bearer /, "") });
    return new Response(JSON.stringify({ id: "m1" }), { status: 200 });
  }) as typeof fetch;
  return { sent, restore: () => (globalThis.fetch = real) };
}

const install = { key: "re_install", from: "foldrun <hello@foldrun.io>" };
const cloudagent: MailFace = {
  origin: "https://dash.cloudagent.ir",
  cli: "cloudagent",
  sender: (m) => (m.key === install.key ? { ...m, from: "CloudAgent <hi@mail.cloudagent.ir>" } : m),
};

test("a CloudAgent team's optional mail: its sender, and its unsubscribe link on its own address", async (t) => {
  registerPlatform({ mailFace: async (tenant) => (tenant === "ca-team" ? cloudagent : null), mailPreference: async () => true });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  const r = await sendMail({ tenant: "ca-team", mail: install, to: "a@example.test", category: "low-balance", subject: "low", text: "body\n" });
  assert.equal(r.ok, true);
  assert.equal(cap.sent[0].from, "CloudAgent <hi@mail.cloudagent.ir>");
  assert.match(cap.sent[0].text, /https:\/\/dash\.cloudagent\.ir\/unsubscribe\?token=/);
  assert.match(cap.sent[0].headers?.["List-Unsubscribe"] ?? "", /https:\/\/dash\.cloudagent\.ir\/v1\/unsubscribe/);
  assert.doesNotMatch(JSON.stringify(cap.sent[0]), /foldrun/i);
});

test("another team's mail is exactly as before", async (t) => {
  registerPlatform({ mailFace: async (tenant) => (tenant === "ca-team" ? cloudagent : null), mailPreference: async () => true });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  await sendMail({ tenant: "acme", mail: install, to: "a@example.test", category: "low-balance", subject: "low", text: "body\n" });
  assert.equal(cap.sent[0].from, install.from);
  assert.match(cap.sent[0].text, /https:\/\/dash\.foldrun\.io\/unsubscribe\?token=/);
});

test("a team whose brand cannot be read gets no mail, never foldrun's", async (t) => {
  registerPlatform({ mailFace: async () => { throw new Error("brand record unreadable"); } });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  const r = await sendMail({ tenant: "ca-team", mail: install, to: "a@example.test", category: "security", subject: "s", text: "t" });
  assert.equal(r.ok, false);
  assert.equal(cap.sent.length, 0);
});

test("approval links go to the team's own address when one is given", () => {
  const run = { id: "r1", flow: "f", status: "awaiting-approval", steps: [{ index: 0, agent: "a", status: "awaiting-approval" }] } as never;
  const own = approvalLinks("ca-team", "ws", run, null, "https://dash.cloudagent.ir");
  assert.ok(own, "links are made");
  assert.match(own.approveUrl, /^https:\/\/dash\.cloudagent\.ir\//);
  const before = approvalLinks("acme", "ws", run, null);
  assert.ok(before);
  assert.match(before.approveUrl, /^https:\/\/dash\.foldrun\.io\//);
});

test("a face whose sender throws: no mail, an answer not an exception (Codex)", async (t) => {
  registerPlatform({ mailFace: async () => ({ ...cloudagent, sender: () => { throw new Error("no sender"); } }) });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  const r = await sendMail({ tenant: "ca-team", mail: install, to: "a@example.test", category: "security", subject: "s", text: "t" });
  assert.equal(r.ok, false);
  assert.equal(cap.sent.length, 0);
});

test("a face the caller already read is the one the mail wears; no second read (Codex)", async (t) => {
  let reads = 0;
  registerPlatform({ mailFace: async () => { reads++; throw new Error("would refuse"); }, mailPreference: async () => true });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  const r = await sendMail({ tenant: "ca-team", mail: install, face: cloudagent, to: "a@example.test", category: "low-balance", subject: "s", text: "t\n" });
  assert.equal(r.ok, true);
  assert.equal(reads, 0);
  assert.equal(cap.sent[0].from, "CloudAgent <hi@mail.cloudagent.ir>");
});

test("resetPlatform drops the mail face (Codex)", async () => {
  registerPlatform({ mailFace: async () => cloudagent });
  resetPlatform();
  const { platform } = await import("../src/platform.ts");
  assert.equal(platform.mailFace, undefined);
});

test("a face picks the From only: the credential stays the caller's (Codex r2, r3)", async (t) => {
  const was = process.env.FOLDRUN_RESEND_API_KEY;
  process.env.FOLDRUN_RESEND_API_KEY = "re_platform";
  t.after(() => (was === undefined ? delete process.env.FOLDRUN_RESEND_API_KEY : (process.env.FOLDRUN_RESEND_API_KEY = was)));
  registerPlatform({ mailFace: async () => ({ ...cloudagent, sender: () => ({ key: "re_platform", from: "CloudAgent <x@cloudagent.ir>" }) }), mailPreference: async () => true });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  const r = await sendMail({ tenant: "ca-team", mail: { key: "re_team_own", from: "Team <t@team.example>" }, to: "a@example.test", category: "low-balance", subject: "s", text: "t\n" });
  assert.equal(r.ok, true);
  assert.equal(cap.sent[0].key, "re_team_own", "sent on the caller's key");
});

test("the sender a mail went from is in its answer (Codex r2)", async (t) => {
  registerPlatform({ mailPreference: async () => true });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  const r = await sendMail({ tenant: "ca-team", mail: install, face: cloudagent, to: "a@example.test", category: "low-balance", subject: "s", text: "t\n" });
  assert.equal(r.from, "CloudAgent <hi@mail.cloudagent.ir>");
});

test("a face's origin with a trailing slash makes single-slash links; required mail reports its sender (Codex r3)", async (t) => {
  registerPlatform({ mailFace: async () => ({ ...cloudagent, origin: "https://dash.cloudagent.ir/" }), mailPreference: async () => true });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  const r = await sendMail({ tenant: "ca-team", mail: install, to: "a@example.test", category: "low-balance", subject: "s", text: "t\n" });
  assert.match(cap.sent[0].text, /https:\/\/dash\.cloudagent\.ir\/unsubscribe\?/);
  assert.equal(r.from, "CloudAgent <hi@mail.cloudagent.ir>");
  const req = await sendMail({ tenant: "ca-team", mail: install, to: "a@example.test", category: "security", subject: "s", text: "t" });
  assert.equal(req.from, "CloudAgent <hi@mail.cloudagent.ir>");
  const run = { id: "r1", flow: "f", status: "awaiting-approval", steps: [{ index: 0, agent: "a", status: "awaiting-approval" }] } as never;
  assert.match(approvalLinks("ca-team", "ws", run, null, "https://dash.cloudagent.ir/")!.approveUrl, /^https:\/\/dash\.cloudagent\.ir\/[^/]/);
});

test("FOL-539: a brand with its own mail account sends the install's mail on its own key, capped as the platform's; an account's own key is never swapped", async (t) => {
  const was = { a: process.env.FOLDRUN_RESEND_API_KEY, b: process.env.FOLDRUN_CLOUDAGENT_RESEND_API_KEY };
  process.env.FOLDRUN_RESEND_API_KEY = install.key;
  process.env.FOLDRUN_CLOUDAGENT_RESEND_API_KEY = "re_cloudagent";
  t.after(() => {
    for (const [k, v] of [["FOLDRUN_RESEND_API_KEY", was.a], ["FOLDRUN_CLOUDAGENT_RESEND_API_KEY", was.b]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
  const own: MailFace = { ...cloudagent, sender: (m) => (m.key === install.key ? { key: "re_cloudagent", from: "CloudAgent <hi@cloudagent.ir>" } : m) };
  // A face that offers a key that is not the install's is not followed.
  const rogue: MailFace = { ...cloudagent, sender: (m) => ({ key: "re_someone_else", from: m.from }) };
  registerPlatform({ mailFace: async (tenant) => (tenant === "ca-team" ? own : tenant === "rogue" ? rogue : null), mailPreference: async () => true });
  t.after(() => resetPlatform());
  const cap = captureResend();
  t.after(cap.restore);
  await sendMail({ tenant: "ca-team", mail: install, to: "a@example.test", category: "low-balance", subject: "low", text: "body\n" });
  assert.equal(cap.sent[0].key, "re_cloudagent");
  assert.equal(cap.sent[0].from, "CloudAgent <hi@cloudagent.ir>");
  await sendMail({ tenant: "ca-team", mail: { key: "re_team_own", from: "Team <t@team.test>" }, to: "a@example.test", category: "low-balance", subject: "low", text: "body\n" });
  assert.equal(cap.sent[1].key, "re_team_own");
  await sendMail({ tenant: "rogue", mail: install, to: "a@example.test", category: "low-balance", subject: "low", text: "body\n" });
  assert.equal(cap.sent[2].key, install.key);
  // The invite cap holds on CloudAgent's key as on the install's: more than ten at once is refused.
  const { platformMailAllowance } = await import("../src/mail.ts");
  assert.notEqual(platformMailAllowance("ca-team", "invites", "re_cloudagent"), Infinity);
  assert.equal(platformMailAllowance("ca-team", "invites", "re_team_own"), Infinity);
  const many = Array.from({ length: 11 }, (_, i) => `p${i}@example.test`);
  const r = await sendMail({ tenant: "ca-team", mail: { key: "re_cloudagent", from: "CloudAgent <hi@cloudagent.ir>" }, to: many, category: "invites", subject: "join", text: "body\n" });
  assert.equal(r.ok, false);
});

test("browser help sends one paid-wait notice on the correct brand without the site's details", async t => {
  const fs = await import("node:fs");
  const { notifyQuestion } = await import("../src/runner.ts");
  t.mock.method(Date, "now", () => Date.parse("2026-12-21T00:00:00.000Z"));
  const cap = captureResend();
  t.after(cap.restore);
  t.after(() => resetPlatform());
  const root = fs.mkdtempSync("/tmp/browser-mail-");
  const saved = { ...process.env };
  t.after(() => { process.env = saved; fs.rmSync(root, { recursive: true }); });
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RESEND_API_KEY = install.key;
  registerPlatform({ mailFace: async tenant => tenant === "ca" ? cloudagent : null, mailPreference: async () => true });
  for (const tenant of ["ca", "international"]) {
    const dir = `${root}/${tenant}/workspaces/desk`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/AGENTS.md`, "---\nnotify: {email: ed@example.test, events: [asking]}\n---\n");
    for (const deadlineAt of ["2026-12-21T00:00:00.000Z", "2026-12-21T00:05:00.000Z"])
      await notifyQuestion(tenant, "desk", "run-x", "agent", "site.invalid", ["secret"], undefined, { step: 1, deadlineAt });
  }
  assert.equal(cap.sent.length, 2);
  assert.match(cap.sent[0].text, /dash\.cloudagent\.ir/);
  assert.match(cap.sent[1].text, /dash\.foldrun\.io/);
  for (const m of cap.sent) {
    assert.match(m.text, /billing.*00:05:00.*#step-2/);
    assert.doesNotMatch(m.text, /site\.invalid|secret/);
  }
});
