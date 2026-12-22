// What any RecordsPort must do, seen through core's own functions (writeRun,
// listRunSummaries, recordTriggerEvent, putFile …) — so the suite checks the
// port AND that core's wiring uses it. Run against the in-memory fake in core
// (records-contract-fake.test.ts) and against real Postgres in
// foldrun-platform (tests/records-contract-pg.test.ts).

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { registerPlatform, resetPlatform } from "../src/platform.ts";
import type { RecordsPort } from "../src/records.ts";
import {
  writeRun, writeRunAsync, readRun, readRunAsync, listRunSummariesAsync, liveRunsAsync, deleteRun, liveRuns, listRuns, listRunSummaries, listAllRuns, listWorkspaces,
  runStamp, runUpdatedMs, readRunText, runsStartedSince, renameWorkspace, deleteWorkspace, workspaceDir,
  type RunRecord,
} from "../src/store.ts";
import { recordTriggerEvent, readTriggerEvents, summariseTriggers } from "../src/trigger-log.ts";
import { writeHandedIn, readHandedIn, writeBaseRevision, readBaseRevision } from "../src/run-container.ts";
import { readStorageBaseline, writeStorageBaseline } from "../src/step-state.ts";
import { compactionNow, contextKey, conversationBlock, earlierTurns, historyOf, listSessions, setSessionName } from "../src/conversation.ts";
import { openRunsOfCustomer } from "../src/customer.ts";
import { putFile, getFile, listStorage, deleteFile, readFileBytes, withFileStoreLock, purgeWorkspaceStorage, moveWorkspaceStorage, usedBytes, harvestFiles } from "../src/storage.ts";

const run = (id: string, at: string, extra: Partial<RunRecord> = {}): RunRecord => ({
  id,
  flow: "publish",
  status: "completed",
  startedAt: at,
  finishedAt: at,
  summary: `${id} done`,
  steps: [
    {
      agent: "writer", instruction: "write", group: 1, optional: false, status: "completed",
      events: [{ t: at, type: "text", text: "a reply" }], result: "the reply", conclusion: "done", costUsd: 0.25,
    },
  ],
  ...extra,
});

export interface Subject {
  port: RecordsPort;
  /** Make `claim` the holder of a run's claim (null: nobody holds it), where
   *  the port checks one (runPutClaimed). */
  holdClaim?(runId: string, claim: string | null): void;
  /** Called when the test is over. */
  done(): Promise<void> | void;
}

export function recordsContract(label: string, make: () => Promise<Subject>): void {
  let root: string;
  let subject: Subject;
  const T = "acme";
  const W = "desk";
  const mkWs = (name: string) => {
    fs.mkdirSync(path.join(root, T, "workspaces", name, "agents"), { recursive: true });
    fs.writeFileSync(path.join(root, T, "workspaces", name, "AGENTS.md"), `---\nname: ${name}\n---\n`);
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-records-"));
    process.env.FOLDRUN_DATA = root;
    delete process.env.FOLDRUN_STORAGE_DRIVER;
    subject = await make();
    registerPlatform({ records: subject.port });
    mkWs(W);
  });
  afterEach(async () => {
    resetPlatform();
    await subject.done();
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.FOLDRUN_DATA;
  });

  const t = (name: string) => `[${label}] ${name}`;

  test(t("a conversation's earlier turns (FOL-162): its key, its test flag, finished before the asking run was made, newest first"), () => {
    const key = contextKey("chat");
    const ctx = { context: { id: "chat", key } };
    writeRun(T, W, run("c1", "2026-11-01T01:00:00.000Z", { ...ctx, finishedAt: "2026-11-01T01:05:00.000Z" }));
    writeRun(T, W, run("c2", "2026-11-01T02:00:00.000Z", { ...ctx, status: "failed", finishedAt: "2026-11-01T02:05:00.000Z" }));
    writeRun(T, W, run("c-test", "2026-11-01T02:10:00.000Z", { ...ctx, test: true, finishedAt: "2026-11-01T02:15:00.000Z" }));
    writeRun(T, W, run("c-live", "2026-11-01T02:20:00.000Z", { ...ctx, status: "running", finishedAt: null }));
    writeRun(T, W, run("c-late", "2026-11-01T02:30:00.000Z", { ...ctx, finishedAt: "2026-11-01T09:00:00.000Z" }));
    writeRun(T, W, run("c-other", "2026-11-01T02:40:00.000Z", { context: { id: "other", key: contextKey("other") }, finishedAt: "2026-11-01T02:45:00.000Z" }));
    writeRun(T, W, run("c-none", "2026-11-01T02:50:00.000Z", { finishedAt: "2026-11-01T02:55:00.000Z" }));
    const asking = { id: "c-now", startedAt: "2026-11-01T03:00:00.000Z", ...ctx };
    assert.deepEqual(earlierTurns(T, W, asking).map((r) => r.id), ["c2", "c1"]);
    assert.deepEqual(earlierTurns(T, W, { ...asking, test: true }).map((r) => r.id), ["c-test"]);
    assert.deepEqual(earlierTurns(T, W, asking, 1).map((r) => r.id), ["c2"], "the limit holds");
    assert.deepEqual(earlierTurns(T, W, { ...asking, id: "c2", startedAt: "2026-11-01T02:00:00.000Z" }).map((r) => r.id), ["c1"]);
    assert.equal(earlierTurns(T, W, asking)[0]!.context?.key, key, "whole records come back");
  });

  test(t("a conversation's block by time: the newest checkpoint within the cutoff, then the turns after it — two reads, an exact count, never a page"), () => {
    const key = contextKey("long");
    const ctx = (compaction?: true) => ({ context: { id: "long", key, ...(compaction ? { compaction } : {}) } });
    const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString();
    const hist = { context: "long", runs: [], omitted: 0, truncated: 0, chars: 1, hash: "h", lost: 0, seen: [], historyOk: true as const };
    const ck = (id: string, n: number, extra: Partial<RunRecord> = {}) => {
      const base = run(id, at(n));
      return run(id, at(n), { ...ctx(true), steps: [{ ...base.steps[0]!, history: hist }], ...extra });
    };
    writeRun(T, W, ck("k1", 1));
    writeRun(T, W, ck("k2", 2, { status: "failed" }));
    writeRun(T, W, ck("k3", 3, { finishedAt: at(900) }));
    writeRun(T, W, run("k4", at(4), { ...ctx(true) })); // no historyOk: never a checkpoint
    for (let i = 0; i < 120; i++) writeRun(T, W, run(`n${String(i).padStart(3, "0")}`, at(10 + i), { ...ctx() }));
    writeRun(T, W, ck("kb", 60));
    const asking = { id: "now", startedAt: at(500), ...ctx() };
    const calls = { checkpoint: 0, turns: 0, runsInContext: 0 };
    const port = subject.port;
    registerPlatform({
      records: {
        ...port,
        runsInContext: (...a: Parameters<NonNullable<RecordsPort["runsInContext"]>>) => (calls.runsInContext++, port.runsInContext!(...a)),
        conversationWindow: {
          checkpoint: (...a) => (calls.checkpoint++, port.conversationWindow!.checkpoint(...a)),
          turns: (...a) => (calls.turns++, port.conversationWindow!.turns(...a)),
        },
      },
    });
    const built = conversationBlock(asking, historyOf(T, W, asking))!;
    assert.deepEqual(calls, { checkpoint: 1, turns: 1, runsInContext: 0 }, "two reads, whatever the length of the conversation");
    assert.equal(built.record.summary?.upTo, "kb", "the newest checkpoint that finished inside the cutoff; a failed or late one is not offered");
    assert.equal(built.record.runs.length, 20);
    assert.equal(built.record.runs.at(-1), "n119");
    assert.equal(built.record.omitted, 84 - 20, "turns that finished less than the margin (15 minutes) before kb started, or after: n026..n119 less the 20 given, counted exactly");
    registerPlatform({ records: port });
    const w = port.conversationWindow!;
    assert.equal(w.checkpoint(T, W, key, at(500), false)!.id, "kb");
    assert.equal(w.checkpoint(T, W, key, at(50), false)!.id, "k1", "an earlier cutoff finds the earlier one");
    assert.equal(w.checkpoint(T, W, key, at(5), true), null, "the test flag is respected");
    const all = w.turns(T, W, key, at(500), false, null, [], 5);
    assert.deepEqual(all.runs.map((r) => r.id), ["n119", "n118", "n117", "n116", "n115"]);
    assert.equal(all.total, 120, "compaction runs and a failed checkpoint's own run are not turns; every ordinary turn is counted");
    const after = w.turns(T, W, key, at(500), false, at(60), [], 3);
    assert.equal(after.total, 69);
    assert.equal(after.runs[0]!.id, "n119");
    assert.equal(w.turns(T, W, key, at(500), false, at(500), [], 3).total, 0);
    assert.deepEqual(w.turns(T, W, key, at(500), false, at(500), [], 3).runs, []);
    const skipped = w.turns(T, W, key, at(500), false, at(60), ["n119", "n118"], 3);
    assert.equal(skipped.total, 67, "ids in `exclude` are neither given nor counted");
    assert.equal(skipped.runs[0]!.id, "n117");
    // the auto-queue's question reads the same two
    assert.deepEqual(compactionNow(T, W, { id: "long", key }, at(500)), { checkpoint: "kb", newest: "n119", omitted: 64 });
  });

  test(t("a port without conversationWindow gives a block from its earlier turns: no checkpoint, one read, no loop"), () => {
    const key = contextKey("nowin");
    const at = (n: number) => new Date(Date.UTC(2026, 10, 2, 0, n)).toISOString();
    for (let i = 0; i < 30; i++) writeRun(T, W, run(`w${String(i).padStart(2, "0")}`, at(i), { context: { id: "nowin", key } }));
    writeRun(T, W, run("wk", at(40), { context: { id: "nowin", key, compaction: true } }));
    const { conversationWindow: _off, ...bare } = subject.port;
    let reads = 0;
    registerPlatform({ records: { ...bare, runsInContext: (...a) => (reads++, subject.port.runsInContext!(...a)) } });
    const asking = { id: "now", startedAt: at(100), context: { id: "nowin", key } };
    const built = conversationBlock(asking, historyOf(T, W, asking))!;
    assert.equal(built.record.summary, undefined, "no checkpoint without the capability");
    assert.equal(built.record.runs.length, 20);
    assert.equal(built.record.omitted, 10);
    assert.ok(reads <= 1 && reads >= 1);
    registerPlatform({ records: subject.port });
  });

  test(t("sessions: conversations are picked by their newest run of any kind, and each headline is the last ordinary turn — the same in files and in rows"), () => {
    const c = (id: string, compaction = false) => ({ context: { id, key: contextKey(id), ...(compaction ? { compaction: true as const } : {}) } });
    writeRun(T, W, run("h-a1", "2026-11-03T01:00:00.000Z", c("ha")));
    writeRun(T, W, run("h-b1", "2026-11-03T02:00:00.000Z", c("hb")));
    writeRun(T, W, run("h-b2", "2026-11-03T03:00:00.000Z", c("hb")));
    writeRun(T, W, run("h-a-ck", "2026-11-03T04:00:00.000Z", c("ha", true)));
    const got = listSessions(T, W, 50).map((x) => [x.context, x.lastRun, x.turns]);
    assert.deepEqual(got, [["ha", "h-a1", 2], ["hb", "h-b2", 2]]);
    assert.deepEqual(listSessions(T, W, 1).map((x) => x.context), ["ha"], "the limit cuts by activity");
  });

  test(t("a project's conversations (FOL-236): grouped by key, newest first, turns counted; test runs, A2A and other projects left out"), () => {
    mkWs("other");
    const c = (id: string, a2a = false) => ({ context: { id, key: a2a ? contextKey(id, "caller") : contextKey(id), ...(a2a ? { a2a: true as const } : {}) } });
    writeRun(T, W, run("s1", "2026-11-01T01:00:00.000Z", { ...c("a"), finishedAt: "2026-11-01T01:05:00.000Z" }));
    writeRun(T, W, run("s2", "2026-11-01T02:00:00.000Z", { ...c("b"), finishedAt: "2026-11-01T02:05:00.000Z" }));
    writeRun(T, W, run("s3", "2026-11-01T03:00:00.000Z", { ...c("a"), status: "running", finishedAt: null }));
    writeRun(T, W, run("s4", "2026-11-01T04:00:00.000Z", { ...c("t"), test: true }));
    writeRun(T, W, run("s5", "2026-11-01T05:00:00.000Z", c("x", true)));
    writeRun(T, W, run("s6", "2026-11-01T06:00:00.000Z"));
    writeRun(T, "other", run("s7", "2026-11-01T07:00:00.000Z", c("o")));
    const got = listSessions(T, W, 50).map((x) => [x.context, x.turns, x.lastRun, x.lastStatus]);
    assert.deepEqual(got, [["a", 2, "s3", "running"], ["b", 1, "s2", "completed"]]);
    assert.deepEqual(listSessions(T, W, 1).map((x) => x.context), ["a"], "the limit holds");
  });

  test(t("a conversation's name (FOL-264) is kept in the project's rows when they are on, and a cleared one stays cleared"), () => {
    writeRun(T, W, run("n1", "2026-11-01T01:00:00.000Z", { context: { id: "named", key: contextKey("named") } }));
    setSessionName(T, W, "named", "the fix");
    assert.equal(listSessions(T, W, 50).find((x) => x.context === "named")!.name, "the fix");
    setSessionName(T, W, "named", null);
    assert.equal(listSessions(T, W, 50).find((x) => x.context === "named")!.name, null);
  });

  test(t("an end customer's open runs (FOL-168): live runs naming it, across workspaces, nobody else's"), () => {
    mkWs("other");
    writeRun(T, W, run("o1", "2026-11-01T01:00:00.000Z", { customer: "c-1", status: "running", finishedAt: null }));
    writeRun(T, W, run("o2", "2026-11-01T01:01:00.000Z", { customer: "c-1", status: "queued", finishedAt: null }));
    writeRun(T, "other", run("o3", "2026-11-01T01:02:00.000Z", { customer: "c-1", status: "awaiting-approval", finishedAt: null }));
    writeRun(T, W, run("o4", "2026-11-01T01:03:00.000Z", { customer: "c-1" }));
    writeRun(T, W, run("o5", "2026-11-01T01:04:00.000Z", { customer: "c-2", status: "running", finishedAt: null }));
    writeRun(T, W, run("o6", "2026-11-01T01:05:00.000Z", { status: "running", finishedAt: null }));
    assert.equal(openRunsOfCustomer(T, "c-1"), 3, "queued, running and parked count; finished does not; across workspaces");
    assert.equal(openRunsOfCustomer(T, "c-2"), 1);
    assert.equal(openRunsOfCustomer(T, "c-none"), 0);
  });

  test(t("a run round-trips whole, events and all, and nothing is written under runs/"), () => {
    const r = run("run-a", "2026-11-01T01:00:00.000Z");
    writeRun(T, W, r);
    assert.deepEqual(readRun(T, W, "run-a"), r);
    assert.equal(readRun(T, W, "run-nope"), null);
    assert.equal(fs.existsSync(path.join(workspaceDir(T, W), "runs")), false, "no file was made");
  });

  test(t("the last write of a run wins, and its stamp moves"), () => {
    writeRun(T, W, run("run-a", "2026-11-01T01:00:00.000Z", { status: "running", finishedAt: undefined }));
    const first = runStamp(T, W, "run-a");
    assert.ok(first);
    writeRun(T, W, run("run-a", "2026-11-01T01:00:00.000Z", { status: "completed" }));
    assert.equal(readRun(T, W, "run-a")!.status, "completed");
    assert.notEqual(runStamp(T, W, "run-a"), first);
    // Milliseconds, as the file's mtime is: a run just written is minutes old at most.
    assert.ok(Math.abs(Date.now() - runUpdatedMs(T, W, "run-a")!) < 60_000, "runUpdatedMs is epoch milliseconds");
    assert.equal(runStamp(T, W, "run-none"), null);
    assert.equal(JSON.parse(readRunText(T, W, "run-a")!).status, "completed");
    assert.equal(readRunText(T, W, "run-none"), null);
  });

  test(t("a driver's fenced write (unlessEnded) never lands on an ended run; every other write still does"), () => {
    assert.equal(writeRun(T, W, run("run-f", "2026-11-01T01:00:00.000Z", { status: "running", finishedAt: undefined, summary: "first" }), { unlessEnded: true }), true, "a new run is written");
    assert.equal(writeRun(T, W, run("run-f", "2026-11-01T01:00:00.000Z", { status: "running", finishedAt: undefined, summary: "mine" }), { unlessEnded: true }), true, "a live run is written over");
    assert.equal(readRun(T, W, "run-f")!.summary, "mine");
    writeRun(T, W, run("run-f", "2026-11-01T01:00:00.000Z", { status: "completed", summary: "finished by B" }));
    const stamp = runStamp(T, W, "run-f");
    for (const status of ["running", "completed", "failed"] as const) {
      assert.equal(writeRun(T, W, run("run-f", "2026-11-01T01:00:00.000Z", { status, summary: "stale copy" }), { unlessEnded: true }), false, `refused: ${status}`);
    }
    assert.equal(readRun(T, W, "run-f")!.summary, "finished by B");
    assert.equal(readRun(T, W, "run-f")!.status, "completed");
    assert.equal(runStamp(T, W, "run-f"), stamp, "nothing was written");
    // A writer that is not a driver (a stop, a reconcile, an approval) is not fenced.
    assert.equal(writeRun(T, W, run("run-f", "2026-11-01T01:00:00.000Z", { status: "failed", summary: "closed" })), true);
    assert.equal(readRun(T, W, "run-f")!.summary, "closed");
  });

  test(t("a driver's claimed write (claim) lands only while its claim holds the run"), (c) => {
    if (!subject.port.runPutClaimed || !subject.holdClaim) return c.skip("this port checks no claim");
    const at = "2026-11-01T01:00:00.000Z";
    subject.holdClaim("run-c", "A/1");
    assert.equal(writeRun(T, W, run("run-c", at, { status: "running", finishedAt: undefined, summary: "A's" }), { claim: "A/1", unlessEnded: true }), true, "the holder writes");
    // A's claim went stale and B took it: B writes, A is refused while the run is still live.
    subject.holdClaim("run-c", "B/2");
    assert.equal(writeRun(T, W, run("run-c", at, { status: "running", finishedAt: undefined, summary: "B's" }), { claim: "B/2", unlessEnded: true }), true);
    const stamp = runStamp(T, W, "run-c");
    for (const status of ["running", "completed", "failed"] as const) {
      assert.equal(writeRun(T, W, run("run-c", at, { status, summary: "A's stale copy" }), { claim: "A/1", unlessEnded: true }), false, `refused: ${status}`);
      assert.equal(writeRun(T, W, run("run-c", at, { status, summary: "A's stale copy" }), { claim: "A/1" }), false, `refused unfenced by end: ${status}`);
    }
    assert.equal(readRun(T, W, "run-c")!.summary, "B's");
    assert.equal(runStamp(T, W, "run-c"), stamp, "nothing was written");
    // A claim nobody holds (handed back, or the job dropped) refuses every claimed write.
    subject.holdClaim("run-c", null);
    assert.equal(writeRun(T, W, run("run-c", at, { status: "running", finishedAt: undefined, summary: "B's late" }), { claim: "B/2" }), false);
    // The holder ends its own run and saves after it (unlessEnded off once it ended).
    subject.holdClaim("run-c", "B/2");
    assert.equal(writeRun(T, W, run("run-c", at, { status: "completed", summary: "B ended" }), { claim: "B/2", unlessEnded: true }), true);
    assert.equal(writeRun(T, W, run("run-c", at, { status: "completed", summary: "B's bookkeeping" }), { claim: "B/2" }), true);
    assert.equal(writeRun(T, W, run("run-c", at, { status: "completed", summary: "again" }), { claim: "B/2", unlessEnded: true }), false, "ended: unlessEnded still refuses");
    // Writers that are not a driver carry no claim and are not fenced.
    assert.equal(writeRun(T, W, run("run-c", at, { status: "failed", summary: "stopped" })), true);
    assert.equal(readRun(T, W, "run-c")!.summary, "stopped");
  });

  test(t("the async reads answer what the synchronous ones do, and fall back to them without an async port"), async () => {
    writeRun(T, W, run("run-a", "2026-11-01T10:00:00.000Z"));
    writeRun(T, W, run("run-b", "2026-11-01T11:00:00.000Z", { status: "running", finishedAt: undefined }));
    assert.deepEqual(await readRunAsync(T, W, "run-a"), readRun(T, W, "run-a"));
    assert.equal(await readRunAsync(T, W, "run-none"), null);
    assert.deepEqual(await listRunSummariesAsync(T, W), listRunSummaries(T, W));
    assert.deepEqual((await liveRunsAsync(T, W)).map((r) => r.id), liveRuns(T, W).map((r) => r.id));
    await assert.rejects(readRunAsync(T, W, "../x"), "the same name checks as the synchronous read");
    // a port with no async reads is read through its synchronous twin
    const plain = { ...subject.port, async: undefined } as RecordsPort;
    registerPlatform({ records: plain });
    assert.equal((await readRunAsync(T, W, "run-a"))?.id, "run-a");
    assert.deepEqual((await listRunSummariesAsync(T, W)).map((r) => r.id), ["run-b", "run-a"]);
  });

  test(t("an async run write lands like the synchronous one, replaces by id, and falls back to it without an async port"), async () => {
    await writeRunAsync(T, W, run("run-a", "2026-11-01T10:00:00.000Z", { status: "running", finishedAt: undefined }));
    assert.equal(readRun(T, W, "run-a")?.status, "running");
    assert.deepEqual(liveRuns(T, W).map((r) => r.id), ["run-a"]);
    await writeRunAsync(T, W, run("run-a", "2026-11-01T10:00:00.000Z"));
    assert.equal(readRun(T, W, "run-a")?.status, "completed");
    assert.deepEqual(liveRuns(T, W), [], "it ended, so it stopped being live");
    assert.equal(listRunSummaries(T, W).length, 1, "one row per run");
    await assert.rejects(writeRunAsync(T, W, run("../x", "2026-11-01T10:00:00.000Z")), "the same name checks as writeRun");
    const plain = { ...subject.port, async: undefined } as RecordsPort;
    registerPlatform({ records: plain });
    await writeRunAsync(T, W, run("run-b", "2026-11-01T11:00:00.000Z"));
    assert.equal(readRun(T, W, "run-b")?.id, "run-b");
  });

  test(t("summaries come back newest first, without replies; live runs are whole"), () => {
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    writeRun(T, W, run("r2", "2026-11-01T02:00:00.000Z", { status: "running", finishedAt: undefined }));
    writeRun(T, W, run("r3", "2026-11-01T03:00:00.000Z", { status: "awaiting-approval", finishedAt: undefined }));
    writeRun(T, W, run("r4", "2026-11-01T04:00:00.000Z", { status: "failed" }));
    const rows = listRunSummaries(T, W);
    assert.deepEqual(rows.map((s) => s.id), ["r4", "r3", "r2", "r1"]);
    assert.equal(rows[3].steps[0].agent, "writer");
    assert.equal("result" in rows[3].steps[0], false);
    assert.deepEqual(liveRuns(T, W).map((x) => x.id), ["r3", "r2"]);
    assert.equal(liveRuns(T, W)[0].steps[0].events.length, 1, "a live run is read whole");
    assert.deepEqual(listRuns(T, W).map((x) => x.id), ["r4", "r3", "r2", "r1"]);
    assert.deepEqual(listAllRuns(T).map((x) => x.id), ["r4", "r3", "r2", "r1"]);
    assert.deepEqual(runsStartedSince(T, W, Date.parse("2026-11-01T02:30:00Z")).map((x) => x.id), ["r4", "r3"]);
  });

  test(t("a run that ends stops being live"), () => {
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z", { status: "running", finishedAt: undefined }));
    assert.equal(liveRuns(T, W).length, 1);
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z", { status: "completed" }));
    assert.equal(liveRuns(T, W).length, 0);
  });

  test(t("deleting a run removes the row and its output folder, and says whether it was there"), () => {
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    const out = path.join(workspaceDir(T, W), "runs", "r1", "outputs", "writer");
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "a.txt"), "x");
    assert.equal(deleteRun(T, W, "r1"), true);
    assert.equal(readRun(T, W, "r1"), null);
    assert.equal(fs.existsSync(path.join(workspaceDir(T, W), "runs", "r1")), false);
    assert.equal(deleteRun(T, W, "r1"), false);
  });

  test(t("workspaces list their run count; other workspaces and accounts do not see each other's runs"), () => {
    mkWs("other");
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    writeRun(T, W, run("r2", "2026-11-01T02:00:00.000Z"));
    writeRun(T, "other", run("r1", "2026-11-01T03:00:00.000Z", { summary: "the other one" }));
    writeRun("someone", W, run("r1", "2026-11-01T04:00:00.000Z"));
    const counts = Object.fromEntries(listWorkspaces(T).map((w) => [w.name, w.runCount]));
    assert.deepEqual(counts, { desk: 2, other: 1 });
    assert.equal(readRun(T, "other", "r1")!.summary, "the other one");
    assert.equal(listRunSummaries("someone", W).length, 1);
  });

  test(t("renaming a workspace (as the API does: records, then the bytes) takes its runs, trigger log and files; deleting one drops them"), async () => {
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    recordTriggerEvent(T, W, { t: "2026-11-01T01:00:00.000Z", flow: "f", trigger: "webhook", outcome: "started" });
    await putFile(T, W, "a.txt", Buffer.from("hello"), "user:a");
    renameWorkspace(T, W, "moved");
    assert.equal(readRun(T, W, "r1"), null);
    assert.equal(readRun(T, "moved", "r1")!.id, "r1");
    assert.equal(readTriggerEvents(T, "moved").length, 1);
    assert.equal(listStorage(T, W).length, 1, "the file index has not moved: it moves with the bytes");
    await moveWorkspaceStorage(T, W, "moved");
    assert.equal(listStorage(T, W).length, 0);
    assert.equal(listStorage(T, "moved").length, 1, "the rows survive a rename done in the API's order");
    assert.equal((await readFileBytes(T, "moved", "a.txt"))!.toString(), "hello");
    await purgeWorkspaceStorage(T, "moved");
    deleteWorkspace(T, "moved");
    assert.equal(readRun(T, "moved", "r1"), null);
    assert.equal(readTriggerEvents(T, "moved").length, 0);
    assert.equal(listStorage(T, "moved").length, 0);
  });

  test(t("a workspace the port says is on files is read and written as files; the others use the port"), () => {
    mkWs("other");
    registerPlatform({ records: { ...subject.port, onFiles: (_t: string, w: string) => w === "desk" } });
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    writeRun(T, "other", run("r2", "2026-11-01T02:00:00.000Z"));
    assert.ok(fs.existsSync(path.join(workspaceDir(T, W), "runs", "r1.json")), "desk wrote a file");
    assert.equal(fs.existsSync(path.join(workspaceDir(T, "other"), "runs", "r2.json")), false, "other wrote to the port");
    assert.equal(readRun(T, W, "r1")!.id, "r1");
    assert.deepEqual(listRunSummaries(T, W).map((x) => x.id), ["r1"]);
    assert.deepEqual(listRunSummaries(T, "other").map((x) => x.id), ["r2"]);
    assert.equal(Object.fromEntries(listWorkspaces(T).map((w) => [w.name, w.runCount])).desk, 1);
    recordTriggerEvent(T, W, { t: "2026-11-01T01:00:00.000Z", flow: "f", trigger: "webhook", outcome: "started" });
    assert.ok(fs.existsSync(path.join(workspaceDir(T, W), "trigger-log.jsonl")));
    assert.equal(readTriggerEvents(T, W).length, 1);
  });

  test(t("a rename whose records cannot move puts the folder back (Codex review)"), () => {
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    registerPlatform({ records: { ...subject.port, workspaceMove() { throw new Error("database down"); } } });
    assert.throws(() => renameWorkspace(T, W, "moved"), /database down/);
    assert.ok(fs.existsSync(workspaceDir(T, W)), "the workspace is where it was");
    assert.equal(fs.existsSync(path.join(root, T, "workspaces", "moved")), false);
    registerPlatform({ records: subject.port });
    assert.equal(readRun(T, W, "r1")!.id, "r1", "and still has its runs");
  });

  test(t("a delete whose records cannot be dropped removes nothing, and can be retried (Codex review)"), () => {
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    registerPlatform({ records: { ...subject.port, workspaceDrop() { throw new Error("database down"); } } });
    assert.throws(() => deleteWorkspace(T, W), /database down/);
    assert.ok(fs.existsSync(workspaceDir(T, W)), "the folder is still there");
    registerPlatform({ records: subject.port });
    deleteWorkspace(T, W);
    assert.equal(readRun(T, W, "r1"), null);
    assert.equal(fs.existsSync(path.join(root, T, "workspaces", W)), false);
  });

  // Step state (FOL-126 phase 7): rows beside the run's own, gone with it.
  const withSteps = () => registerPlatform({ records: { ...subject.port, stepStateOn: () => true } });
  const wsRoot = (w: string) => workspaceDir(T, w);

  test(t("step state round-trips as rows, keeps only a local drive marker, and follows the run: deleted with it"), async () => {
    withSteps();
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    writeRun(T, W, run("r2", "2026-11-01T02:00:00.000Z"));
    for (const id of ["r1", "r2"]) {
      await writeHandedIn(wsRoot(W), id, "pod-a", { "a.md": `h-${id}` }, T);
      await writeBaseRevision(wsRoot(W), id, "pod-a", { workspace: `w-${id}`, state: null }, T);
      await writeStorageBaseline(wsRoot(W), T, W, id, { "p.json": `s-${id}` });
    }
    assert.deepEqual(fs.readdirSync(path.join(wsRoot(W), "runs", "r1")), ["storage-drive"]);
    assert.deepEqual(await readHandedIn(wsRoot(W), "r1", "pod-a", T), { "a.md": "h-r1" });
    assert.deepEqual(await readBaseRevision(wsRoot(W), "r2", "pod-a", T), { workspace: "w-r2", state: null });
    // putting again replaces
    await writeHandedIn(wsRoot(W), "r1", "pod-a", { "a.md": "again" }, T);
    assert.deepEqual(await readHandedIn(wsRoot(W), "r1", "pod-a", T), { "a.md": "again" });
    deleteRun(T, W, "r1");
    assert.equal(await readHandedIn(wsRoot(W), "r1", "pod-a", T), undefined);
    assert.equal(await readBaseRevision(wsRoot(W), "r1", "pod-a", T), undefined);
    assert.equal(await readStorageBaseline(wsRoot(W), T, W, "r1"), undefined, "the run's storage baseline went with it");
    assert.deepEqual(await readStorageBaseline(wsRoot(W), T, W, "r2"), { "p.json": "s-r2" }, "another run's rows are untouched");
  });

  test(t("step state follows a renamed workspace and is dropped with a deleted one"), async () => {
    withSteps();
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    await writeHandedIn(wsRoot(W), "r1", "pod-a", { x: "1" }, T);
    renameWorkspace(T, W, "moved");
    withSteps();
    assert.deepEqual(await readHandedIn(wsRoot("moved"), "r1", "pod-a", T), { x: "1" }, "under the new name");
    assert.equal(await readHandedIn(wsRoot(W), "r1", "pod-a", T), undefined, "not under the old");
    deleteWorkspace(T, "moved");
    mkWs("moved");
    assert.equal(await readHandedIn(wsRoot("moved"), "r1", "pod-a", T), undefined, "a workspace made again under the name starts clean");
  });

  test(t("step state is files while the switch is off, and rows already written are still read"), async () => {
    let on = true;
    registerPlatform({ records: { ...subject.port, stepStateOn: () => on } });
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    await writeHandedIn(wsRoot(W), "r1", "pod-a", { a: "row" }, T);
    on = false;
    await writeHandedIn(wsRoot(W), "r1", "pod-b", { b: "file" }, T);
    assert.ok(fs.existsSync(path.join(wsRoot(W), "runs", "r1", "sandbox", "pod-b.json")));
    assert.deepEqual(await readHandedIn(wsRoot(W), "r1", "pod-a", T), { a: "row" });
    assert.deepEqual(await readHandedIn(wsRoot(W), "r1", "pod-b", T), { b: "file" });
  });

  test(t("stepList lists one run's rows of one kind, by ref (FOL-126 test writes)"), async () => {
    withSteps();
    const a = subject.port.async!;
    if (!a.stepList) return;
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    await a.stepPut!(T, W, "r1", "test-writes", "bbb", { path: "state/b" });
    await a.stepPut!(T, W, "r1", "test-writes", "aaa", { path: "state/a" });
    await a.stepPut!(T, W, "r1", "call", "c1", { sha: "x" });
    await a.stepPut!(T, W, "r2", "test-writes", "zzz", { path: "other run" });
    assert.deepEqual(await a.stepList(T, W, "r1", "test-writes"), [{ ref: "aaa", data: { path: "state/a" } }, { ref: "bbb", data: { path: "state/b" } }]);
    assert.deepEqual(await a.stepList(T, W, "r1", "nothing"), []);
  });

  test(t("stepRuns lists the runs that have rows of a kind, and a run's delete and a workspace's drop empty it"), async () => {
    withSteps();
    const a = subject.port.async!;
    writeRun(T, W, run("r1", "2026-11-01T01:00:00.000Z"));
    writeRun(T, W, run("r2", "2026-11-01T02:00:00.000Z"));
    await a.stepPut!(T, W, "r1", "call", "c1", { sha: "a" });
    await a.stepPut!(T, W, "r1", "call", "c2", { sha: "b" });
    await a.stepPut!(T, W, "r2", "call", "c1", { sha: "c" });
    await a.stepPut!(T, W, "r2", "base", "pod", { x: 1 });
    assert.deepEqual((await a.stepRuns!(T, W, "call")).sort(), ["r1", "r2"], "one entry per run, whatever the number of calls");
    assert.deepEqual(await a.stepRuns!(T, W, "storage"), []);
    assert.deepEqual(await a.stepRuns!(T, "elsewhere", "call"), []);
    deleteRun(T, W, "r1");
    assert.deepEqual(await a.stepRuns!(T, W, "call"), ["r2"]);
    deleteWorkspace(T, W);
    assert.deepEqual(await a.stepRuns!(T, W, "call"), []);
  });

  // A workspace's small state (FOL-126, the last files on the volume): the
  // DocsPort itself. What core does with it is in workspace-docs.test.ts.
  test(t("documents: put replaces, merge keeps what the patch does not name, drop by key, by prefix and by kind"), () => {
    const d = subject.port.docs!;
    d.put(T, W, "call", "r1/a", { tool: "web", input: "in" });
    d.merge(T, W, "call", "r1/a", { output: "out", truncated: true });
    d.merge(T, W, "call", "r1/a", { tool: "web" });
    assert.deepEqual(d.get(T, W, "call", "r1/a"), { tool: "web", input: "in", output: "out", truncated: true });
    d.merge(T, W, "call", "r1/b", { made: "by a merge" });
    d.put(T, W, "call", "r10/a", { other: "run" });
    d.put(T, W, "call", "r1%/a", { not: "a pattern" });
    d.put(T, "elsewhere", "call", "r1/a", { other: "workspace" });
    d.put(T, W, "call", "r1/a", { replaced: true });
    assert.deepEqual(d.get(T, W, "call", "r1/a"), { replaced: true });
    assert.deepEqual(d.list(T, W, "call").map((x) => x.key), ["r1%/a", "r1/a", "r1/b", "r10/a"]);
    d.dropPrefix(T, W, "call", "r1/");
    assert.deepEqual(d.list(T, W, "call").map((x) => x.key), ["r1%/a", "r10/a"], "the prefix is literal and ends at the slash");
    d.drop(T, W, "call", "r10/a");
    assert.equal(d.get(T, W, "call", "r10/a"), undefined);
    d.put(T, W, "other", "k", 1);
    d.drop(T, W, "call", null);
    assert.deepEqual(d.list(T, W, "call"), []);
    assert.equal(d.get(T, W, "other", "k"), 1, "another kind is untouched");
    assert.deepEqual(d.get(T, "elsewhere", "call", "r1/a"), { other: "workspace" });
    d.drop(T, "elsewhere", "call", null);
  });

  test(t("documents: a counter only moves forward, past a floor, and keeps the rest of the document"), () => {
    const d = subject.port.docs!;
    assert.equal(d.raise(T, W, "hook", "f", "gen", 1, { rotatedAt: "a" }), 1);
    assert.equal(d.raise(T, W, "hook", "f", "gen", 1, { rotatedAt: "b" }), 2);
    assert.equal(d.raise(T, W, "hook", "f", "gen", 7, { rotatedAt: "c" }), 7, "the floor: a file held a later generation");
    assert.equal(d.raise(T, W, "hook", "f", "gen", 3, { rotatedAt: "d" }), 8);
    assert.deepEqual(d.get(T, W, "hook", "f"), { gen: 8, rotatedAt: "d" });
  });

  test(t("documents: a claim is taken once, and again only when it has gone stale"), async () => {
    const d = subject.port.docs!;
    assert.equal(d.claim(T, W, "lock", "x", { by: 1 }, 60_000), true);
    assert.equal(d.claim(T, W, "lock", "x", { by: 2 }, 60_000), false);
    assert.deepEqual(d.get(T, W, "lock", "x"), { by: 1 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(d.claim(T, W, "lock", "x", { by: 3 }, 10), true, "older than the stale window");
    assert.deepEqual(d.get(T, W, "lock", "x"), { by: 3 });
    d.drop(T, W, "lock", "x");
    assert.equal(d.claim(T, W, "lock", "x", { by: 4 }, 60_000), true);
  });

  test(t("logs: newest first, bounded by keep, an entry replaced in place, entries pruned by id"), () => {
    const d = subject.port.docs!;
    for (let i = 1; i <= 6; i++) d.append(T, W, "log", { n: i }, 4);
    d.append(T, W, "unbounded", { n: 1 }, 0);
    let rows = d.tail(T, W, "log", 10);
    assert.deepEqual(rows.map((r) => (r.data as { n: number }).n), [6, 5, 4, 3]);
    assert.deepEqual(d.tail(T, W, "log", 2).map((r) => (r.data as { n: number }).n), [6, 5]);
    d.replace(T, W, "log", rows[0].id, { n: 60 });
    d.prune(T, W, "log", [rows[1].id, rows[3].id]);
    d.prune(T, W, "log", []);
    rows = d.tail(T, W, "log", 10);
    assert.deepEqual(rows.map((r) => (r.data as { n: number }).n), [60, 4]);
    assert.equal(d.tail(T, W, "unbounded", 10).length, 1, "another kind's log is its own");
  });

  test(t("documents and logs follow a renamed workspace and are dropped with a deleted one"), () => {
    const d = subject.port.docs!;
    d.put(T, W, "hook", "f", { gen: 2 });
    d.append(T, W, "log", { n: 1 }, 0);
    renameWorkspace(T, W, "moved");
    assert.deepEqual(d.get(T, "moved", "hook", "f"), { gen: 2 });
    assert.equal(d.tail(T, "moved", "log", 5).length, 1);
    assert.equal(d.get(T, W, "hook", "f"), undefined);
    assert.equal(d.tail(T, W, "log", 5).length, 0);
    deleteWorkspace(T, "moved");
    assert.equal(d.get(T, "moved", "hook", "f"), undefined);
    assert.equal(d.tail(T, "moved", "log", 5).length, 0);
  });

  test(t("the trigger log answers newest first, keeps the newest 500, and feeds the summary"), () => {
    for (let i = 0; i < 520; i++) {
      recordTriggerEvent(T, W, { t: new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString(), flow: i % 2 ? "a" : "b", trigger: "webhook", outcome: i % 5 === 0 ? "duplicate" : "started", detail: `n${i}`, ...(i === 519 ? { runId: "run-x" } : {}) });
    }
    const all = readTriggerEvents(T, W, 1000);
    assert.equal(all.length, 500);
    assert.equal(all[0].detail, "n519");
    assert.equal(all[0].runId, "run-x");
    assert.equal(all.at(-1)!.detail, "n20");
    assert.equal(readTriggerEvents(T, W, 3).length, 3);
    const sum = summariseTriggers(T, W);
    assert.equal(sum.reduce((n, f) => n + f.fired, 0), 500);
    // Not for a workspace that is not there.
    recordTriggerEvent(T, "ghost", { t: "2026-11-01T00:00:00.000Z", flow: "f", trigger: "webhook", outcome: "started" });
    assert.equal(readTriggerEvents(T, "ghost").length, 0);
  });

  test(t("the storage index lives in the port: put, replace, list, delete, quota — and no index.json is written"), async () => {
    const a = await putFile(T, W, "docs/a.txt", Buffer.from("alpha"), "user:a");
    await putFile(T, W, "b.txt", Buffer.from("bravo"), "user:a");
    assert.deepEqual(listStorage(T, W).map((f) => f.path).sort(), ["b.txt", "docs/a.txt"]);
    assert.equal(getFile(T, W, "docs/a.txt")!.sha, a.sha);
    assert.equal(usedBytes(T, W), 10);
    const again = await putFile(T, W, "docs/a.txt", Buffer.from("alpha"), "user:b");
    assert.equal(again.by, "user:a", "same bytes under the same name: nothing happened");
    await putFile(T, W, "docs/a.txt", Buffer.from("alpha2"), "user:b");
    assert.equal(getFile(T, W, "docs/a.txt")!.by, "user:b");
    assert.equal((await readFileBytes(T, W, "docs/a.txt"))!.toString(), "alpha2");
    assert.equal(await deleteFile(T, W, "b.txt"), true);
    assert.equal(await deleteFile(T, W, "b.txt"), false);
    assert.equal(listStorage(T, W).length, 1);
    assert.equal(fs.existsSync(path.join(root, T, "storage", W, "index.json")), false);
    await purgeWorkspaceStorage(T, W);
    assert.equal(listStorage(T, W).length, 0);
  });

  test(t("a file a run saved holding a secret keeps its mark in the index, and a person's upload clears it (FOL-808)"), async () => {
    const { workspaceDir } = await import("../src/store.ts");
    const dir = path.join(workspaceDir(T, W), "storage");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "debug.txt"), "token=abc");
    await harvestFiles(T, W, "run:r1", { check: async () => "it holds the secret CRM_TOKEN" });
    assert.equal(getFile(T, W, "debug.txt")!.secret, "it holds the secret CRM_TOKEN");
    assert.equal(listStorage(T, W).find((f) => f.path === "debug.txt")!.secret, "it holds the secret CRM_TOKEN");
    await putFile(T, W, "debug.txt", Buffer.from("fixed"), "user:a");
    assert.equal(getFile(T, W, "debug.txt")!.secret, undefined);
    await purgeWorkspaceStorage(T, W);
  });

  test(t("concurrent uploads of different paths all land, and of one path leave one row"), async () => {
    const names = Array.from({ length: 16 }, (_, i) => `f${i}.txt`);
    await Promise.all(names.map((n) => putFile(T, W, n, Buffer.from(`body ${n}`), "user:a")));
    assert.deepEqual(listStorage(T, W).map((f) => f.path).sort(), [...names].sort());
    await Promise.all(Array.from({ length: 8 }, (_, i) => putFile(T, W, "same.txt", Buffer.from(`v${i}`), "user:a")));
    assert.equal(listStorage(T, W).filter((f) => f.path === "same.txt").length, 1);
  });

  test(t("moving a workspace's storage carries its rows"), async () => {
    await putFile(T, W, "a.txt", Buffer.from("alpha"), "user:a");
    await moveWorkspaceStorage(T, W, "moved");
    assert.equal(listStorage(T, W).length, 0);
    assert.equal(listStorage(T, "moved").length, 1);
    assert.equal((await readFileBytes(T, "moved", "a.txt"))!.toString(), "alpha");
  });

  test(t("the short lock is exclusive, hands its result back, and a throw frees it"), async () => {
    const order: string[] = [];
    const slow = withFileStoreLock(T, W, async () => {
      order.push("a-in");
      await new Promise((r) => setTimeout(r, 60));
      order.push("a-out");
      return 1;
    });
    const fast = withFileStoreLock(T, W, async () => {
      order.push("b-in");
      order.push("b-out");
      return 2;
    });
    assert.deepEqual(await Promise.all([slow, fast]), [1, 2]);
    // Exclusive, not necessarily first-come: whichever got in finished before the other began.
    const joined = order.join(",");
    assert.ok(joined === "a-in,a-out,b-in,b-out" || joined === "b-in,b-out,a-in,a-out", joined);
    await assert.rejects(() => withFileStoreLock(T, W, async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await withFileStoreLock(T, W, async () => "free"), "free");
  });
}
