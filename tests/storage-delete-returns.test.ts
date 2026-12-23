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

import { fakeS3 } from "./fake-s3.ts";
import { putFile, deleteFile, renameStoragePath, materializeFiles, harvestFiles, listStorage, readFileBytes } from "../src/storage.ts";
import { applyContainerChanges } from "../src/run-container.ts";
import { copySha, dropCopy } from "../src/storage-copies.ts";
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
/** A step's file landing here (rm first: the fs driver's copies are hard links to the blobs). */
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

// ---------- overlapping runs, and notes that cannot be kept ----------

test("notes that cannot be written cost nothing but the notes", async () => {
  on(worker);
  await putFile(T, W, "in.txt", Buffer.from("in"), "user:me");
  fs.writeFileSync(path.join(workspaceDir(T, W), ".foldrun"), "in the way");
  const { saved, errors } = await run("one", () => write("out.txt", "out"));
  assert.deepEqual({ saved, errors }, { saved: ["out.txt"], errors: [] });
  assert.equal(await deleteFile(T, W, "out.txt"), true);
});

test("a file another run saved meanwhile is still checked for this run's secret", async () => {
  on(worker);
  write("a.txt", "first");
  write("b.txt", "holds TOK");
  let once = false;
  await harvestFiles(T, W, "run:one", { changedFrom: {}, check: async (b) => {
    if (!once) {
      once = true;
      await harvestFiles(T, W, "run:two", { changedFrom: {} });
    }
    return b.includes("TOK") ? "it holds the secret TOK" : null;
  } });
  assert.equal(listStorage(T, W).find((f) => f.path === "b.txt")?.secret, "it holds the secret TOK");
});

test("a file deleted and pruned while another run saves is no error", async () => {
  on(web);
  await putFile(T, W, "z.txt", Buffer.from("z"), "user:me");
  on(worker);
  const changedFrom: Record<string, string> = {};
  await materializeFiles(T, W, changedFrom);
  write("a.txt", "a");
  const { saved, errors } = await harvestFiles(T, W, "run:one", { changedFrom, check: async () => {
    on(web);
    await deleteFile(T, W, "z.txt");
    on(worker);
    await materializeFiles(T, W);
    return null;
  } });
  assert.deepEqual({ saved, errors }, { saved: ["a.txt"], errors: [] });
});

test("the older version brought back during a save is not noted as the newer one", async () => {
  on(worker);
  await putFile(T, W, "a.txt", Buffer.from("v1"), "user:me");
  await run("one");
  const changedFrom: Record<string, string> = {};
  await materializeFiles(T, W, changedFrom);
  write("a.txt", "v2");
  await harvestFiles(T, W, "run:two", { changedFrom, check: async () => { await materializeFiles(T, W); return null; } });
  assert.equal(await bytes("a.txt"), "v2");
  on(web);
  await deleteFile(T, W, "a.txt");
  on(worker);
  assert.deepEqual((await run("three")).saved, []);
  assert.deepEqual(stored(), []);
});

test("a lost index is not taken for deletes", async () => {
  on(worker);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  await run("one");
  fs.rmSync(path.join(web, T, "storage", W, "index.json"));
  await materializeFiles(T, W);
  assert.equal(read("a.txt"), "a");
});

test("object store: a copy that could not be replaced leaves nothing to come back", async (t) => {
  const s3 = await fakeS3();
  const env = { FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_ENDPOINT: s3.endpoint, FOLDRUN_S3_BUCKET: "b", FOLDRUN_S3_ACCESS_KEY_ID: "k", FOLDRUN_S3_SECRET_ACCESS_KEY: "s" };
  Object.assign(process.env, env);
  t.after(async () => { for (const k of Object.keys(env)) delete process.env[k]; await s3.close(); });
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("v1"), "user:me");
  on(worker);
  await run("one");
  assert.equal(read("a.txt"), "v1");
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("v2"), "user:me");
  on(worker);
  const real = fs.writeFileSync;
  const full = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof real>) => {
    if (String(args[1]) === "v2") throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return real(...args);
  });
  await assert.rejects(materializeFiles(T, W), /disk full/);
  full.mock.restore();
  on(web);
  await deleteFile(T, W, "a.txt");
  on(worker);
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), []);
});

test("a run's secret in a file another run saved as a conflict copy is marked", async () => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("v1"), "user:me");
  on(worker);
  const changedFrom: Record<string, string> = {};
  await materializeFiles(T, W, changedFrom);
  write("a.txt", "holds TOK");
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("v2"), "user:me");
  on(worker);
  const other = await harvestFiles(T, W, "run:other", { changedFrom });
  assert.match(other.saved[0]!, /^run-conflict-/);
  await putFile(T, W, "mine.txt", Buffer.from("holds TOK"), "user:me"); // the same bytes, a person's
  const why = "it holds the secret TOK";
  const own = await harvestFiles(T, W, "run:own", { changedFrom, check: async (b) => (b.includes("TOK") ? why : null) });
  assert.deepEqual(own.marked, [{ path: other.saved[0], why }]);
  assert.equal(listStorage(T, W).find((f) => f.path === other.saved[0])?.secret, why);
  for (const p of ["a.txt", "mine.txt"]) assert.equal(listStorage(T, W).find((f) => f.path === p)?.secret, undefined, p);
});

test("copy-back forgets a copy only for a file the step is known to have written for real", async () => {
  on(worker);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  await run("one");
  const ws = workspaceDir(T, W);
  const noted = copySha(ws, "a.txt");
  assert.ok(noted);
  const sandbox = fs.mkdtempSync(path.join(worker, "sandbox-"));
  fs.mkdirSync(path.join(sandbox, "storage"));
  fs.writeFileSync(path.join(sandbox, "storage/a.txt"), "a");
  applyContainerChanges(ws, sandbox); // what it was handed is not known
  assert.equal(copySha(ws, "a.txt"), noted);
  applyContainerChanges(ws, sandbox, {}, undefined, { to: path.join(worker, "aside"), note: () => {} }); // a test run
  assert.equal(copySha(ws, "a.txt"), noted);
  applyContainerChanges(ws, sandbox, {});
  assert.equal(copySha(ws, "a.txt"), null);
});

test("one failed read of the index does not empty it", async (t) => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  await putFile(T, W, "b.txt", Buffer.from("b"), "user:me");
  const real = fs.readFileSync;
  // Every single read in turn: whichever one fails, no other file is lost.
  for (let nth = 1; nth <= 8; nth++) {
    let n = 0;
    const once = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof real>) => {
      if (String(args[0]).endsWith("index.json") && ++n === nth) throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      return real(...args);
    });
    await putFile(T, W, "b.txt", Buffer.from("b" + nth), "user:me").catch(() => {});
    once.mock.restore();
    assert.deepEqual(stored(), ["a.txt", "b.txt"], `read ${nth}`);
  }
});

test("a step that writes the bytes of a deleted copy still saves its file", async () => {
  on(worker);
  const { saved } = await run("two", async () => {
    write("out.txt", "ok");
    await harvestFiles(T, W, "run:one", { changedFrom: {} });
    on(web);
    await deleteFile(T, W, "out.txt");
    on(worker);
    const sandbox = fs.mkdtempSync(path.join(worker, "sandbox-"));
    fs.mkdirSync(path.join(sandbox, "storage"));
    fs.writeFileSync(path.join(sandbox, "storage/out.txt"), "ok");
    applyContainerChanges(workspaceDir(T, W), sandbox, {});
  });
  assert.deepEqual(saved, ["out.txt"]);
  assert.equal(await bytes("out.txt"), "ok");
});

test("an unsaved edit of a file deleted elsewhere survives a run that starts meanwhile, the old bytes included", async () => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("old"), "user:me");
  on(worker);
  await run("one");
  write("a.txt", "edited");
  on(web);
  await deleteFile(T, W, "a.txt");
  on(worker);
  await materializeFiles(T, W);
  assert.equal(read("a.txt"), "edited");
  write("a.txt", "old");
  assert.deepEqual((await harvestFiles(T, W, "run:two", { changedFrom: {} })).saved, ["a.txt"]);
});

test("an unreadable index is never written over", async () => {
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  const index = path.join(web, T, "storage", W, "index.json");
  fs.writeFileSync(index, "{broken");
  await assert.rejects(putFile(T, W, "b.txt", Buffer.from("b"), "user:me"));
  assert.equal(fs.readFileSync(index, "utf8"), "{broken");
});

test("a delete and a rename here forget the copy they removed", async () => {
  on(worker);
  await putFile(T, W, "a.txt", Buffer.from("a"), "user:me");
  await putFile(T, W, "b.txt", Buffer.from("b"), "user:me");
  await run("one");
  await deleteFile(T, W, "a.txt");
  await renameStoragePath(T, W, "b.txt", "c.txt");
  assert.equal(copySha(workspaceDir(T, W), "a.txt"), null);
  assert.equal(copySha(workspaceDir(T, W), "b.txt"), null);
});

test("object store: a file brought here and deleted elsewhere stays deleted; half a copy is never left", async (t) => {
  const s3 = await fakeS3("b");
  const env = { FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_ENDPOINT: s3.endpoint, FOLDRUN_S3_BUCKET: "b", FOLDRUN_S3_ACCESS_KEY_ID: "k", FOLDRUN_S3_SECRET_ACCESS_KEY: "s" };
  Object.assign(process.env, env);
  t.after(async () => { for (const k of Object.keys(env)) delete process.env[k]; await s3.close(); });
  on(web);
  await putFile(T, W, "a.txt", Buffer.from("whole"), "user:me");
  on(worker);
  const real = fs.writeFileSync;
  const cut = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof real>) => {
    if (String(args[1]) !== "whole") return real(...args);
    real(args[0], "wh");
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  await assert.rejects(materializeFiles(T, W), /disk full/);
  cut.mock.restore();
  assert.equal(read("a.txt"), null);
  await materializeFiles(T, W); // brought, by a run that never got to harvest
  assert.equal(read("a.txt"), "whole");
  on(web);
  await deleteFile(T, W, "a.txt");
  on(worker);
  assert.deepEqual((await run("two")).saved, []);
  assert.deepEqual(stored(), []);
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

// Large files are hashed a piece at a time (file-sha.ts), and other runs go on
// meanwhile. A fresh file waits a tenth of a second first: time to step in.
const LARGE = "v".repeat(1024 * 1024 + 5);
const meanwhile = async (work: Promise<unknown>, step: () => void | Promise<void>) => {
  await new Promise((r) => setTimeout(r, 30));
  await step();
  await work;
};
/** A step's copy-back landing the same bytes: its work, no copy any more. */
const landed = (rel: string, text: string) => { dropCopy(workspaceDir(T, W), rel); write(rel, text); };

test("large: a deleted file another run writes again while this one starts is not taken for the stale copy", async () => {
  on(web);
  await putFile(T, W, "v.mp4", Buffer.from(LARGE), "user:me");
  on(worker);
  await run("one");
  on(web);
  await deleteFile(T, W, "v.mp4");
  on(worker);
  write("v.mp4", LARGE); // fresh, still noted as the copy
  await meanwhile(materializeFiles(T, W), () => landed("v.mp4", LARGE));
  assert.equal(read("v.mp4")?.length, LARGE.length);
  assert.deepEqual((await harvestFiles(T, W, "run:two", { changedFrom: {} })).saved, ["v.mp4"]);
});

test("large: a version saved while a run starts is the one it is handed", async () => {
  on(web);
  await putFile(T, W, "v.mp4", Buffer.from(LARGE), "user:me");
  on(worker);
  await run("one");
  write("v.mp4", LARGE);
  const newer = LARGE.replace(/^v/, "w");
  const handed: Record<string, string> = {};
  await meanwhile(materializeFiles(T, W, handed), async () => {
    on(web);
    await putFile(T, W, "v.mp4", Buffer.from(newer), "user:me");
    on(worker);
  });
  assert.equal(handed["v.mp4"], listStorage(T, W)[0].sha);
  assert.ok(read("v.mp4") === newer);
});

test("large: a file deleted and written again while another run saves is not noted as a copy", async () => {
  on(web);
  await putFile(T, W, "v.mp4", Buffer.from(LARGE), "user:me");
  on(worker);
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  write("v.mp4", LARGE);
  await meanwhile(harvestFiles(T, W, "run:one", { changedFrom: handed }), async () => {
    on(web);
    await deleteFile(T, W, "v.mp4");
    on(worker);
    landed("v.mp4", LARGE);
  });
  assert.equal(copySha(workspaceDir(T, W), "v.mp4"), null);
  assert.deepEqual((await harvestFiles(T, W, "run:two", { changedFrom: {} })).saved, ["v.mp4"]);
});

test("a file where an uploaded file's folder should be stops no other file from being saved", async () => {
  on(worker);
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  write("a", "mine");
  write("other.txt", "too");
  on(web);
  await putFile(T, W, "a/b.txt", Buffer.from("theirs"), "user:me");
  on(worker);
  const { saved } = await harvestFiles(T, W, "run:one", { changedFrom: handed });
  assert.ok(saved.includes("other.txt"), saved.join());
});
