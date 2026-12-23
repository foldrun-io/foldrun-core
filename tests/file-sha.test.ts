import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyAllButLarge, copyForStep, knownFileSha, warmFileSha, warmTree, LARGE_FILE_BYTES } from "../src/file-sha.ts";
import { applyContainerChanges, hashTree } from "../src/run-container.ts";

const shaOf = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const dir = (t: { after: (f: () => void) => void }) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-filesha-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const big = (fill: string) => Buffer.alloc(LARGE_FILE_BYTES + 7, fill);

test("a large file's hash is known only while the file is the one hashed", async (t) => {
  const file = path.join(dir(t), "a.bin");
  fs.writeFileSync(file, big("a"));
  assert.equal(knownFileSha(file), null);
  await warmFileSha(file);
  assert.equal(knownFileSha(file), shaOf(big("a")));
  // The same size, and the old date put back: the ctime tells.
  const was = fs.statSync(file);
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(file, big("b"));
  fs.utimesSync(file, was.atime, was.mtime);
  assert.equal(knownFileSha(file), null);
  await warmFileSha(file);
  assert.equal(knownFileSha(file), shaOf(big("b")));
  // Another file in its place.
  fs.writeFileSync(file + ".new", big("c"));
  fs.renameSync(file + ".new", file);
  assert.equal(knownFileSha(file), null);
});

test("a file written while it is hashed is not known; a small one, a link and a missing one never are", async (t) => {
  const d = dir(t);
  const file = path.join(d, "a.bin");
  fs.writeFileSync(file, big("a"));
  const warming = warmFileSha(file);
  await new Promise((r) => setTimeout(r, 50));
  fs.writeFileSync(file, big("b"));
  await warming;
  assert.notEqual(knownFileSha(file), shaOf(big("a")));
  fs.writeFileSync(path.join(d, "small"), "x");
  fs.symlinkSync(file, path.join(d, "link"));
  for (const n of ["small", "link", "gone"]) {
    await warmFileSha(path.join(d, n));
    assert.equal(knownFileSha(path.join(d, n)), null, n);
  }
});

test("a step's copy has every file, date and mode, and leaves out what is skipped", async (t) => {
  const d = dir(t);
  const from = path.join(d, "from"), to = path.join(d, "to");
  fs.mkdirSync(path.join(from, "storage/jobs/empty"), { recursive: true });
  fs.mkdirSync(path.join(from, ".foldrun"));
  fs.writeFileSync(path.join(from, "storage/jobs/video.mp4"), big("v"), { mode: 0o640 });
  fs.writeFileSync(path.join(from, "storage/note.md"), "n");
  fs.writeFileSync(path.join(from, "storage/skipped.mp4"), big("s"));
  fs.writeFileSync(path.join(from, "AGENTS.md"), "a");
  fs.writeFileSync(path.join(from, ".foldrun/x"), big("x"));
  const old = new Date("2026-01-02T03:04:05Z");
  fs.utimesSync(path.join(from, "storage/jobs/video.mp4"), old, old);
  await copyForStep(from, to, (rel) => rel === ".foldrun" || rel === path.join("storage", "skipped.mp4"));
  assert.deepEqual((fs.readdirSync(to, { recursive: true }) as string[]).sort(), ["AGENTS.md", "storage", "storage/jobs", "storage/jobs/empty", "storage/jobs/video.mp4", "storage/note.md"]);
  const st = fs.statSync(path.join(to, "storage/jobs/video.mp4"));
  assert.equal(st.mtime.toISOString(), old.toISOString());
  assert.equal(st.mode & 0o777, 0o640);
  assert.deepEqual(fs.readFileSync(path.join(to, "storage/jobs/video.mp4")), big("v"));
});

test("copy-back with hashes known ahead: an untouched large file keeps a newer project version, a changed one lands", async (t) => {
  for (const byHash of [false, true]) {
    const d = dir(t);
    const host = path.join(d, "host"), handed = path.join(d, "in"), out = path.join(d, "out");
    for (const w of [host, handed, out]) {
      fs.mkdirSync(path.join(w, "storage"), { recursive: true });
      for (const n of ["same.mp4", "mine.mp4"]) fs.writeFileSync(path.join(w, "storage", n), big("0"));
    }
    fs.writeFileSync(path.join(host, "storage/same.mp4"), big("p")); // a person's upload meanwhile
    fs.writeFileSync(path.join(out, "storage/mine.mp4"), big("1")); // the step's own work
    await warmTree(handed);
    await warmTree(out);
    const applied = applyContainerChanges(host, out, byHash ? hashTree(handed) : handed);
    assert.deepEqual(applied, ["storage/mine.mp4"]);
    assert.deepEqual(fs.readFileSync(path.join(host, "storage/same.mp4")), big("p"));
    assert.deepEqual(fs.readFileSync(path.join(host, "storage/mine.mp4")), big("1"));
  }
});

test("large files renamed, deleted or already staged read-only before their copy", async (t) => {
  const d = dir(t);
  const from = path.join(d, "from"), to = path.join(d, "to");
  fs.mkdirSync(path.join(from, "storage"), { recursive: true });
  for (const n of ["old.mp4", "gone.mp4", "ro.mp4"]) fs.writeFileSync(path.join(from, "storage", n), big(n[0]), { mode: 0o444 });
  const large = copyAllButLarge(from, to, () => false);
  fs.renameSync(path.join(from, "storage/old.mp4"), path.join(from, "storage/new.mp4"));
  fs.rmSync(path.join(from, "storage/gone.mp4"));
  for (const n of ["gone.mp4", "ro.mp4"]) fs.writeFileSync(path.join(to, "storage", n), "half", { mode: 0o444 });
  await large();
  assert.deepEqual(fs.readdirSync(path.join(to, "storage")).sort(), ["new.mp4", "ro.mp4"]);
  assert.deepEqual(fs.readFileSync(path.join(to, "storage/ro.mp4")), big("r"));
  assert.deepEqual(fs.readFileSync(path.join(to, "storage/new.mp4")), big("o"));
});

test("a folder staged where a large file now is gives way to it", async (t) => {
  const d = dir(t);
  const from = path.join(d, "from"), to = path.join(d, "to");
  fs.mkdirSync(path.join(from, "storage/x"), { recursive: true });
  fs.writeFileSync(path.join(from, "storage/x/small"), "s");
  fs.writeFileSync(path.join(from, "storage/a.mp4"), big("a"));
  const large = copyAllButLarge(from, to, () => false);
  fs.rmSync(path.join(from, "storage/x"), { recursive: true });
  fs.renameSync(path.join(from, "storage/a.mp4"), path.join(from, "storage/x"));
  await large();
  assert.deepEqual(fs.readdirSync(path.join(to, "storage")), ["x"]);
  assert.deepEqual(fs.readFileSync(path.join(to, "storage/x")), big("a"));
});

test("a fresh large file is hashed even when the timer fires early", async (t) => {
  const file = path.join(dir(t), "a.bin");
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (f: () => void, ms: number) => real(f, ms - 5));
  fs.writeFileSync(file, big("a"));
  await warmFileSha(file);
  assert.equal(knownFileSha(file), shaOf(big("a")));
});
