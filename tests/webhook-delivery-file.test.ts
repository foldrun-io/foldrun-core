// delivery: file — a webhook run is handed the whole request at
// inputs/webhook.json so the customer's own code can check a signature
// foldrun has no scheme for (Twilio, Svix/Resend…). The file keeps what the
// sender sent and drops what is foldrun's; it is held like any input.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { webhookDeliveryFile, WEBHOOK_DELIVERY_FILE } from "../src/triggers.ts";
import { holdRunInputBytes, holdRunInputs, releaseRunInputs, stageRunInputs, listStorage, readIndex, RUN_INPUTS_PREFIX } from "../src/storage.ts";
import { parseFlow, workspaceDir } from "../src/store.ts";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";

let root: string;
const T = "default";
const W = "demo";
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-delivery-"));
  process.env.FOLDRUN_DATA = root;
  delete process.env.FOLDRUN_STORAGE_DRIVER;
  fs.mkdirSync(workspaceDir(T, W), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir(T, W), "AGENTS.md"), "---\nname: demo\n---\n");
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});

const TOKEN = "hooktoken123";
const twilioBody = "Body=hi&From=%2B15550001&MessageSid=SM1";

function file(over: Partial<Parameters<typeof webhookDeliveryFile>[0]> = {}) {
  return JSON.parse(
    webhookDeliveryFile({
      method: "POST",
      url: `http://web:3000/v1/hooks/acme/sales/inbound?token=${TOKEN}`,
      headers: [
        ["Host", "web:3000"],
        ["X-Forwarded-Host", "api.foldrun.dev"],
        ["X-Forwarded-Proto", "https, http"],
        ["Content-Type", "application/x-www-form-urlencoded"],
        ["X-Twilio-Signature", "abc="],
        ["X-Foldrun-Edge", "edge-secret"],
        ["X-Foldrun-Front", "front-secret"],
        ["X-Foldrun-Token", TOKEN],
        ["Cookie", "s=1"],
        ["Authorization", `Bearer ${TOKEN}`],
      ],
      body: Buffer.from(twilioBody),
      token: TOKEN,
      ...over,
    }).toString("utf8"),
  );
}

test("the file: the public URL as the sender called it, the sender's headers, the exact body; foldrun's own left out", () => {
  const f = file();
  assert.equal(f.method, "POST");
  assert.equal(f.url, `https://api.foldrun.dev/v1/hooks/acme/sales/inbound?token=${TOKEN}`);
  assert.equal(f.body, twilioBody);
  assert.equal(f.body_base64, undefined);
  assert.equal(f.headers["x-twilio-signature"], "abc=");
  assert.equal(f.headers["content-type"], "application/x-www-form-urlencoded");
  for (const gone of ["x-foldrun-edge", "x-foldrun-front", "x-foldrun-token", "cookie", "authorization"]) assert.equal(f.headers[gone], undefined, gone);
});

test("a sender's own Authorization is kept; bytes that are not UTF-8 come exactly as base64", () => {
  const raw = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
  const f = file({ headers: [["Authorization", "Basic dXNlcjpwYXNz"]], body: raw });
  assert.equal(f.headers.authorization, "Basic dXNlcjpwYXNz");
  assert.equal(Buffer.from(f.body_base64, "base64").equals(raw), true);
  assert.equal(f.url, `http://web:3000/v1/hooks/acme/sales/inbound?token=${TOKEN}`, "no forwarded headers: the URL as asked");
});

test("a Twilio signature can be checked from the file alone (the customer's own code)", () => {
  const authToken = "twilio-auth-token";
  const f0 = file();
  const params = new URLSearchParams(f0.body);
  const signed = f0.url + [...params.keys()].sort().map((k) => k + params.get(k)).join("");
  const sig = crypto.createHmac("sha1", authToken).update(signed).digest("base64");
  // what Twilio sends, recomputed from inputs/webhook.json
  const f = file({ headers: [["X-Forwarded-Host", "api.foldrun.dev"], ["X-Forwarded-Proto", "https"], ["X-Twilio-Signature", sig]] });
  const p = new URLSearchParams(f.body);
  const want = crypto.createHmac("sha1", authToken).update(f.url + [...p.keys()].sort().map((k) => k + p.get(k)).join("")).digest("base64");
  assert.equal(f.headers["x-twilio-signature"], want);
});

test("held for the run, never listed, staged as inputs/webhook.json, gone on release", async () => {
  const bytes = webhookDeliveryFile({ method: "POST", url: "https://h/x", headers: [], body: Buffer.from("{}"), token: TOKEN });
  const input = await holdRunInputBytes(T, W, "run-hook", WEBHOOK_DELIVERY_FILE, bytes);
  assert.equal(input.path, "webhook.json");
  assert.equal(input.mime, "application/json");
  await holdRunInputs(T, W, "run-hook", [input]); // what enqueueFlowRun does next: finds it named
  assert.deepEqual(listStorage(T, W), []);
  const into = path.join(root, "stage");
  await stageRunInputs(T, W, "run-hook", [input], into);
  assert.equal(fs.readFileSync(path.join(into, "webhook.json")).equals(bytes), true);
  assert.equal(await releaseRunInputs(T, W, "run-hook"), 1);
  assert.equal(readIndex(T, W).files.filter((f) => f.path.startsWith(RUN_INPUTS_PREFIX)).length, 0);
});

test("delivery: file is read from a flow; another value is a check finding", () => {
  const flow = parseFlow("inbound.md", "---\ntrigger: webhook\ndelivery: file\n---\n\n1. [[a]] — go\n");
  assert.equal(flow.delivery, "file");
  assert.equal(parseFlow("x.md", "---\ntrigger: webhook\n---\n\n1. [[a]] — go\n").delivery, undefined);
  const found = frontmatterProblems("flow", { trigger: "webhook", delivery: "headers" }, () => null);
  assert.ok(found.some((f) => f.key === "delivery" && f.rule === "config/invalid-value"), JSON.stringify(found));
});
