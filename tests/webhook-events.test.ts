// FOL-683: every event notify.ts sends also goes to the account's webhook
// subscriptions (platform.publishEvent), from one list of event names, and a
// subscription's attempt is signed to the Standard Webhooks spec with its own
// secret.
//
//   node --test tests/webhook-events.test.ts

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-webhook-events-"));
process.env.FOLDRUN_DATA = root;
process.env.FOLDRUN_PUBLIC_URL = "https://app.example.test";

const { registerPlatform, platform } = await import("../src/platform.ts");
const { sendRunNotification, sendPlainNotification, attemptSubscriptionWebhook } = await import("../src/notify.ts");
const { WEBHOOK_EVENTS, WEBHOOK_EVENT_NAMES, webhookEventMatches, isWebhookEventFilter } = await import("../src/webhook-events.ts");
const { verifyStandard } = await import("../src/standard-webhooks.ts");
import type { RunRecord } from "../src/store.ts";

const published: { tenant: string; workspace: string; event: string; body: Record<string, unknown>; asking?: boolean }[] = [];
const before = platform.publishEvent;
registerPlatform({
  publishEvent: async (tenant, workspace, e) => {
    published.push({ tenant, workspace, event: e.event, body: JSON.parse(e.body), ...(e.asking ? { asking: true } : {}) });
  },
});
after(() => {
  registerPlatform({ publishEvent: before });
  fs.rmSync(root, { recursive: true, force: true });
});

fs.mkdirSync(path.join(root, "acme/workspaces/desk/flows"), { recursive: true });
// No notify: anywhere: subscriptions hear the events all the same.

const run = (over: Partial<RunRecord>): RunRecord => ({
  id: "run-1",
  flow: "publish",
  status: "failed",
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  steps: [{ agent: "writer", instruction: "x", group: 1, optional: false, attempts: 1, status: "failed", events: [], result: null, costUsd: 0 }],
  ...over,
}) as RunRecord;

test("the event list is one source: unique names, each with words, the filters apart", () => {
  assert.equal(new Set(WEBHOOK_EVENT_NAMES).size, WEBHOOK_EVENT_NAMES.length);
  for (const e of WEBHOOK_EVENTS) assert.ok(e.about.length > 5, e.name);
  for (const n of ["failed", "completed", "blocked", "awaiting-approval", "quarantined", "sla", "budget", "security", "room", "alert", "provider", "paused", "test"]) {
    assert.ok(WEBHOOK_EVENT_NAMES.includes(n), n);
  }
  assert.ok(isWebhookEventFilter("asking") && isWebhookEventFilter("*") && !isWebhookEventFilter("running"));
  assert.ok(webhookEventMatches(["*"], "failed"));
  assert.ok(!webhookEventMatches(["*"], "test"), "a test goes only to the subscription tested");
  assert.ok(webhookEventMatches(["asking"], "awaiting-approval", { asking: true }));
  assert.ok(!webhookEventMatches(["asking"], "awaiting-approval"));
  assert.ok(!webhookEventMatches(["completed"], "failed"));
});

test("a failed run is published with the notify: body, though the workspace has no notify:", async () => {
  published.length = 0;
  const sent = await sendRunNotification("acme", "desk", run({}));
  assert.equal(sent, false, "no notify: — nothing sent there");
  assert.equal(published.length, 1);
  assert.equal(published[0].event, "failed");
  assert.equal(published[0].workspace, "desk");
  assert.equal(published[0].body.runId, "run-1");
  assert.equal(published[0].body.status, "failed");
  assert.match(String(published[0].body.text), /publish failed at writer/);
});

test("a gate is published without approve and reject links", async () => {
  published.length = 0;
  fs.writeFileSync(path.join(root, "acme/workspaces/desk/AGENTS.md"), "---\nnotify:\n  url: http://127.0.0.1:9/hook\n  events: [awaiting-approval]\n---\n");
  try {
    await sendRunNotification("acme", "desk", run({ status: "awaiting-approval", finishedAt: null, steps: [{ agent: "publisher", instruction: "x", group: 1, optional: false, attempts: 0, status: "awaiting-approval", events: [], result: null, costUsd: 0 }] } as Partial<RunRecord>));
  } finally {
    fs.rmSync(path.join(root, "acme/workspaces/desk/AGENTS.md"));
  }
  assert.equal(published.length, 1);
  assert.equal(published[0].event, "awaiting-approval");
  assert.equal(published[0].body.approveUrl, undefined);
  assert.equal(published[0].body.links, undefined);
  assert.doesNotMatch(JSON.stringify(published[0].body), /\/v1\/approve\//);
});

test("a BLOCKED verdict is published as blocked; quiet and test runs are not published", async () => {
  published.length = 0;
  await sendRunNotification("acme", "desk", run({ status: "completed", summary: "BLOCKED — refused to push", steps: [] }));
  await sendRunNotification("acme", "desk", run({ status: "completed", flow: "eval:smoke", steps: [] }));
  await sendRunNotification("acme", "desk", run({ status: "completed", test: true, steps: [] } as Partial<RunRecord>));
  await sendRunNotification("acme", "desk", run({ status: "running" as RunRecord["status"], steps: [] }));
  assert.deepEqual(published.map((p) => p.event), ["blocked"]);
});

test("plain notifications are published, a question marked as asking", async () => {
  published.length = 0;
  await sendPlainNotification("acme", "desk", { event: "budget", headline: "80% spent", detail: "of the week" });
  await sendPlainNotification("acme", "desk", { event: "awaiting-approval", headline: "writer asks", detail: "which?" }, { asking: true, extra: { reason: "question" } });
  assert.deepEqual(published.map((p) => [p.event, p.asking ?? false]), [["budget", false], ["awaiting-approval", true]]);
  assert.equal(published[1].body.reason, "question");
});

test("a subscription attempt carries the delivery headers and a Standard Webhooks signature by its own secret", async () => {
  const seen: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const secret = "whsec_" + Buffer.from("a-subscription-secret-32-bytes!!").toString("base64");
  const body = JSON.stringify({ text: "hi", workspace: "desk", status: "failed" });
  const a = await attemptSubscriptionWebhook({ id: "whs_1", url: `http://127.0.0.1:${port}/in`, secret }, { id: "dlv_abc", event: "failed", body, attempt: 2 });
  server.close();
  assert.equal(a.ok, true);
  assert.equal(a.statusCode, 204);
  const h = seen[0].headers;
  assert.equal(h["x-foldrun-subscription"], "whs_1");
  assert.equal(h["x-foldrun-delivery"], "dlv_abc");
  assert.equal(h["x-foldrun-event"], "failed");
  assert.equal(h["x-foldrun-attempt"], "2");
  assert.equal(h["webhook-id"], "dlv_abc");
  assert.equal(seen[0].body, body);
  const v = verifyStandard(secret, (n) => (h[n] as string | undefined) ?? null, seen[0].body);
  assert.ok(v.ok, v.reason);
  // The secret's key is the base64 inside whsec_, as the spec's libraries read it.
  assert.ok(!verifyStandard("a-subscription-secret-32-bytes!!x", (n) => (h[n] as string | undefined) ?? null, seen[0].body).ok);
});

test("a subscription attempt follows no redirect: a 307 is a failed attempt and the body goes nowhere else", async () => {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    req.resume();
    if (req.url === "/in") res.writeHead(307, { location: "/elsewhere" }).end();
    else res.writeHead(204).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const secret = "whsec_" + Buffer.from("a-subscription-secret-32-bytes!!").toString("base64");
  const a = await attemptSubscriptionWebhook({ id: "whs_1", url: `http://127.0.0.1:${port}/in`, secret }, { id: "dlv_r", event: "failed", body: "{}", attempt: 1 });
  server.close();
  assert.equal(a.ok, false);
  assert.equal(a.statusCode, 307);
  assert.deepEqual(hits, ["/in"]);
});

test("an account-wide notice is published under no project, its body naming none", async () => {
  published.length = 0;
  await sendPlainNotification("acme", "desk", { event: "provider", headline: "a provider is down", detail: "anthropic: 503" }, { accountWide: true });
  assert.equal(published[0].workspace, "");
  assert.equal(published[0].body.workspace, null);
  assert.ok(!String(published[0].body.text).includes("desk"));
});
