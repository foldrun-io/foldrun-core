// A step that wrote more than the worker has memory for is still collected:
// large files are compared by hash and copied in pieces, and no file's bytes
// are kept until the end (24 Dec 2026: 1.2 GB took the worker down on each claim).
//
//   node --test tests/collect-large-files.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { applyContainerChanges, hashTree } from "../src/run-container.ts";

const MB = 1024 * 1024;
const BIG = 9 * MB; // over the size from which files are handled in pieces
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const fill = (n: number, seed: number, size = BIG) => { const b = Buffer.alloc(size, seed); b.writeUInt32LE(n, size - 4); return b; };

function dirs(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-large-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (d: string) => (rel: string, body?: Buffer | string) => {
    const f = path.join(root, d, rel);
    if (body !== undefined) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); }
    return f;
  };
  for (const d of ["host", "in", "out", "aside"]) fs.mkdirSync(path.join(root, d));
  return { root, host: at("host"), handed: at("in"), out: at("out"), aside: at("aside"), dir: (d: string) => path.join(root, d) };
}

// The limit is on the whole process (its peak resident size): file bytes live
// outside the JavaScript heap, so a heap limit would not see them.
test("files that together pass the memory limit are collected inside it: large ones, and many small ones", (t) => {
  const d = dirs(t);
  const LIMIT = 200;
  for (let i = 0; i < 5; i++) {
    const f = d.out(`storage/videos/${i}.bin`, "");
    fs.truncateSync(f, 60 * MB + i);
  }
  for (let i = 0; i < 100; i++) d.out(`storage/pictures/${i}.bin`, fill(i, 7, 3 * MB));
  const child = path.join(d.root, "child.mjs");
  const src = (f: string) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../src", f)).href);
  fs.writeFileSync(child, `
    import { applyContainerChanges } from ${src("run-container.ts")};
    const peak = () => process.resourceUsage().maxRSS / 1024;
    const before = peak();
    const applied = applyContainerChanges(${JSON.stringify(d.dir("host"))}, ${JSON.stringify(d.dir("out"))}, {});
    console.log(JSON.stringify({ n: applied.length, grew: Math.round(peak() - before) }));
  `);
  const run = spawnSync(process.execPath, ["--no-warnings", child], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  assert.equal(run.status, 0, run.stderr);
  const got = JSON.parse(run.stdout.trim().split("\n").at(-1)!);
  assert.equal(got.n, 105);
  assert.ok(got.grew < LIMIT, `collecting 600 MB took ${got.grew} MB more memory, over ${LIMIT}`);
  assert.equal(fs.statSync(d.host("storage/videos/4.bin")).size, 60 * MB + 4);
});

for (const how of ["folder", "hashes"] as const) {
  test(`a large file follows the same rules as a small one (baseline: ${how})`, (t) => {
    const d = dirs(t);
    const old = fill(1, 1), mine = fill(2, 2), theirs = fill(3, 3);
    for (const f of ["same", "changed", "both"]) for (const at of [d.host, d.handed, d.out]) at(`storage/${f}.bin`, old);
    // Untouched by the step, changed on the project meanwhile: the project's stays.
    d.host("storage/same.bin", theirs);
    d.out("storage/changed.bin", mine);
    d.out("storage/new.bin", mine);
    // Changed on both sides.
    d.host("storage/both.bin", theirs);
    d.out("storage/both.bin", mine);
    const inode = fs.statSync(d.host("storage/changed.bin")).ino;
    const notes: string[] = [];
    const baseline = how === "folder" ? d.dir("in") : hashTree(d.dir("in"));
    const applied = applyContainerChanges(d.dir("host"), d.dir("out"), baseline, (m) => notes.push(m));
    const read = (rel: string) => sha(fs.readFileSync(d.host(rel)));
    assert.equal(read("storage/same.bin"), sha(theirs));
    assert.equal(read("storage/changed.bin"), sha(mine));
    assert.equal(fs.statSync(d.host("storage/changed.bin")).ino, inode, "written in place, as before");
    assert.equal(read("storage/new.bin"), sha(mine));
    assert.equal(read("storage/both.bin"), sha(theirs), "the project's version is kept");
    const copy = fs.readdirSync(d.host("storage")).find((f) => f.startsWith("both.conflict-"));
    assert.ok(copy, "and the step's is beside it");
    assert.equal(read(`storage/${copy}`), sha(mine));
    assert.equal(applied.length, 3);
    assert.ok(notes.some((n) => n.includes("write-back conflict on storage/both.bin")));
  });
}

test("a large append on both sides is still merged", (t) => {
  const d = dirs(t);
  const base = "row\n".repeat(BIG / 4);
  d.handed("state/log.txt", base);
  d.host("state/log.txt", base + "theirs\n");
  d.out("state/log.txt", base + "mine\n");
  applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in"));
  assert.ok(fs.readFileSync(d.host("state/log.txt"), "utf8").endsWith("row\ntheirs\nmine\n"));
});

test("a large file a test run wrote goes aside, and large code is refused", (t) => {
  const d = dirs(t);
  d.out("storage/big.bin", fill(1, 1));
  d.out("tools/x/run.mjs", fill(2, 2));
  const refused: string[] = [], notes: string[] = [];
  applyContainerChanges(d.dir("host"), d.dir("out"), {}, undefined, { to: d.dir("aside"), note: (rel, s) => notes.push(`${rel}: ${s}`) }, { onRefused: (r) => refused.push(r.path) });
  assert.ok(!fs.existsSync(d.host("storage/big.bin")));
  assert.equal(fs.statSync(d.aside("storage/big.bin")).size, BIG);
  assert.equal(notes.length, 1);
  assert.deepEqual(refused, ["tools/x/run.mjs"]);
  assert.ok(!fs.existsSync(d.host("tools/x/run.mjs")));
});
