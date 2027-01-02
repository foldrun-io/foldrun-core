import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { copyForStep, warmTree } from "../src/file-sha.ts";
import { UNCHANGED_TAR_JS, handedLargeFiles, leftOutLine, storageLeftOut } from "../src/step-storage.ts";

// A step is given the large stored files its inputs: names, and sends back
// only the ones it changed (2 Jan 2027: 422 MB each way to answer "nothing to do").

const BIG = 1024 * 1024 + 7;
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
function project(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-step-storage-"));
  const put = (rel: string, size: number, fill: number) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), Buffer.alloc(size, fill));
  };
  put("storage/inputs/a.mp4", BIG, 1);
  put("storage/jobs/x/reel [1].mp4", BIG, 2);
  put("storage/notes.txt", 10, 3);
  put("state/huge.bin", BIG, 4);
  return root;
}
const all = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replaceAll("\\", "/")).sort();

test("no inputs: leaves nothing out; none leaves every large stored file out, and only those", () => {
  const root = project();
  try {
    assert.equal(storageLeftOut(root, undefined).paths.size, 0);
    const none = storageLeftOut(root, []);
    assert.deepEqual([...none.paths].sort(), ["storage/inputs/a.mp4", "storage/jobs/x/reel [1].mp4"]);
    assert.equal(none.bytes, 2 * BIG);
    assert.match(leftOutLine(none), /2 large files \(2 MB\) not brought/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a file, a glob, a folder with and without its slash each name what is in them", () => {
  const root = project();
  try {
    for (const g of ["storage/inputs/a.mp4", "storage/inputs/*.mp4", "storage/inputs/**", "storage/inputs", "storage/inputs/"]) {
      assert.deepEqual([...storageLeftOut(root, [g]).paths], ["storage/jobs/x/reel [1].mp4"], g);
    }
    assert.equal(storageLeftOut(root, ["storage/**"]).paths.size, 0);
    // One level is one level.
    assert.equal(storageLeftOut(root, ["storage/*"]).paths.size, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("brackets in a folder's name are letters, and so is a backslash", () => {
  const root = project();
  try {
    fs.mkdirSync(path.join(root, "storage/Footage [1]"));
    fs.writeFileSync(path.join(root, "storage/Footage [1]/c.mp4"), Buffer.alloc(BIG, 6));
    assert.equal(storageLeftOut(root, ["storage/Footage [1]"]).paths.has("storage/Footage [1]/c.mp4"), false);
    if (path.sep === "/") {
      fs.writeFileSync(path.join(root, "storage/a\\b.mp4"), Buffer.alloc(BIG, 6));
      const left = storageLeftOut(root, []).paths;
      assert.ok(left.has("storage/a\\b.mp4") && !left.has("storage/a/b.mp4"));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the staged folder is without what was left out, and has all the rest", async () => {
  const root = project();
  const to = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-step-staged-"));
  try {
    const left = storageLeftOut(root, ["storage/inputs/"]);
    await copyForStep(root, to, (rel) => left.paths.has(rel));
    assert.deepEqual(all(to), ["state/huge.bin", "storage/inputs/a.mp4", "storage/notes.txt"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(to, { recursive: true, force: true });
  }
});

test("the handed list: large stored files with their sha, from a folder or its record", async () => {
  const root = project();
  try {
    await warmTree(root);
    const a = sha(Buffer.alloc(BIG, 1));
    assert.deepEqual(handedLargeFiles(root).sort(), [["storage/inputs/a.mp4", a], ["storage/jobs/x/reel [1].mp4", sha(Buffer.alloc(BIG, 2))]]);
    assert.deepEqual(handedLargeFiles({ "storage/inputs/a.mp4": a, "state/huge.bin": "x", "storage/line\nbreak": "y" }), [["storage/inputs/a.mp4", a]]);
    assert.deepEqual(handedLargeFiles(undefined), []);
    // A delegated job replaced it mid-step: the step may have put the first bytes back.
    assert.deepEqual(handedLargeFiles(root, { "storage/inputs/a.mp4": "job" }).map(([rel]) => rel), ["storage/jobs/x/reel [1].mp4"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The sandbox's tar is GNU tar. On a Mac it is gtar, when installed.
const gnu = ["tar", "gtar"].map((t) => spawnSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim())
  .find((t) => t && /GNU tar/.test(spawnSync(t, ["--version"], { encoding: "utf8" }).stdout));

test("the sandbox packs changed, new and small files, and not the large ones left as they were", { skip: gnu ? false : "needs GNU tar" }, async () => {
  const root = project();
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-step-box-"));
  try {
    await warmTree(root);
    const handed = handedLargeFiles(root);
    fs.mkdirSync(path.join(box, "bin"));
    fs.symlinkSync(gnu!, path.join(box, "bin/tar"));
    const pack = (stdin: string) => {
      const r = spawnSync(process.execPath, ["-e", UNCHANGED_TAR_JS, root], { input: stdin, maxBuffer: 64e6, env: { ...process.env, PATH: `${box}/bin:${process.env.PATH}` } });
      assert.equal(r.status, 0, String(r.stderr));
      const out = fs.mkdtempSync(path.join(box, "out-"));
      assert.equal(spawnSync(gnu!, ["x", "-C", out], { input: r.stdout }).status, 0);
      return all(out);
    };
    assert.deepEqual(pack(JSON.stringify(handed)), ["state/huge.bin", "storage/notes.txt"]);
    // Same size and time, other bytes: it is the bytes that count.
    const reel = path.join(root, "storage/jobs/x/reel [1].mp4"), was = fs.statSync(reel);
    fs.writeFileSync(reel, Buffer.alloc(BIG, 9));
    fs.utimesSync(reel, was.atime, was.mtime);
    fs.writeFileSync(path.join(root, "storage/new.mp4"), Buffer.alloc(BIG, 5));
    fs.rmSync(path.join(root, "storage/inputs/a.mp4"));
    assert.deepEqual(pack(JSON.stringify(handed)), ["state/huge.bin", "storage/jobs/x/reel [1].mp4", "storage/new.mp4", "storage/notes.txt"]);
    // No list it can read: all of it.
    assert.equal(pack("not json").length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(box, { recursive: true, force: true });
  }
});

test("writing where a file was not brought keeps the project's version", async () => {
  const { applyContainerChanges } = await import("../src/run-container.ts");
  const root = project();
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-step-wrote-"));
  try {
    for (const size of [5, BIG]) {
      const given = path.join(box, `in-${size}`), back = path.join(box, `out-${size}`);
      const left = storageLeftOut(root, []);
      await copyForStep(root, given, (rel) => left.paths.has(rel));
      fs.mkdirSync(path.join(back, "storage/inputs"), { recursive: true });
      fs.writeFileSync(path.join(back, "storage/inputs/a.mp4"), Buffer.alloc(size, 7));
      await warmTree(back);
      const notes: string[] = [];
      const applied = applyContainerChanges(root, back, given, (m) => notes.push(m));
      assert.deepEqual(fs.readFileSync(path.join(root, "storage/inputs/a.mp4")), Buffer.alloc(BIG, 1), "the project's file is as it was");
      assert.equal(applied.length, 1);
      assert.match(applied[0], /^storage\/inputs\/a\.conflict-.*\.mp4$/);
      assert.match(notes.join("\n"), /write-back conflict/);
      assert.ok(fs.existsSync(path.join(root, "storage/jobs/x/reel [1].mp4")), "a file that did not come back is not deleted");
      fs.rmSync(path.join(root, applied[0]));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(box, { recursive: true, force: true });
  }
});

test("a test run's earlier files follow the same rule", async () => {
  const { overlayTestWrites } = await import("../src/test-mode.ts");
  const root = project();
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-step-test-"));
  try {
    fs.mkdirSync(path.join(copy, "storage/inputs"), { recursive: true });
    fs.writeFileSync(path.join(copy, "storage/inputs/a.mp4"), "older");
    const laid = overlayTestWrites(copy, root, storageLeftOut(root, ["storage/jobs/"]).paths);
    assert.ok(laid.includes("storage/jobs/x/reel [1].mp4") && laid.includes("storage/notes.txt"));
    assert.equal(fs.existsSync(path.join(copy, "storage/inputs/a.mp4")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(copy, { recursive: true, force: true });
  }
});
