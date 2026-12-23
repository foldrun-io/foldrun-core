// A file deleted (or renamed) on one machine must not come back from another
// machine's copy of storage/. Each data root here is one machine's own disk;
// the file index and the blobs are shared, as on the hosted platform.
//
//   node --test tests/storage-delete-returns.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { putFile, deleteFile, renameStoragePath, materializeFiles, harvestFiles, listStorage, readFileBytes } from "../src/storage.ts";
import { listRuns, readRun, workspaceDir, writeRun } from "../src/store.ts";
import { createFlowRun, driveRun } from "../src/runner.ts";
import { platform, registerPlatform } from "../src/platform.ts";

const T = "acme";
const W = "desk";
let web: string;
let worker: string;

const on = (machine: string) => { process.env.FOLDRUN_DATA = machine; };
const disk = (rel: string) => path.join(workspaceDir(T, W), "storage", rel);
const read = (rel: string) => (fs.existsSync(disk(rel)) ? fs.readFileSync(disk(rel), "utf8") : null);
const stored = () => listStorage(T, W).map((f) => f.path).sort();
const bytes = async (rel: string) => (await readFileBytes(T, W, rel))?.toString() ?? null;
/** What a step's copy-back does: a new file in place, never through a hard link. */
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(disk(rel)), { recursive: true });
  fs.rmSync(disk(rel), { force: true });
  fs.writeFileSync(disk(rel), text);
};
/** One run on the current machine, as the runner drives it. */
async function run(id: string, work: () => void | Promise<void> = () => {}) {
  const changedFrom: Record<string, string> = {};
  await materializeFiles(T, W, changedFrom);
  await work();
  return harvestFiles(T, W, `run:${id}`, { changedFrom });
}

beforeEach(() => {
  web = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-web-"));
  worker = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-worker-"));
  for (const m of [web, worker]) {
    on(m);
    fs.mkdirSync(path.join(workspaceDir(T, W), "agents"), { recursive: true });
  }
  fs.mkdirSync(path.join(web, T, "storage"), { recursive: true });
  fs.symlinkSync(path.join(web, T, "storage"), path.join(worker, T, "storage"), "dir");
});
afterEach(() => {
  for (const m of [web, worker]) fs.rmSync(m, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});

test("a file deleted on another machine never comes back, and never reaches the next run", async () => {
  on(web);
  await putFile(T, W, "inputs/raw.mp4", Buffer.from("video"), "user:me");
  on(worker);
  await run("one");
  assert.equal(read("inputs/raw.mp4"), "video");
  on(web);
  assert.equal(await deleteFile(T, W, "inputs/raw.mp4"), true);
  on(worker);
  let handed: string | null = "unread";
  const { saved } = await run("two", () => { handed = read("inputs/raw.mp4"); });
  assert.equal(handed, null, "the deleted file was handed to the next run");
  assert.deepEqual(saved, [], "the deleted file was saved back as the run's work");
  assert.deepEqual(stored(), []);
});

test("a file a run made here, deleted elsewhere, never comes back", async () => {
  on(worker);
  assert.deepEqual((await run("one", () => write("jobs/1/reel.mp4", "reel"))).saved, ["jobs/1/reel.mp4"]);
  on(web);
  await deleteFile(T, W, "jobs/1/reel.mp4");
  on(worker);
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), []);
  assert.equal(read("jobs/1/reel.mp4"), null);
});

test("deleted and run on the same machine: stays deleted", async () => {
  on(worker);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  await run("one");
  await deleteFile(T, W, "a.txt");
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), []);
});

test("renamed elsewhere: only the new path is there", async () => {
  on(web);
  await putFile(T, W, "old/a.txt", Buffer.from("a"), "user:me");
  on(worker);
  await run("one");
  on(web);
  await renameStoragePath(T, W, "old", "new");
  on(worker);
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), ["new/a.txt"]);
  assert.equal(read("old/a.txt"), null);
  assert.equal(read("new/a.txt"), "a");
});

test("deleted, then other bytes uploaded to the same path: the upload stands", async () => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("one"), "user:me");
  on(worker);
  await run("one");
  on(web);
  await deleteFile(T, W, "a.txt");
  await putFile(T, W, "a.txt", Buffer.from("two"), "user:me");
  on(worker);
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), ["a.txt"]);
  assert.equal(await bytes("a.txt"), "two");
  assert.equal(read("a.txt"), "two");
});

test("deleted while a run is live: not saved by that run, nor by the next", async () => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  on(worker);
  const live = await run("one", async () => {
    on(web);
    await deleteFile(T, W, "a.txt");
    on(worker);
  });
  assert.deepEqual(live.saved, []);
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), []);
});

// ---------- work that must not be taken for a stale copy ----------

test("a run that writes a deleted path again saves it, the same bytes included", async () => {
  for (const text of ["new", "old"]) {
    on(web);
    await putFile(T, W, "a.txt", Buffer.from("old"), "user:me");
    on(worker);
    await run("one");
    on(web);
    await deleteFile(T, W, "a.txt");
    on(worker);
    assert.deepEqual((await run("two", () => write("a.txt", text))).saved, ["a.txt"], text);
    assert.equal(await bytes("a.txt"), text);
    on(web);
    await deleteFile(T, W, "a.txt");
    on(worker);
    await run("three");
    assert.deepEqual(stored(), []);
  }
});

test("another live run's unsaved file on the same machine survives a run that starts meanwhile", async () => {
  on(worker);
  const { saved } = await run("long", async () => {
    write("draft.txt", "not saved yet");
    await materializeFiles(T, W); // another run starts here
    assert.equal(read("draft.txt"), "not saved yet");
  });
  assert.deepEqual(saved, ["draft.txt"]);
});

test("a file whose save failed is still work: the next run saves it", async () => {
  on(worker);
  process.env.FOLDRUN_STORAGE_QUOTA_MB = "0.000001";
  try {
    const { saved, errors } = await run("one", () => write("out.txt", "more than one byte"));
    assert.deepEqual(saved, []);
    assert.match(errors.join(), /quota/);
  } finally {
    delete process.env.FOLDRUN_STORAGE_QUOTA_MB;
  }
  assert.deepEqual((await run("two")).saved, ["out.txt"]);
});

test("changed by a live run, deleted elsewhere: the change is kept as a conflict copy, the path stays deleted", async () => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  on(worker);
  const { saved } = await run("one", async () => {
    write("a.txt", "edited");
    on(web);
    await deleteFile(T, W, "a.txt");
    on(worker);
  });
  assert.equal(saved.length, 1);
  assert.match(saved[0]!, /^run-conflict-/);
  assert.equal(await bytes(saved[0]!), "edited");
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), saved);
});

test("a stale copy newer than the live run's baseline is not that run's work", async () => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("one"), "user:me");
  on(worker);
  const { saved } = await run("long", async () => {
    on(web);
    await putFile(T, W, "a.txt", Buffer.from("two"), "user:me");
    on(worker);
    await run("short"); // brings "two" to this machine
    on(web);
    await deleteFile(T, W, "a.txt");
    on(worker);
  });
  assert.deepEqual(saved, []);
  assert.deepEqual(stored(), []);
});

test("a deleted file or folder does not stand in the way of its replacement", async () => {
  on(web);
  await putFile(T, W, "x", Buffer.from("file"), "user:me");
  await putFile(T, W, "y/deep/z", Buffer.from("folder"), "user:me");
  on(worker);
  await run("one");
  on(web);
  await deleteFile(T, W, "x");
  await deleteFile(T, W, "y/deep/z");
  await putFile(T, W, "x/in", Buffer.from("folder now"), "user:me");
  await putFile(T, W, "y", Buffer.from("file now"), "user:me");
  on(worker);
  assert.deepEqual((await run("two")).saved, []);
  assert.equal(read("x/in"), "folder now");
  assert.equal(read("y"), "file now");
  assert.deepEqual(stored(), ["x/in", "y"]);
});

test("files already on a machine when this version starts are noted, so a later delete holds", async () => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  on(worker);
  write("a.txt", "a"); // brought by an older build: no note
  await run("one");
  on(web);
  await deleteFile(T, W, "a.txt");
  on(worker);
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), []);
});

test("an index that cannot be read removes nothing", async () => {
  on(worker);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  await run("one");
  fs.writeFileSync(path.join(web, T, "storage", W, "index.json"), "{broken");
  await assert.rejects(materializeFiles(T, W));
  assert.equal(read("a.txt"), "a");
});

test("a copy reached through a link is left alone", async () => {
  on(web);
  await putFile(T, W, "d/a.txt", Buffer.from("a"), "user:me");
  on(worker);
  await run("one");
  const outside = path.join(worker, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "a.txt"), "a");
  fs.rmSync(disk("d"), { recursive: true });
  fs.symlinkSync(outside, disk("d"), "dir");
  on(web);
  await deleteFile(T, W, "d/a.txt");
  on(worker);
  assert.deepEqual((await run("two")).saved, []);
  assert.equal(fs.readFileSync(path.join(outside, "a.txt"), "utf8"), "a");
});

// ---------- through the runner ----------

test("a whole run after a delete elsewhere: its sandbox never sees the file, nothing is saved, no storage flow starts", async (t) => {
  const prevIso = platform.isolation;
  const prev = process.env.FOLDRUN_RUN_ISOLATION;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  const seen: (string | null)[] = [];
  registerPlatform({ isolation: { fake: async () => { seen.push(read("inputs/raw.mp4")); return { status: "completed", result: "listed", costUsd: 0 }; } } });
  t.after(() => {
    registerPlatform({ isolation: prevIso });
    if (prev === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
    else process.env.FOLDRUN_RUN_ISOLATION = prev;
  });
  for (const m of [web, worker]) {
    on(m);
    const ws = workspaceDir(T, W);
    fs.mkdirSync(path.join(ws, "agents/bot"), { recursive: true });
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/bot/agent.md"), "---\nname: bot\ndescription: works\n---\n\nWork.\n");
  }
  on(web);
  await putFile(T, W, "inputs/raw.mp4", Buffer.from("video"), "user:me");
  on(worker);
  // Only from here on: the upload itself is a real event.
  fs.writeFileSync(path.join(workspaceDir(T, W), "flows/new-upload.md"), "---\nname: new-upload\ntrigger: storage\npath: inputs/\n---\n\n1. [[bot]] — Say so.\n");
  const drive = async () => {
    const r = createFlowRun(T, W, [{ agent: "bot", instruction: "list", group: 1, optional: false }], "list", "queued");
    writeRun(T, W, r);
    await driveRun(T, W, r);
    return readRun(T, W, r.id)!;
  };
  assert.equal((await drive()).status, "completed");
  on(web);
  await deleteFile(T, W, "inputs/raw.mp4");
  on(worker);
  const second = await drive();
  assert.equal(second.status, "completed");
  assert.deepEqual(seen, ["video", null]);
  assert.ok(!second.steps[0]!.events.some((e) => e.text.startsWith("files: saved")));
  assert.deepEqual(stored(), []);
  assert.deepEqual(listRuns(T, W).filter((r) => r.flow === "new-upload"), []);
});
