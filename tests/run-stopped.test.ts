// A run a person stopped is not a failed run (9 Dec 2026, a customer's
// report: its record said status failed, its failure class cancelled). The
// stored status stays failed (a new status value is an API change); every
// surface reads the display status (stopped), and no `failed` alert or
// webhook goes out for a person's stop — the run length limit's stop is a
// timeout, and still alerts.
//
//   node --test tests/run-stopped.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { runDisplayStatus, type RunRecord } from "../src/store.ts";
import { RUN_LENGTH_STOPPER } from "../src/failure.ts";
import { outcomeOf, isFinished } from "../src/outcome.ts";
import { sendRunNotification } from "../src/notify.ts";

test("the display status says stopped for a stopped run; its stored status stays failed and it is out of the rate", () => {
  assert.equal(runDisplayStatus({ status: "failed", stopRequested: true }), "stopped");
  assert.equal(runDisplayStatus({ status: "failed" }), "failed");
  assert.equal(isFinished(outcomeOf(runDisplayStatus({ status: "failed", stopRequested: true }), null)), false);
});

const run = (extra: Partial<RunRecord>): RunRecord => ({
  id: "run-stop",
  flow: "publish",
  status: "failed",
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  steps: [{ agent: "writer", instruction: "draft", group: 1, optional: false, attempts: 1, status: "failed", events: [], result: null, costUsd: 0.01 }],
  ...extra,
} as RunRecord);

test("no failed alert for a run a person stopped; the run length limit's stop still alerts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-stop-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const got: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      got.push(body);
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nnotify:\n  url: http://127.0.0.1:${(server.address() as { port: number }).port}/hook\n  events: [failed]\n---\n`);
    assert.equal(await sendRunNotification("acme", "desk", run({ stopRequested: true, stoppedBy: "ana@example.com" })), false);
    assert.equal(got.length, 0, "a person's stop sends nothing");
    assert.equal(await sendRunNotification("acme", "desk", run({ stopRequested: true, stoppedBy: RUN_LENGTH_STOPPER })), true);
    assert.equal(got.length, 1, "a timeout is a failure, and says so");
    assert.equal(JSON.parse(got[0]!).status, "failed");
  } finally {
    server.close();
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
