import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerPlatform, resetPlatform } from "../src/platform.ts";
import { readRun, writeRun, writeRunAsync, type RunRecord } from "../src/store.ts";
import { adoptDecisions, reconcileRuns } from "../src/runner.ts";
import { deliverEvent } from "../src/approvals.ts";
import { fakeRecords } from "./fake-records.ts";

const T = "acme", W = "desk", at = "2026-11-01T01:00:00.000Z";
const park = (t: string) => ({ t, type: "info" as const, text: "waiting for an external event — release it with POST /event?step=0" });
function waiting(id: string): RunRecord {
  return { id, flow: "flow", status: "awaiting-approval", startedAt: at, finishedAt: null,
    steps: [{ agent: "writer", instruction: "", group: 1, optional: false, status: "awaiting-approval",
      waitFor: "event", events: [park(at)], result: null, costUsd: null }] };
}

let port: ReturnType<typeof fakeRecords>;
test.beforeEach((t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-races-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const ws = path.join(root, T, "workspaces", W);
  fs.mkdirSync(path.join(ws, "agents"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  port = fakeRecords();
  registerPlatform({ records: port });
  t.after(() => {
    resetPlatform();
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
});

for (const asyncWrite of [false, true]) {
  test(`reject a legacy ${asyncWrite ? "async" : "sync"} records adapter before it writes`, async () => {
    Reflect.deleteProperty(port, "versionedRunPut");
    const put = port.runPut;
    const legacy = (...args: Parameters<typeof put>) => { put(...args); };
    Object.assign(port, { runPut: legacy });
    Object.assign(port.async!, { runPut: async (...args: Parameters<typeof put>) => legacy(...args) });
    const run = waiting("legacy");
    await assert.rejects(async () => asyncWrite ? writeRunAsync(T, W, run, "driver") : writeRun(T, W, run), /versionedRunPut/);
    assert.equal(readRun(T, W, run.id), null);
  });
}

test("a driver save during event delivery preserves the payload", async () => {
  const driver = waiting("delivery");
  writeRun(T, W, driver, "driver");
  const put = port.async!.runPutIf!;
  port.async!.runPutIf = async (...args) => {
    const saved = await put(...args);
    const disk = readRun(T, W, driver.id)!;
    if (saved) {
      adoptDecisions(driver, disk);
      driver.recordVersion = disk.recordVersion;
      writeRun(T, W, driver, "driver");
    }
    return saved;
  };
  await deliverEvent(T, W, driver.id, "paid");
  const step = readRun(T, W, driver.id)!.steps[0];
  assert.equal(driver.steps[0].eventPayload, "paid");
  assert.equal(step.status, "pending");
  assert.equal(step.eventPayload, "paid");
});

test("an event retry cannot release a later opening at the same index", async () => {
  const run = waiting("reopen");
  writeRun(T, W, run);
  const put = port.async!.runPutIf!;
  port.async!.runPutIf = async (...args) => {
    port.async!.runPutIf = put;
    await deliverEvent(T, W, run.id, "winner");
    const next = readRun(T, W, run.id)!;
    next.steps[0] = waiting(run.id).steps[0];
    next.steps[0].events.push(park("2026-11-01T02:00:00.000Z"));
    writeRun(T, W, next, "driver");
    return put(...args);
  };
  await assert.rejects(deliverEvent(T, W, run.id, "late"), { status: 409 });
  const step = readRun(T, W, run.id)!.steps[0];
  assert.equal(step.status, "awaiting-approval");
  assert.equal(step.eventPayload, undefined);
});

for (const resume of [true, false]) {
  test(`reconcile skips a stale ${resume ? "resume" : "closure"} and closes the next orphan`, () => {
    for (const id of ["z-race", "a-other"]) {
      const run = waiting(id);
      if (resume && id === "z-race") {
        run.steps[0].status = "pending";
        run.steps[0].approvedAt = at;
      } else {
        run.status = "running";
        run.steps[0].status = "running";
      }
      writeRun(T, W, run);
    }
    const put = port.runPut;
    port.runPut = (...args) => {
      if (args[2].id === "z-race") {
        port.runPut = put;
        const fresh = readRun(T, W, "z-race")!;
        fresh.steps[0].events.push({ t: at, type: "info", text: "note" });
        writeRun(T, W, fresh, "note");
      }
      return put(...args);
    };
    const result = reconcileRuns(T, Date.parse(at) + 7 * 86400_000);
    assert.deepEqual(result.map(r => r.runId), ["a-other"]);
    assert.equal(readRun(T, W, "z-race")!.steps[0].events.at(-1)?.text, "note");
    assert.equal(readRun(T, W, "a-other")!.status, "failed");
  });
}
