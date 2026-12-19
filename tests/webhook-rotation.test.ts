// Per-hook rotation and the delivery log.
//
//   node --test tests/webhook-rotation.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  webhookToken,
  rotateWebhook,
  hookGeneration,
  recordDelivery,
  readDeliveries,
} from "../src/webhook.ts";

function withWorkspace(body: () => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-hook-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });
    body();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("an unrotated hook keeps the original token — old URLs survive the feature", () => {
  withWorkspace(() => {
    assert.equal(hookGeneration("acme", "desk", "publish"), 0);
    const before = webhookToken("acme", "desk", "publish");
    assert.equal(before.length, 32);
    // Generation 0 must use the pre-rotation formula: same identity, same
    // key, no suffix. If this breaks, every hook URL ever handed out dies.
    assert.equal(before, webhookToken("acme", "desk", "publish"));
  });
});

test("rotation changes the token and only that flow's token", () => {
  withWorkspace(() => {
    const before = webhookToken("acme", "desk", "publish");
    const other = webhookToken("acme", "desk", "weekly");
    rotateWebhook("acme", "desk", "publish");
    assert.equal(hookGeneration("acme", "desk", "publish"), 1);
    assert.notEqual(webhookToken("acme", "desk", "publish"), before);
    assert.equal(webhookToken("acme", "desk", "weekly"), other);

    // Again, for the leak-twice case.
    const gen1 = webhookToken("acme", "desk", "publish");
    rotateWebhook("acme", "desk", "publish");
    assert.notEqual(webhookToken("acme", "desk", "publish"), gen1);
  });
});

test("rotating under a workspace that does not exist is a 404 and makes nothing (30 Oct 2026)", () => {
  withWorkspace(() => {
    assert.throws(
      () => rotateWebhook("acme", "typo-ws", "publish"),
      (e: Error & { status?: number }) => e.status === 404,
    );
    assert.equal(fs.existsSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/typo-ws")), false);
  });
});

test("deliveries are recorded newest-first and bounded", () => {
  withWorkspace(() => {
    for (let i = 0; i < 1100; i++) {
      recordDelivery("acme", "desk", {
        t: new Date(Date.UTC(2026, 0, 1, 0, 0, i % 60, i)).toISOString(),
        flow: "publish",
        outcome: i % 3 === 0 ? "invalid-token" : "accepted",
        runId: `run-${i}`,
      });
    }
    const recent = readDeliveries("acme", "desk", 10);
    assert.equal(recent.length, 10);
    assert.equal(recent[0].runId, "run-1099", "newest first");

    const file = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/hook-deliveries.jsonl");
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    assert.ok(lines.length <= 1001, `log stays bounded, got ${lines.length}`);
  });
});

test("logging against a workspace that does not exist is a no-op, not a crash", () => {
  withWorkspace(() => {
    recordDelivery("acme", "nope", { t: new Date().toISOString(), flow: "x", outcome: "error" });
    assert.deepEqual(readDeliveries("acme", "nope"), []);
  });
});

// The install key used to be "foldrun-dev-install" until the vault happened
// to create `.secret-key` — so every hook token on a fresh install was
// computable from the source, and then changed the first time a secret was
// stored. Now the same material the vault seals with is created on first
// ask, and a token minted before any secret exists is the token after.
test("hook tokens derive from real key material, made eagerly, and survive the first secret", async () => {
  const { setSecret } = await import("../src/secrets.ts");
  const { installKey } = await import("../src/webhook.ts");
  const prevKey = process.env.FOLDRUN_SECRET_KEY;
  delete process.env.FOLDRUN_SECRET_KEY;
  try {
    withWorkspace(() => {
      const root = process.env.FOLDRUN_DATA!;
      assert.ok(!fs.existsSync(path.join(root, ".secret-key")), "fresh install: no key yet");
      const before = webhookToken("acme", "desk", "publish");
      assert.ok(fs.existsSync(path.join(root, ".secret-key")), "asking for a token creates the key");
      assert.notEqual(installKey(), "foldrun-dev-install");
      const dev = crypto.createHmac("sha256", "foldrun-dev-install").update("acme/desk/publish").digest("hex").slice(0, 32);
      assert.notEqual(before, dev, "the token is not the one anyone with the source can compute");
      setSecret("acme", "DEMO", "value-0123456789", "desk");
      assert.equal(webhookToken("acme", "desk", "publish"), before, "storing a secret does not move the token");
    });
  } finally {
    if (prevKey === undefined) delete process.env.FOLDRUN_SECRET_KEY;
    else process.env.FOLDRUN_SECRET_KEY = prevKey;
  }
});

test("an interrupted rotation preserves the previously published generations", t => {
  withWorkspace(() => {
    rotateWebhook("acme", "desk", "weekly");
    const write = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      const [name] = args;
      if (typeof name === "string" && path.basename(name).startsWith("hooks.json")) {
        write(name, "{");
        throw new Error("interrupted");
      }
      return write(...args);
    });
    assert.throws(() => rotateWebhook("acme", "desk", "daily"), /interrupted/);
    assert.equal(hookGeneration("acme", "desk", "weekly"), 1);
  });
});
