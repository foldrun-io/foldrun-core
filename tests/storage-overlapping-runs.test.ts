// Runs that overlap, on one machine's copy of storage/: none may lose or alter
// another's work, and a delete landing at the wrong moment costs nobody a file.
//
//   node --test tests/storage-overlapping-runs.test.ts

import { test, beforeEach, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { fakeS3 } from "./fake-s3.ts";
import { putFile, deleteFile, materializeFiles, harvestFiles, listStorage, readFileBytes } from "../src/storage.ts";
import { applyContainerChanges } from "../src/run-container.ts";
import { copySha, dropCopy, noteCopy } from "../src/storage-copies.ts";
import { listRuns, readRun, workspaceDir, writeRun } from "../src/store.ts";
import { createFlowRun, driveRun, drivingRuns, unsavedRunsHere } from "../src/runner.ts";
import { readDriveFiles, writeStorageBaseline } from "../src/step-state.ts";
import { platform, registerPlatform } from "../src/platform.ts";

const T = "acme";
const W = "desk";
let data: string;
const disk = (rel: string) => path.join(workspaceDir(T, W), "storage", rel);
const read = (rel: string) => (fs.existsSync(disk(rel)) ? fs.readFileSync(disk(rel), "utf8") : null);
const stored = () => listStorage(T, W).map((f) => f.path).sort();
const bytes = async (rel: string) => (await readFileBytes(T, W, rel))?.toString() ?? null;
const put = (rel: string, text: string) => putFile(T, W, rel, Buffer.from(text), "user:me");
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(disk(rel)), { recursive: true });
  fs.rmSync(disk(rel), { force: true });
  fs.writeFileSync(disk(rel), text);
};

beforeEach(() => {
  data = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-overlap-"));
  process.env.FOLDRUN_DATA = data;
  const ws = workspaceDir(T, W);
  fs.mkdirSync(path.join(ws, "agents/bot"), { recursive: true });
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/bot/agent.md"), "---\nname: bot\ndescription: works\n---\n\nWork.\n");
});
afterEach(async () => {
  // A run a storage flow started must not end in the next test's folder.
  for (let i = 0; i < 500 && (drivingRuns.size || listRuns(T, W).some((r) => r.status === "queued" || r.status === "running")); i++) await new Promise((r) => setTimeout(r, 20));
  fs.rmSync(data, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});

let again: (name: string) => void = () => {};
/** Runs whose steps are the functions given, by the step's instruction. */
function steps(t: TestContext, work: Record<string, () => void | Promise<void>>) {
  const prevIso = platform.isolation;
  const prev = process.env.FOLDRUN_RUN_ISOLATION;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  let current = "";
  again = (name) => { current = name; };
  registerPlatform({ isolation: { fake: async () => { await work[current]?.(); return { status: "completed", result: "ok", costUsd: 0 }; } } });
  t.after(() => {
    registerPlatform({ isolation: prevIso });
    if (prev === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
    else process.env.FOLDRUN_RUN_ISOLATION = prev;
  });
  return async (name: string) => {
    current = name;
    const r = createFlowRun(T, W, [{ agent: "bot", instruction: name, group: 1, optional: false }], name, "queued");
    writeRun(T, W, r);
    await driveRun(T, W, r);
    return readRun(T, W, r.id)!;
  };
}
async function onS3(t: TestContext) {
  const s3 = await fakeS3("b");
  const env = { FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_ENDPOINT: s3.endpoint, FOLDRUN_S3_BUCKET: "b", FOLDRUN_S3_ACCESS_KEY_ID: "k", FOLDRUN_S3_SECRET_ACCESS_KEY: "s" };
  Object.assign(process.env, env);
  t.after(async () => { for (const k of Object.keys(env)) delete process.env[k]; await s3.close(); });
  return s3;
}

// 1
for (const store of ["disk", "object store"]) {
  test(`a run that starts leaves a live run's unsaved edit alone (${store})`, async (t) => {
    if (store !== "disk") await onS3(t);
    await put("draft.txt", "v1");
    let after: string | null = null;
    const drive = steps(t, {
      live: async () => { write("draft.txt", "edited"); await drive("other"); after = read("draft.txt"); },
    });
    const live = await drive("live");
    assert.equal(after, "edited", "the live run's edit was overwritten on disk");
    assert.equal(await bytes("draft.txt"), "edited");
    assert.deepEqual(stored(), ["draft.txt"]);
    assert.equal(listStorage(T, W)[0]!.by, `run:${live.id}`, "saved as the work of the run that did it");
  });
}

test("an upload over a live run's unsaved edit: the next run gets the upload, the edit is kept beside it", async (t) => {
  await put("draft.txt", "v1");
  let handed: string | null = null;
  const drive = steps(t, {
    live: async () => { write("draft.txt", "edited"); await put("draft.txt", "uploaded"); await drive("other"); },
    other: () => { handed = read("draft.txt"); },
  });
  const live = await drive("live");
  assert.equal(handed, "uploaded");
  assert.equal(await bytes("draft.txt"), "uploaded");
  const kept = listStorage(T, W).filter((f) => f.path !== "draft.txt");
  assert.equal(kept.length, 1, "the live run's edit was lost");
  assert.equal(kept[0]!.by, `run:${live.id}`);
  assert.equal(await bytes(kept[0]!.path), "edited");
  assert.match(kept[0]!.secret ?? "", /could not be checked/, "a file nobody checked for that run's secrets says so");
});

test("an edit written again while its owner is looked up is judged again", async () => {
  await put("draft.txt", "v1");
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  write("draft.txt", "first");
  await put("draft.txt", "uploaded");
  let asked = 0;
  await materializeFiles(T, W, {}, { unsaved: async () => { if (!asked++) write("draft.txt", "second"); return [{ id: "live", handed }]; } });
  const kept = listStorage(T, W).filter((f) => f.path !== "draft.txt");
  assert.deepEqual(await Promise.all(kept.map((f) => bytes(f.path))), ["second"]);
  assert.equal(read("draft.txt"), "uploaded");

  // Kept in place: what the new run is told it was handed is what is there.
  write("draft.txt", "third");
  asked = 0;
  const next: Record<string, string> = {};
  const kept2: Record<string, string> = {};
  await materializeFiles(T, W, next, { kept: kept2, unsaved: async () => { if (!asked++) write("draft.txt", "fourth"); return [{ id: "live", handed }]; } });
  assert.equal(read("draft.txt"), "fourth");
  assert.deepEqual((await harvestFiles(T, W, "run:next", { changedFrom: next, kept: kept2 })).saved, []);
});

test("an older stored version here is replaced, with or without another run live", async () => {
  await put("a.txt", "v1");
  await materializeFiles(T, W);
  await put("a.txt", "v2");
  // Live, and handed something else: the noted copy is still nobody's edit.
  await materializeFiles(T, W, {}, { unsaved: async () => [{ id: "live", handed: {} }] });
  assert.equal(read("a.txt"), "v2");
  assert.deepEqual(stored(), ["a.txt"]);
});

test("a run that ended says it has nothing unsaved here; a run picked up again is not its own neighbour", async (t) => {
  await put("draft.txt", "v1");
  const markers = () => fs.readdirSync(path.join(workspaceDir(T, W), "runs")).filter((id) => fs.existsSync(path.join(workspaceDir(T, W), "runs", id, "storage-drive")));
  let during = 0;
  const drive = steps(t, { one: () => { during = markers().length; write("draft.txt", "edited"); } });
  const one = await drive("one");
  assert.equal(during, 1);
  assert.deepEqual(markers(), []);
  assert.deepEqual(await unsavedRunsHere(workspaceDir(T, W), T, W, "x"), []);
  await writeStorageBaseline(workspaceDir(T, W), T, W, one.id, { a: "b" });
  assert.deepEqual(await unsavedRunsHere(workspaceDir(T, W), T, W, "x"), [{ id: one.id, handed: { a: "b" } }]);
  assert.deepEqual(await unsavedRunsHere(workspaceDir(T, W), T, W, one.id), []);
});

test("an edit left by a run another process drives is kept; one left by a run long over is not", async (t) => {
  await put("draft.txt", "v1");
  let id = "";
  const drive = steps(t, {
    live: async () => {
      id = [...drivingRuns][0]!;
      write("draft.txt", "edited");
      drivingRuns.delete(id); // as this process sees a run another one drives
      const other = await drive("other");
      assert.ok(!other.steps[0]!.events.some((e) => e.type === "error" && e.text.startsWith("files:")), JSON.stringify(other.steps[0]!.events));
      assert.equal(read("draft.txt"), "edited");
      const r = readRun(T, W, id)!;
      writeRun(T, W, { ...r, status: "failed", finishedAt: new Date(Date.now() - 3_600_000).toISOString() });
      await drive("other");
      assert.equal(read("draft.txt"), "v1");
      writeRun(T, W, r);
    },
  });
  const live = await drive("live");
  assert.equal(live.id, id);
  assert.equal(live.status, "completed", JSON.stringify(live.steps[0]!.events));
});

test("a live run's edit that cannot be saved beside the newer version stays where it is", async (t) => {
  await put("draft.txt", "v1");
  const drive = steps(t, {
    live: async () => {
      write("draft.txt", "x".repeat(2_000_000));
      await put("draft.txt", "uploaded");
      process.env.FOLDRUN_STORAGE_QUOTA_MB = "1";
      await drive("other");
      delete process.env.FOLDRUN_STORAGE_QUOTA_MB;
      assert.equal(read("draft.txt")?.length, 2_000_000);
    },
  });
  t.after(() => { delete process.env.FOLDRUN_STORAGE_QUOTA_MB; });
  const live = await drive("live");
  assert.equal(live.status, "completed", JSON.stringify(live.steps[0]!.events));
  assert.equal(await bytes("draft.txt"), "uploaded");
  assert.equal(stored().length, 2);
});

// 2
test("writing a file in place never alters another with the same bytes, nor what is stored", async () => {
  await put("a.txt", "same");
  await put("b.txt", "same");
  await materializeFiles(T, W);
  const sandbox = fs.mkdtempSync(path.join(data, "sandbox-"));
  fs.mkdirSync(path.join(sandbox, "storage"));
  fs.writeFileSync(path.join(sandbox, "storage/a.txt"), "changed");
  applyContainerChanges(workspaceDir(T, W), sandbox);
  assert.equal(read("a.txt"), "changed");
  assert.equal(read("b.txt"), "same");
  assert.equal(await bytes("b.txt"), "same");
  fs.appendFileSync(disk("b.txt"), "+"); // a step on this machine, without a sandbox
  assert.equal(await bytes("b.txt"), "same");
});

// 3
test("a file deleted or replaced while a run is being handed its files costs the run nothing", async (t) => {
  const s3 = await onS3(t);
  await put("b.txt", "b.txt v0");
  await materializeFiles(T, W); // an older copy of b is already here
  for (const f of ["a.txt", "b.txt", "c.txt"]) await put(f, f + " v1");
  let first = true;
  s3.beforeRequest = async (r) => {
    if (r.method !== "GET" || !first) return;
    first = false;
    await deleteFile(T, W, "a.txt");
    await deleteFile(T, W, "b.txt");
    // Deleted on another machine: the older copy here is still on disk.
    write("b.txt", "b.txt v0");
    noteCopy(workspaceDir(T, W), "b.txt", createHash("sha256").update("b.txt v0").digest("hex"));
    await put("c.txt", "c.txt v2");
  };
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  assert.deepEqual([read("a.txt"), read("b.txt"), read("c.txt")], [null, null, "c.txt v2"]);
  assert.deepEqual(Object.keys(handed), ["c.txt"]);
  write("out.txt", "out");
  assert.deepEqual((await harvestFiles(T, W, "run:one", { changedFrom: handed })).saved, ["out.txt"]);
});

test("a store that fails is still an error, not a missing file", async (t) => {
  const s3 = await onS3(t);
  await put("a.txt", "a");
  let gets = 0;
  s3.beforeRequest = (r) => { if (r.method === "GET") { gets++; s3.objects.clear(); } };
  await assert.rejects(materializeFiles(T, W));
  assert.equal(gets, 1, "a file the index still names is not asked for again and again");
});

// 4
test("a delete whose index check fails keeps the bytes another file still needs", async (t) => {
  await put("a.txt", "same");
  const real = fs.readFileSync;
  for (let nth = 1; nth <= 6; nth++) {
    await put("b.txt", "same");
    let n = 0;
    const once = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof real>) => {
      if (String(args[0]).endsWith("index.json") && ++n === nth) throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      return real(...args);
    });
    await deleteFile(T, W, "b.txt").catch(() => {});
    once.mock.restore();
    assert.equal(await bytes("a.txt").catch(() => "gone"), "same", `read ${nth}`);
  }
});

// 5
test("deleted the moment it is saved: the file does not come back", async (t) => {
  const s3 = await onS3(t);
  await materializeFiles(T, W);
  write("a.txt", "a");
  // Another run here saves it while this one's check is running; it is deleted
  // while this one uploads the same bytes again, or right after.
  const first = await harvestFiles(T, W, "run:one", {
    changedFrom: {},
    check: async () => {
      if (copySha(workspaceDir(T, W), "a.txt")) return null;
      await harvestFiles(T, W, "run:two", { changedFrom: {} });
      s3.beforeRequest = async (r) => { if (r.method === "PUT") { s3.beforeRequest = undefined; await deleteFile(T, W, "a.txt"); } };
      return null;
    },
  });
  assert.deepEqual(first.saved, []);
  await deleteFile(T, W, "a.txt");
  assert.deepEqual(stored(), []);
});

test("the note of a saved file is down before anyone can delete it", async (t) => {
  const s3 = await onS3(t);
  await put("a.txt", "v1");
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  write("a.txt", "v2");
  // Dropping v1's bytes is the last thing the save does under the lock.
  let noted: string | null = null;
  s3.beforeRequest = (r) => { if (r.method === "DELETE") noted = copySha(workspaceDir(T, W), "a.txt"); };
  await harvestFiles(T, W, "run:one", { changedFrom: handed });
  assert.equal(noted, listStorage(T, W)[0]!.sha);
});

// 6
test("two runs that save the same file announce it once", async (t) => {
  fs.writeFileSync(path.join(workspaceDir(T, W), "flows/on-out.md"), "---\nname: on-out\ntrigger: storage\npath: out/\n---\n\n1. [[bot]] — Say so.\n");
  steps(t, {});
  await materializeFiles(T, W);
  write("out/a.txt", "a");
  let release = () => {};
  const both = new Promise<void>((r) => { release = r; });
  let waiting = 0;
  const check = async () => { if (++waiting === 2) release(); await both; return null; };
  await Promise.all(["one", "two"].map((id) => harvestFiles(T, W, `run:${id}`, { changedFrom: {}, check })));
  assert.equal(listRuns(T, W).filter((r) => r.flow === "on-out").length, 1);
});

// ---------- what the review of 24 Dec 2026 found ----------

test("an edit kept in place and then written again is saved under its own name", async (t) => {
  await put("draft.txt", "v1");
  const drive = steps(t, {
    live: async () => { write("draft.txt", "e1"); await drive("other"); await drive("third"); assert.equal(read("draft.txt"), "e2"); },
    other: () => write("draft.txt", "e2"), // the live run's next step, or this one building on it
  });
  await drive("live");
  assert.deepEqual(stored(), ["draft.txt"]);
  assert.equal(await bytes("draft.txt"), "e2");
});

test("with two live runs, an edit belongs to the one that was handed the version it was made from", async () => {
  await put("draft.txt", "v2");
  await materializeFiles(T, W);
  const v2 = listStorage(T, W)[0]!.sha;
  write("draft.txt", "v2+B");
  dropCopy(workspaceDir(T, W), "draft.txt"); // as a step's copy-back leaves it
  const hashes: Record<string, string> = {};
  const kept: Record<string, string> = {};
  await materializeFiles(T, W, hashes, { kept, unsaved: async () => [{ id: "a", handed: { "draft.txt": "1".repeat(64) } }, { id: "b", handed: { "draft.txt": v2 } }] });
  assert.equal(read("draft.txt"), "v2+B");
  assert.deepEqual(stored(), ["draft.txt"]);
  assert.equal(hashes["draft.txt"], v2);
  assert.ok(kept["draft.txt"]);
});

test("a file that cannot be read stops no other file from being handed over or saved", async () => {
  await put("a.txt", "v1");
  await put("b.txt", "b");
  await materializeFiles(T, W);
  write("a.txt", "xx");
  fs.chmodSync(disk("a.txt"), 0);
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed, { unsaved: async () => [{ id: "live", handed: {} }] });
  assert.equal(fs.statSync(disk("a.txt")).mode & 0o777, 0, "a live run's file stays");
  write("out.txt", "out");
  assert.deepEqual((await harvestFiles(T, W, "run:one", { changedFrom: handed })).saved, ["out.txt"]);
  await materializeFiles(T, W); // nobody's
  assert.equal(read("a.txt"), "v1");
});

test("a file saved and deleted while this run uploads the same bytes does not come back", async (t) => {
  const s3 = await onS3(t);
  await materializeFiles(T, W);
  write("a.txt", "a");
  s3.beforeRequest = async (r) => {
    if (r.method !== "PUT") return;
    s3.beforeRequest = undefined;
    await harvestFiles(T, W, "run:two", { changedFrom: {} });
    await deleteFile(T, W, "a.txt");
  };
  assert.deepEqual((await harvestFiles(T, W, "run:one", { changedFrom: {} })).saved, []);
  assert.deepEqual(stored(), []);
});

test("work gone from disk while it uploads is still kept when the run was handed an older version", async (t) => {
  const s3 = await onS3(t);
  await put("a.txt", "v1");
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  write("a.txt", "v2");
  s3.beforeRequest = async (r) => { if (r.method === "PUT") { s3.beforeRequest = undefined; await deleteFile(T, W, "a.txt"); } };
  const { saved } = await harvestFiles(T, W, "run:one", { changedFrom: handed });
  assert.match(saved[0]!, /^run-conflict-/);
  assert.equal(await bytes(saved[0]!), "v2");
});

test("two runs starting over one unsaved edit announce it once", async (t) => {
  const s3 = await onS3(t);
  steps(t, {});
  await put("draft.txt", "v1");
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  write("draft.txt", "edited");
  await put("draft.txt", "v2");
  // Only from here on: a run it started for the uploads would touch the file.
  fs.writeFileSync(path.join(workspaceDir(T, W), "flows/on-any.md"), "---\nname: on-any\ntrigger: storage\n---\n\n1. [[bot]] — Say so.\n");
  const unsaved = async () => [{ id: "live", handed }];
  let up = () => {};
  const both = new Promise<void>((r) => { up = r; });
  let puts = 0;
  s3.beforeRequest = async (r) => { if (r.method === "PUT") { if (++puts === 2) up(); await both; } };
  await Promise.all([materializeFiles(T, W, {}, { unsaved }), materializeFiles(T, W, {}, { unsaved })]);
  assert.equal(stored().length, 2);
  assert.equal(listRuns(T, W).filter((r) => r.flow === "on-any").length, 1);
});

for (const [what, newer] of [["is still there, and saved at the end", false], ["never replaces a newer upload", true]] as const) {
  test(`a run picked up again whose save failed: its edit ${what}`, async (t) => {
    await put("draft.txt", "v1");
    let handed: string | null = null;
    steps(t, { again: () => { handed = read("draft.txt"); delete process.env.FOLDRUN_STORAGE_QUOTA_MB; } });
    t.after(() => { delete process.env.FOLDRUN_STORAGE_QUOTA_MB; });
    const r = createFlowRun(T, W, [{ agent: "bot", instruction: "again", group: 1, optional: false }], "again", "queued");
    writeRun(T, W, r);
    const hashes: Record<string, string> = {};
    await materializeFiles(T, W, hashes);
    await writeStorageBaseline(workspaceDir(T, W), T, W, r.id, hashes); // its first drive, which died
    const edit = "x".repeat(2_000_000);
    write("draft.txt", edit);
    if (newer) await put("draft.txt", "v2");
    process.env.FOLDRUN_STORAGE_QUOTA_MB = "1";
    again("again");
    await driveRun(T, W, r);
    assert.equal(handed, edit);
    assert.equal(await bytes("draft.txt"), newer ? "v2" : edit);
    assert.equal(stored().length, newer ? 2 : 1);
  });
}

test("an edit a run only found there is not taken for its own work", async () => {
  await put("draft.txt", "v1");
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  write("draft.txt", "edited");
  const kept: Record<string, string> = {};
  await materializeFiles(T, W, {}, { kept, unsaved: async () => [{ id: "gone", handed }] });
  await put("draft.txt", "v2");
  // The run that wrote it is over; the one still live was handed it.
  await materializeFiles(T, W, {}, { unsaved: async () => [{ id: "live", handed, kept }] });
  assert.equal(read("draft.txt"), "v2");
  assert.deepEqual(stored(), ["draft.txt"]);
  // And a run picked up again still knows it.
  await writeStorageBaseline(workspaceDir(T, W), T, W, "r1", handed, kept);
  assert.deepEqual(await readDriveFiles(workspaceDir(T, W), T, W, "r1", "recovery"), { hashes: handed, kept });
});

test("a run picked up again does not save an edit it only found there", async (t) => {
  await put("draft.txt", "v1");
  let other = "";
  const drive = steps(t, {
    live: async () => { write("draft.txt", "edited"); await drive("other"); },
    other: async () => {
      other = [...drivingRuns].at(-1)!;
      const files = await readDriveFiles(workspaceDir(T, W), T, W, other, "recovery");
      assert.deepEqual(Object.keys(files?.kept ?? {}), ["draft.txt"]);
    },
  });
  const live = await drive("live");
  assert.notEqual(other, live.id);
  assert.equal(readRun(T, W, other)!.status, "completed");
  assert.equal(listStorage(T, W)[0]!.by, `run:${live.id}`);
});

test("a file another run saves while this one uploads it is saved once", async (t) => {
  const s3 = await onS3(t);
  await materializeFiles(T, W);
  write("a.txt", "a");
  s3.beforeRequest = async (r) => { if (r.method === "PUT") { s3.beforeRequest = undefined; await harvestFiles(T, W, "run:two", { changedFrom: {} }); } };
  const why = "it holds the secret TOK";
  const one = await harvestFiles(T, W, "run:one", { changedFrom: {}, check: async () => why });
  assert.deepEqual([one.saved, one.marked], [[], [{ path: "a.txt", why }]]);
  assert.deepEqual([listStorage(T, W)[0]!.by, listStorage(T, W)[0]!.secret], ["run:two", why]);
});

for (const third of [false, true]) {
  test(`an edit built on what a live run then saved keeps its name${third ? ", a third run starting meanwhile" : ""}`, async () => {
    await put("draft.txt", "v1");
    const a: Record<string, string> = {};
    await materializeFiles(T, W, a);
    write("draft.txt", "e1");
    const b: Record<string, string> = {};
    const kept: Record<string, string> = {};
    await materializeFiles(T, W, b, { kept, unsaved: async () => [{ id: "a", handed: a }] });
    assert.deepEqual((await harvestFiles(T, W, "run:a", { changedFrom: a })).saved, ["draft.txt"]);
    write("draft.txt", "e1+B");
    dropCopy(workspaceDir(T, W), "draft.txt"); // as a step's copy-back leaves it
    if (third) {
      const older = { id: "0", handed: { "draft.txt": "1".repeat(64) } };
      await materializeFiles(T, W, {}, { kept: {}, unsaved: async () => [older, { id: "b", handed: b, kept }] });
      assert.equal(read("draft.txt"), "e1+B");
    }
    assert.deepEqual((await harvestFiles(T, W, "run:b", { changedFrom: b, kept })).saved, ["draft.txt"]);
    assert.deepEqual(stored(), ["draft.txt"]);
    assert.equal(await bytes("draft.txt"), "e1+B");
  });
}

test("an edit its own run saves while it is being set aside, then deleted, does not come back", async (t) => {
  const s3 = await onS3(t);
  await put("draft.txt", "v1");
  const handed: Record<string, string> = {};
  await materializeFiles(T, W, handed);
  write("draft.txt", "edited");
  await put("draft.txt", "v2");
  s3.beforeRequest = async (r) => {
    if (r.method !== "PUT") return;
    s3.beforeRequest = undefined;
    const { saved } = await harvestFiles(T, W, "run:live", { changedFrom: handed });
    await deleteFile(T, W, saved[0]!);
  };
  await materializeFiles(T, W, {}, { unsaved: async () => [{ id: "live", handed }] });
  assert.deepEqual(stored(), ["draft.txt"]);
  assert.equal(read("draft.txt"), "v2");
});

test("the platform is told of a run's save before it reads a file, both when it is picked up again and at its end", async (t) => {
  await put("draft.txt", "v1");
  const seen: string[] = [];
  steps(t, { again: () => { seen.push("step"); write("late.txt", "more"); } });
  registerPlatform({ savingFiles: async (id, what, on) => { seen.push(`${id === r.id} ${what} ${on} ${stored().join(",")} ${await bytes("draft.txt")}`); } });
  t.after(() => registerPlatform({ savingFiles: undefined }));
  const r = createFlowRun(T, W, [{ agent: "bot", instruction: "again", group: 1, optional: false }], "again", "queued");
  writeRun(T, W, r);
  const hashes: Record<string, string> = {};
  await materializeFiles(T, W, hashes);
  await writeStorageBaseline(workspaceDir(T, W), T, W, r.id, hashes); // its first drive, which died
  write("draft.txt", "edited");
  again("again");
  await driveRun(T, W, r);
  assert.deepEqual(seen, [
    "true storage true draft.txt v1", "true storage false draft.txt edited",
    "step",
    "true outputs true draft.txt edited", "true outputs false draft.txt edited",
    "true storage true draft.txt edited", "true storage false draft.txt,late.txt edited",
  ]);
});

for (const fails of [true, false]) {
  test(`a platform that cannot note a run's save ${fails ? "before" : "after"} it costs the run nothing`, async (t) => {
    const drive = steps(t, { made: () => write("made.txt", "work") });
    registerPlatform({ savingFiles: async (_id, _what, on) => { if (on === fails) throw new Error("database down"); } });
    t.after(() => registerPlatform({ savingFiles: undefined }));
    const r = await drive("made");
    assert.equal(r.status, "completed");
    assert.equal(await bytes("made.txt"), "work");
    assert.ok(r.steps[0]!.events.some((e) => e.text === "files: saved made.txt"));
  });
}
