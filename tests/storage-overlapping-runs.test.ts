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
import { copySha, noteCopy } from "../src/storage-copies.ts";
import { listRuns, readRun, workspaceDir, writeRun } from "../src/store.ts";
import { createFlowRun, driveRun, drivingRuns, unsavedRunsHere } from "../src/runner.ts";
import { writeStorageBaseline } from "../src/step-state.ts";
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
afterEach(() => {
  fs.rmSync(data, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});

/** Runs whose steps are the functions given, by the step's instruction. */
function steps(t: TestContext, work: Record<string, () => void | Promise<void>>) {
  const prevIso = platform.isolation;
  const prev = process.env.FOLDRUN_RUN_ISOLATION;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  let current = "";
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
  await materializeFiles(T, W, next, { unsaved: async () => { if (!asked++) write("draft.txt", "fourth"); return [{ id: "live", handed }]; } });
  assert.equal(read("draft.txt"), "fourth");
  assert.deepEqual((await harvestFiles(T, W, "run:next", { changedFrom: next })).saved, []);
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
