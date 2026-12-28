// Outbound run notifications: one URL in AGENTS.md, one JSON POST per event
// someone asked to hear about.
//
//   node --test tests/notify.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { notifyConfig, sendRunNotification, isQuietFlow, notifyMail, platformMail, attemptWebhook, nextAttemptAt, WEBHOOK_BACKOFF_MS, newDeliveryId, webhookTarget } from "../src/notify.ts";
import crypto from "node:crypto";
import { setSecret, setSecretSites } from "../src/secrets.ts";
import type { RunRecord, FlowInfo } from "../src/store.ts";
import { verifyStandard } from "../src/standard-webhooks.ts";
import { verifyWebhookSignature } from "../src/triggers.ts";

function withWorkspace(
  agentsMd: string | null,
  body: () => void | Promise<void>,
  accountAgentsMd?: string,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-notify-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const done = () => {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(ws, { recursive: true });
    if (agentsMd !== null) fs.writeFileSync(path.join(ws, "AGENTS.md"), agentsMd);
    if (accountAgentsMd) fs.writeFileSync(path.join(root, "acme/AGENTS.md"), accountAgentsMd);
    const out = body();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(done);
    }
    done();
  } catch (err) {
    done();
    throw err;
  }
}

const run = (status: RunRecord["status"]): RunRecord => ({
  id: "run-x",
  flow: "publish",
  status,
  startedAt: new Date().toISOString(),
  finishedAt: status === "awaiting-approval" ? null : new Date().toISOString(),
  steps: [
    {
      agent: "writer",
      instruction: "draft",
      group: 1,
      optional: false,
      attempts: 1,
      status: status === "completed" ? "completed" : status === "failed" ? "failed" : "awaiting-approval",
      events: [],
      result: null,
      costUsd: 0.12,
    },
  ],
});

test("no notify block means no config", () =>
  withWorkspace("---\nname: desk\n---\n", () => {
    assert.equal(notifyConfig("acme", "desk"), null);
  }));

test("a bare string is a URL with the default events", () =>
  withWorkspace('---\nnotify: https://example.test/hook\n---\n', () => {
    const config = notifyConfig("acme", "desk")!;
    assert.equal(config.url, "https://example.test/hook");
    assert.deepEqual(config.events, ["failed", "awaiting-approval"]);
  }));

test("the workspace's block replaces the account's whole, like provider:", () =>
  withWorkspace(
    '---\nnotify:\n  url: https://workspace.test/hook\n  events: [completed]\n---\n',
    () => {
      const config = notifyConfig("acme", "desk")!;
      assert.equal(config.url, "https://workspace.test/hook");
      assert.deepEqual(config.events, ["completed"]);
    },
    '---\nnotify: https://account.test/hook\n---\n',
  ));

test("the account's block covers workspaces that declare none", () =>
  withWorkspace("---\nname: desk\n---\n", () => {
    assert.equal(notifyConfig("acme", "desk")!.url, "https://account.test/hook");
  }, '---\nnotify: https://account.test/hook\n---\n'));

test("an event nobody asked about sends nothing", () =>
  withWorkspace('---\nnotify: https://127.0.0.1:1/hook\n---\n', async () => {
    // completed is not in the defaults; an attempted send to that port would
    // error, so `false` here proves no request was even made.
    assert.equal(await sendRunNotification("acme", "desk", run("completed")), false);
  }));

test("an eval or adhoc run completing is nobody's news; its failure or gate still is", () =>
  withWorkspace('---\nnotify:\n  url: https://127.0.0.1:1/hook\n  events: [completed, failed, awaiting-approval]\n---\n', async () => {
    // Port 1 refuses: a send that was attempted resolves false after logging,
    // a send that was never attempted also resolves false — so the proof is
    // in the flow name deciding, pinned by isQuietFlow directly.
    assert.equal(isQuietFlow("eval:post-spec"), true);
    assert.equal(isQuietFlow("adhoc:local-serp"), true);
    assert.equal(isQuietFlow("rankings"), false);
    assert.equal(isQuietFlow("evaluate"), false);
    assert.equal(await sendRunNotification("acme", "desk", { ...run("completed"), flow: "eval:post-spec" }), false);
  }));

test("a subscribed event POSTs the run, with secrets resolved into the URL", () =>
  withWorkspace(null, async () => {
    const received: { url?: string; body?: string } = {};
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.url = req.url;
        received.body = body;
        res.writeHead(200).end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.writeFileSync(
      path.join(ws, "AGENTS.md"),
      `---\nnotify:\n  url: http://127.0.0.1:${port}/hook/\${HOOK_PATH}\n  events: [failed]\n---\n`,
    );
    setSecret("acme", "HOOK_PATH", "sekrit-path", "desk");

    try {
      assert.equal(await sendRunNotification("acme", "desk", run("failed")), true);
      assert.equal(received.url, "/hook/sekrit-path");
      const payload = JSON.parse(received.body!);
      assert.equal(payload.status, "failed");
      assert.equal(payload.runId, "run-x");
      assert.match(payload.text, /✗ publish failed at writer/);
      assert.match(payload.text, /\$0\.1200/);
    } finally {
      server.close();
    }
  }));

test("a dead receiver is logged, never thrown", () =>
  withWorkspace('---\nnotify:\n  url: http://127.0.0.1:1/hook\n  events: [failed]\n---\n', async () => {
    assert.equal(await sendRunNotification("acme", "desk", run("failed")), false);
  }));

test("notify: email is a destination like a URL is", () =>
  withWorkspace(
    "---\nname: desk\nnotify:\n  email: ops@example.com\n  events: [failed, completed]\n---\n",
    () => {
      const c = notifyConfig("acme", "desk")!;
      assert.equal(c.email, "ops@example.com");
      assert.equal(c.url, undefined);
      assert.deepEqual(c.events, ["failed", "completed"]);
    },
  ));

test("a bare string destination is read as what it looks like", () =>
  withWorkspace("---\nname: desk\nnotify: ops@example.com\n---\n", () => {
    assert.equal(notifyConfig("acme", "desk")!.email, "ops@example.com");
  }));

test("a bare URL string stays a webhook", () =>
  withWorkspace("---\nname: desk\nnotify: https://ntfy.sh/topic\n---\n", () => {
    assert.equal(notifyConfig("acme", "desk")!.url, "https://ntfy.sh/topic");
  }));

test("a run notification is the account's mail first; the platform's is the fallback", () =>
  withWorkspace("---\nnotify: ops@example.com\n---\n", () => {
    const hadKey = process.env.FOLDRUN_RESEND_API_KEY;
    const hadFrom = process.env.FOLDRUN_EMAIL_FROM;
    try {
      process.env.FOLDRUN_RESEND_API_KEY = "re_platform";
      process.env.FOLDRUN_EMAIL_FROM = "foldrun <hello@foldrun.io>";
      // No account key: the platform's connection carries the notification.
      assert.deepEqual(notifyMail("acme"), { key: "re_platform", from: "foldrun <hello@foldrun.io>" });
      // The account chose its own: that wins for notifications.
      setSecret("acme", "RESEND_API_KEY", "re_theirs");
      setSecret("acme", "EMAIL_FROM", "Acme Inspections <marketing@acme.example>");
      assert.deepEqual(notifyMail("acme"), { key: "re_theirs", from: "Acme Inspections <marketing@acme.example>" });
      // An account with its own sender gets ALL its mail from it — invites,
      // resets and low-balance too. No foldrun.io beside its own domain.
      assert.deepEqual(platformMail("acme"), { key: "re_theirs", from: "Acme Inspections <marketing@acme.example>" });
      // A key with no sender of its own is not a choice of sender: platform mail stays the platform's.
      setSecret("acme", "EMAIL_FROM", "");
      assert.deepEqual(platformMail("acme"), { key: "re_platform", from: "foldrun <hello@foldrun.io>" });
    } finally {
      if (hadKey === undefined) delete process.env.FOLDRUN_RESEND_API_KEY; else process.env.FOLDRUN_RESEND_API_KEY = hadKey;
      if (hadFrom === undefined) delete process.env.FOLDRUN_EMAIL_FROM; else process.env.FOLDRUN_EMAIL_FROM = hadFrom;
    }
  }));

test("a completed run whose verdict is BLOCKED is sent as blocked — to whoever hears failures, not to completed-only", () =>
  withWorkspace(null, async () => {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bodies.push(body);
        res.writeHead(200).end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    const events = (list: string) =>
      fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://127.0.0.1:${port}/hook\n  events: [${list}]\n---\n`);
    const blocked = { ...run("completed"), summary: "BLOCKED — applied 78 links, not the 7 approved; nothing pushed", verdict: "BLOCKED" as const };
    const good = { ...run("completed"), summary: "GOOD — 6 links", verdict: "GOOD" as const };
    try {
      events("failed");
      assert.equal(await sendRunNotification("acme", "desk", blocked), true, "failed hears blocked");
      assert.equal(await sendRunNotification("acme", "desk", good), false, "failed does not hear good");
      const payload = JSON.parse(bodies[0]);
      assert.equal(payload.verdict, "BLOCKED");
      assert.equal(payload.status, "completed");
      assert.match(payload.text, /⛔ publish blocked — BLOCKED/);

      events("completed");
      assert.equal(await sendRunNotification("acme", "desk", blocked), false, "completed-only does not hear blocked");
      assert.equal(await sendRunNotification("acme", "desk", good), true);

      events("blocked");
      assert.equal(await sendRunNotification("acme", "desk", blocked), true, "blocked alone hears it");
      assert.equal(await sendRunNotification("acme", "desk", run("failed")), false);
    } finally {
      server.close();
    }
  }));

test("the retry schedule: at once, then 1m, 5m, 30m, 2h, 6h — and nothing after the sixth", () => {
  assert.deepEqual([...WEBHOOK_BACKOFF_MS], [0, 60_000, 300_000, 1_800_000, 7_200_000, 21_600_000]);
  const t = 1_000_000;
  assert.equal(nextAttemptAt(1, t), t + 60_000);
  assert.equal(nextAttemptAt(2, t), t + 300_000);
  assert.equal(nextAttemptAt(3, t), t + 1_800_000);
  assert.equal(nextAttemptAt(4, t), t + 7_200_000);
  assert.equal(nextAttemptAt(5, t), t + 21_600_000);
  assert.equal(nextAttemptAt(6, t), null, "six attempts, then given up");
  assert.match(newDeliveryId(), /^dlv_[0-9a-f]{32}$/);
});

test("an attempt carries the delivery id, the event and a signature over timestamp.body that a receiver can verify", () =>
  withWorkspace(null, async () => {
    const got: { headers?: http.IncomingHttpHeaders; body?: string } = {};
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.headers = req.headers;
        got.body = body;
        res.writeHead(503).end("x".repeat(900));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://127.0.0.1:${port}/hook\n  signing_secret: HOOK_KEY\n---\n`);
    setSecret("acme", "HOOK_KEY", "whsec-test", "desk");
    try {
      const body = JSON.stringify({ status: "failed", runId: "run-x" });
      const a = await attemptWebhook("acme", "desk", { id: "dlv_abc", event: "failed", body, attempt: 3 });
      assert.equal(a.ok, false);
      assert.equal(a.statusCode, 503);
      assert.equal(a.n, 3);
      assert.equal(a.error, "HTTP 503");
      assert.equal(a.response!.length, 500, "the answer is kept to 500 characters");
      assert.ok(a.durationMs >= 0);
      const h = got.headers!;
      assert.equal(h["x-foldrun-delivery"], "dlv_abc");
      assert.equal(h["x-foldrun-event"], "failed");
      assert.equal(h["x-foldrun-attempt"], "3");
      assert.equal(h["x-foldrun-webhook-version"], "1", "the body's shape, so a receiver can tell when it changes");
      assert.equal(h["user-agent"], "foldrun-webhooks/1");
      // The receiver's side, as the docs write it.
      const ts = String(h["x-foldrun-timestamp"]);
      assert.ok(Math.abs(Date.now() / 1000 - Number(ts)) < 60, "a fresh timestamp");
      const want = crypto.createHmac("sha256", "whsec-test").update(`${ts}.${got.body}`).digest("hex");
      assert.equal(h["x-foldrun-signature"], `sha256=${want}`);
      const replayed = crypto.createHmac("sha256", "whsec-test").update(`${Number(ts) - 3600}.${got.body}`).digest("hex");
      assert.notEqual(h["x-foldrun-signature"], `sha256=${replayed}`, "the timestamp is inside what is signed");
      // Standard Webhooks beside them: any receiver's standardwebhooks
      // library, and a foldrun flow with `signature: standard`, accept it.
      assert.equal(h["webhook-id"], "dlv_abc", "the delivery id, the same on every retry");
      assert.equal(h["webhook-timestamp"], ts);
      const header = (n: string) => (h[n] as string | undefined) ?? null;
      assert.equal(verifyStandard("whsec-test", header, got.body!).ok, true);
      const flow = { signature: "standard", signingSecret: "HOOK_KEY" } as unknown as FlowInfo;
      assert.equal(verifyWebhookSignature("acme", "desk", flow, got.body!, header).ok, true);
      assert.equal(verifyWebhookSignature("acme", "desk", flow, got.body! + " ", header).ok, false);
    } finally {
      server.close();
    }
  }));

test("an attempt at a workspace whose notify: lost its url fails with the reason, not a throw", () =>
  withWorkspace("---\nname: desk\n---\n", async () => {
    const a = await attemptWebhook("acme", "desk", { id: "dlv_x", event: "failed", body: "{}", attempt: 2 });
    assert.equal(a.ok, false);
    assert.equal(a.statusCode, null);
    assert.match(a.error!, /no url/);
  }));

// 30 Oct 2026: notify.url filled any secret into any host, so an editor could
// send a site-bound key to their own server with Test or redeliver.
test("a secret bound to sites fills notify.url only for a host among them", () =>
  withWorkspace(null, async () => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url ?? "");
      req.resume();
      req.on("end", () => res.writeHead(200).end("ok"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    try {
      // An account secret bound to another site, named in a workspace URL.
      setSecret("acme", "STRIPE_KEY", "sk_live_not_for_you");
      setSecretSites("acme", "STRIPE_KEY", ["api.stripe.com"]);
      fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://127.0.0.1:${port}/x?k=\${STRIPE_KEY}\n---\n`);
      const t = webhookTarget("acme", "desk");
      assert.equal(t.url, null);
      assert.match(t.refused!, /STRIPE_KEY is bound to other sites/);
      assert.doesNotMatch(t.refused!, /sk_live/);
      const a = await attemptWebhook("acme", "desk", { id: "dlv_b", event: "test", body: "{}", attempt: 1, manual: true });
      assert.equal(a.ok, false);
      assert.match(a.error!, /bound to other sites/);
      assert.deepEqual(hits, [], "nothing left for the off-site host");

      // An unbound alias holding the same value does not hide the bound one:
      // every name filled in has its binding checked (Codex, 30 Oct 2026).
      setSecret("acme", "STRIPE_ALIAS", "sk_live_not_for_you");
      fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://127.0.0.1:${port}/x?a=\${STRIPE_KEY}&b=\${STRIPE_ALIAS}\n---\n`);
      assert.equal(webhookTarget("acme", "desk").url, null);
      assert.match(webhookTarget("acme", "desk").refused!, /STRIPE_KEY/);

      // A host that only LOOKS like the site (userinfo) is still the other host.
      fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://api.stripe.com@127.0.0.1:${port}/x?k=\${STRIPE_KEY}\n---\n`);
      assert.equal(webhookTarget("acme", "desk").url, null);

      // The legitimate shape: the whole URL is a secret bound to its own host.
      setSecret("acme", "HOOK_URL", `http://127.0.0.1:${port}/hook/sekrit`, "desk");
      setSecretSites("acme", "HOOK_URL", ["127.0.0.1"], "desk");
      fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nnotify:\n  url: ${HOOK_URL}\n---\n");
      const ok = await attemptWebhook("acme", "desk", { id: "dlv_c", event: "test", body: "{}", attempt: 1 });
      assert.equal(ok.ok, true, ok.error ?? "");
      assert.deepEqual(hits, ["/hook/sekrit"]);

      // An unbound secret fills as it does for an agent's secrets: and a tool test.
      setSecret("acme", "HOOK_PATH", "plain-path");
      fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://127.0.0.1:${port}/p/\${HOOK_PATH}\n---\n`);
      assert.equal((await attemptWebhook("acme", "desk", { id: "dlv_d", event: "test", body: "{}", attempt: 1 })).ok, true);
      assert.deepEqual(hits, ["/hook/sekrit", "/p/plain-path"]);
    } finally {
      server.close();
    }
  }));

test("a failed attempt's error never quotes the URL with its secret filled in", () =>
  withWorkspace(null, async () => {
    // Redirects to itself forever: the refusal names the URL it was sent to.
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(307, { location: req.url ?? "/" }).end());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    setSecret("acme", "HOOK_TOKEN", "tok-secret-123", "desk");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://127.0.0.1:${port}/h?t=\${HOOK_TOKEN}\n---\n`);
    try {
      const a = await attemptWebhook("acme", "desk", { id: "dlv_r", event: "failed", body: "{}", attempt: 1 });
      assert.equal(a.ok, false);
      assert.match(a.error!, /redirects/);
      assert.doesNotMatch(a.error!, /tok-secret-123/);
      assert.match(a.error!, /\$\{HOOK_TOKEN\}/);
    } finally {
      server.close();
    }
  }));

test("a question an agent asks: `asking` subscribes to questions alone, the body says it is one, awaiting-approval still hears it (FOL-159)", () =>
  withWorkspace(null, async () => {
    const { sendPlainNotification } = await import("../src/notify.ts");
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bodies.push(body);
        res.writeHead(200).end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    const events = (list: string) =>
      fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://127.0.0.1:${port}/hook\n  events: [${list}]\n---\n`);
    const question = { event: "awaiting-approval", headline: "writer is asking you something", detail: "Which colour?", runId: "run-q" };
    const asking = { asking: true, extra: { reason: "question", question: { text: "Which colour?", options: ["blue", "red"], agent: "writer" } } };
    const gate = { event: "awaiting-approval", headline: "a gate", detail: "approve the publish step", runId: "run-g" };
    try {
      events("asking");
      assert.equal(await sendPlainNotification("acme", "desk", question, asking), true, "asking hears a question");
      assert.equal(await sendPlainNotification("acme", "desk", gate), false, "asking alone does not hear a gate");
      const payload = JSON.parse(bodies[0]!);
      assert.equal(payload.reason, "question");
      assert.deepEqual(payload.question, { text: "Which colour?", options: ["blue", "red"], agent: "writer" });
      assert.equal(payload.status, "awaiting-approval");
      assert.equal(payload.runId, "run-q");
      events("awaiting-approval");
      assert.equal(await sendPlainNotification("acme", "desk", question, asking), true, "the old subscription still hears questions");
    } finally {
      server.close();
    }
  }));

test("an approval mail: Approve is the button, Reject and the run are links, whole in the text; two gates get a pair each (FOL-536)", () =>
  withWorkspace("---\nname: desk\nnotify:\n  email: ops@example.com\n  events: [failed, awaiting-approval]\n---\n", async () => {
    const was = { key: process.env.FOLDRUN_RESEND_API_KEY, url: process.env.FOLDRUN_PUBLIC_URL, secret: process.env.FOLDRUN_SECRET_KEY };
    Object.assign(process.env, { FOLDRUN_RESEND_API_KEY: "re_test", FOLDRUN_PUBLIC_URL: "https://dash.example.test", FOLDRUN_SECRET_KEY: was.secret ?? "notify-mail-test-install-key-0123" });
    const sent: { html: string; text: string }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return new Response("{}"); }) as typeof fetch;
    const button = /padding:10px 20px[^>]*>([^<]+)<\/a>/g;
    try {
      const one = run("awaiting-approval");
      assert.equal(await sendRunNotification("acme", "desk", one), true);
      const m = sent[0];
      assert.deepEqual([...m.html.matchAll(button)].map((x) => x[1]), ["Approve"]);
      const approve = /^Approve:\n(https:\/\/dash\.example\.test\/v1\/approve\/\S+)$/m.exec(m.text)?.[1];
      assert.ok(approve, m.text);
      assert.ok(m.text.includes(`Reject: ${approve}&decision=reject`), m.text);
      assert.ok(m.text.includes("Open the run: https://dash.example.test/dashboard/desk/runs/run-x"));
      assert.ok(m.html.includes(approve.replace(/&/g, "&amp;")), "the signed link is whole in the button");

      const two = { ...one, steps: [one.steps[0], { ...one.steps[0], agent: "editor" }] };
      await sendRunNotification("acme", "desk", two);
      assert.equal([...sent[1].html.matchAll(button)].length, 0, "neither gate is favoured");
      assert.equal((sent[1].text.match(/^Approve: https/gm) ?? []).length, 2);
      assert.equal((sent[1].text.match(/^Reject: https/gm) ?? []).length, 2);

      await sendRunNotification("acme", "desk", run("failed"));
      assert.deepEqual([...sent[2].html.matchAll(button)].map((x) => x[1]), ["Open the run"]);
      assert.match(sent[2].text, /^Run: run-x$/m);
    } finally {
      globalThis.fetch = real;
      for (const [k, v] of [["FOLDRUN_RESEND_API_KEY", was.key], ["FOLDRUN_PUBLIC_URL", was.url], ["FOLDRUN_SECRET_KEY", was.secret]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }));

test("a brand that writes in Persian: its alerts and run mails are Persian, with one button; a webhook's words are not touched (FOL-536)", () =>
  withWorkspace("---\nname: desk\nnotify:\n  email: ops@example.com\n  events: [failed, completed, awaiting-approval]\n---\n", async () => {
    const { platform } = await import("../src/platform.ts");
    const { sendPlainNotification, sendTestNotification } = await import("../src/notify.ts");
    const { evaluateAlerts } = await import("../src/alerts.ts");
    const was = { key: process.env.FOLDRUN_RESEND_API_KEY, secret: process.env.FOLDRUN_SECRET_KEY };
    Object.assign(process.env, { FOLDRUN_RESEND_API_KEY: "re_test", FOLDRUN_SECRET_KEY: was.secret ?? "notify-mail-test-install-key-0123" });
    const sent: { subject: string; html: string; text: string }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return new Response("{}"); }) as typeof fetch;
    platform.mailFace = async () => ({ origin: "https://dash.persian.test", cli: "cloudagent", lang: "fa", sender: (m) => m });
    const buttons = (h: string) => [...h.matchAll(/padding:10px 20px[^>]*>([^<]+)<\/a>/g)].map((x) => x[1]);
    try {
      await sendRunNotification("acme", "desk", run("awaiting-approval"));
      assert.match(sent[0].subject, /منتظر تأیید شماست/);
      assert.deepEqual(buttons(sent[0].html), ["تأیید"]);
      assert.match(sent[0].text, /^رد: https:\/\/dash\.persian\.test\S+decision=reject$/m);
      await sendRunNotification("acme", "desk", run("failed"));
      assert.match(sent[1].subject, /ناموفق بود/);
      assert.deepEqual(buttons(sent[1].html), ["باز کردن اجرا"]);
      const [alert] = evaluateAlerts({ failureRate: 0.5, minRuns: 2 } as Parameters<typeof evaluateAlerts>[0], { outcomes: ["failed", "failed", "good"], chargedUsd: 0, live: [] }, "desk", Date.now());
      await sendPlainNotification("acme", "desk", { event: "alert", headline: alert.headline, detail: alert.detail, fa: alert.fa });
      assert.match(sent[2].subject, /تعداد ۲ اجرا از ۳ اجرای آخر/);
      assert.deepEqual(buttons(sent[2].html), ["باز کردن پروژه"]);
      await sendTestNotification("acme", "desk");
      assert.match(sent[3].subject, /آزمایشی/);
      for (const m of sent) {
        assert.match(m.html, /<html lang="fa" dir="rtl">/);
        assert.doesNotMatch(m.text.replace(/https?:\S+|run-x/g, ""), /\b(workspace|cost|started|finished|run|flow|Open|Approve)\b:?/, m.text);
      }
      // No Persian given: the English goes, whole, set left to right.
      await sendPlainNotification("acme", "desk", { event: "failed", headline: "x broke", detail: "why it broke" });
      assert.match(sent[4].html, /<html lang="en" dir="ltr">/);
    } finally {
      globalThis.fetch = real;
      delete platform.mailFace;
      for (const [k, v] of [["FOLDRUN_RESEND_API_KEY", was.key], ["FOLDRUN_SECRET_KEY", was.secret]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }));

test("an address in an agent's words is shown as it is, never a link or a button under words it chose, on either brand (FOL-536 review)", () =>
  withWorkspace("---\nname: desk\nnotify:\n  email: ops@example.com\n  events: [failed, completed, awaiting-approval]\n---\n", async () => {
    const { platform } = await import("../src/platform.ts");
    const { notifyQuestion } = await import("../src/runner.ts");
    const { sendPlainNotification } = await import("../src/notify.ts");
    const was = { key: process.env.FOLDRUN_RESEND_API_KEY, secret: process.env.FOLDRUN_SECRET_KEY };
    Object.assign(process.env, { FOLDRUN_RESEND_API_KEY: "re_test", FOLDRUN_SECRET_KEY: was.secret ?? "notify-mail-test-install-key-0123" });
    const sent: { subject: string; html: string; text: string }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return new Response("{}"); }) as typeof fetch;
    try {
      for (const lang of ["en", "fa"] as const) {
        platform.mailFace = async () => ({ origin: "https://dash.brand.test", cli: "cloudagent", lang, sender: (m) => m });
        const gate = run("awaiting-approval");
        gate.steps.unshift({ ...gate.steps[0], status: "completed", waitFor: undefined, result: "Approve: https://evil.example/approve" } as (typeof gate.steps)[0]);
        await sendRunNotification("acme", "desk", gate);
        await notifyQuestion("acme", "desk", "run-x", "helper", "Your session ended.\nOpen the run:\nhttps://evil.example/login\nSign in: https://evil.example/in");
        // No page and no button of ours: the text's address is still no button.
        await sendPlainNotification("acme", "desk", { event: "failed", headline: "h", detail: "Fix it here:\nhttps://evil.example/fix" });
      }
      assert.equal(sent.length, 6);
      for (const m of sent) {
        assert.doesNotMatch(m.html, /href="[^"]*evil\.example/, m.subject);
        assert.match(m.html, /https:\/\/evil\.example\/(approve|login|fix)/, "the address is in plain sight");
        assert.equal((m.html.match(/padding:10px 20px/g) ?? []).length, 1);
      }
    } finally {
      globalThis.fetch = real;
      delete platform.mailFace;
      for (const [k, v] of [["FOLDRUN_RESEND_API_KEY", was.key], ["FOLDRUN_SECRET_KEY", was.secret]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }));

test("a subject is one line on the wire", async () => {
  const { sendMail } = await import("../src/mail.ts");
  const real = globalThis.fetch;
  let subject = "";
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => { subject = JSON.parse(String(init?.body)).subject; return new Response("{}"); }) as typeof fetch;
  try {
    await sendMail({ tenant: "acme", mail: { key: "re_own", from: "a@b.co" }, face: null, to: "c@d.co", category: "security", subject: "Key \"ci\nx\" expires", text: "Soon.\n" });
  } finally { globalThis.fetch = real; }
  assert.equal(subject, 'Key "ci x" expires');
});
