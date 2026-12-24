// A step that wrote more than the worker has memory for is still collected:
// large files are compared by hash and copied in pieces, and no file's bytes
// are kept until the end (24 Dec 2026: 1.2 GB took the worker down on each claim).
//
//   node --test tests/collect-large-files.test.ts

import { test, mock } from "node:test";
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
    fs.chmodSync(d.host("storage/changed.bin"), 0o640);
    const notes: string[] = [];
    const baseline = how === "folder" ? d.dir("in") : hashTree(d.dir("in"));
    const applied = applyContainerChanges(d.dir("host"), d.dir("out"), baseline, (m) => notes.push(m));
    const read = (rel: string) => sha(fs.readFileSync(d.host(rel)));
    assert.equal(read("storage/same.bin"), sha(theirs));
    assert.equal(read("storage/changed.bin"), sha(mine));
    assert.equal(fs.statSync(d.host("storage/changed.bin")).mode & 0o777, 0o640, "its mode is kept");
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

test("a test run's conflict stays aside, large or small", (t) => {
  const d = dirs(t);
  for (const [name, size] of [["big", BIG], ["small", 1000]] as const) {
    d.handed(`state/${name}.bin`, fill(1, 1, size));
    d.host(`state/${name}.bin`, fill(2, 2, size));
    d.out(`state/${name}.bin`, fill(3, 3, size));
  }
  // Over the size that is merged: decided without reading it.
  const row = "row\n".repeat(34 * MB / 4);
  d.handed("state/huge.log", row); d.host("state/huge.log", row + "theirs\n"); d.out("state/huge.log", row + "mine\n");
  const applied = applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in"), undefined, { to: d.dir("aside"), note: () => {} });
  assert.deepEqual(applied, []);
  assert.deepEqual(fs.readdirSync(d.host("state")).sort(), ["big.bin", "huge.log", "small.bin"]);
  assert.equal(sha(fs.readFileSync(d.aside("state/big.bin"))), sha(fill(3, 3)));
  assert.equal(sha(fs.readFileSync(d.aside("state/small.bin"))), sha(fill(3, 3, 1000)));
  // Live, the same huge append is kept beside the project's, not merged.
  applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in"));
  const copy = fs.readdirSync(d.host("state")).find((f) => f.startsWith("huge.conflict-"));
  assert.ok(copy && fs.readFileSync(d.host(`state/${copy}`), "utf8").endsWith("mine\n"));
  assert.ok(fs.readFileSync(d.host("state/huge.log"), "utf8").endsWith("theirs\n"));
});

test("a step that empties a large file does not have the old one read whole", (t) => {
  const d = dirs(t);
  for (const at of [d.handed, d.host]) at("state/log.txt", fill(1, 65));
  d.out("state/log.txt", "fresh\n");
  const read = mock.method(fs, "readFileSync");
  t.after(() => read.mock.restore());
  applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in"));
  const whole = read.mock.calls.filter((c) => Buffer.isBuffer(c.result) && c.result.length >= BIG).length;
  read.mock.restore();
  assert.equal(whole, 0);
  assert.equal(fs.readFileSync(d.host("state/log.txt"), "utf8"), "fresh\n");
});

test("the project's file replaced while it is compared: looked at again, the step's work is not dropped", (t) => {
  const d = dirs(t);
  d.handed("storage/a.bin", fill(1, 1)); d.host("storage/a.bin", fill(1, 1)); d.out("storage/a.bin", fill(2, 2));
  const target = d.host("storage/a.bin");
  const real = fs.lstatSync;
  let swaps = 0;
  const look = (times: number) => mock.method(fs, "lstatSync", ((f: string, o?: object) => {
    const st = real(f, o as never);
    if (f === target && new Error().stack!.includes("applyLarge") && swaps < times) {
      swaps++;
      fs.writeFileSync(d.host("next"), fill(9, 9));
      fs.renameSync(d.host("next"), target); // another process, between the look and the open
    }
    return st;
  }) as never);
  const m = look(1);
  t.after(() => m.mock.restore());
  const applied = applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in"));
  m.mock.restore();
  assert.equal(swaps, 1);
  assert.equal(applied.length, 1);
  assert.match(applied[0], /a\.conflict-/);
  assert.equal(sha(fs.readFileSync(d.host(applied[0]))), sha(fill(2, 2)));
  assert.equal(sha(fs.readFileSync(target)), sha(fill(9, 9)));
  // Never readable: the copy-back fails, so the sandbox is not let go.
  swaps = 0;
  const m2 = look(100);
  t.after(() => m2.mock.restore());
  assert.throws(() => applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in")), /the project's storage\/a\.bin could not be read/);
  m2.mock.restore();
});

test("a disk that fills midway leaves the project's file as it was, and nothing half written", (t) => {
  const d = dirs(t);
  d.handed("storage/a.bin", fill(1, 1)); d.host("storage/a.bin", fill(1, 1)); d.out("storage/a.bin", fill(2, 2));
  const real = fs.writeSync;
  let n = 0;
  const m = mock.method(fs, "writeSync", ((...a: unknown[]) => {
    if (++n > 3) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return (real as (...x: unknown[]) => number)(...a);
  }) as never);
  t.after(() => m.mock.restore());
  assert.throws(() => applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in")), /ENOSPC/);
  m.mock.restore();
  assert.equal(sha(fs.readFileSync(d.host("storage/a.bin"))), sha(fill(1, 1)));
  const left = fs.readdirSync(d.dir("host"), { recursive: true }).filter((f) => String(f).endsWith(".tmp"));
  assert.deepEqual(left, []);
  // The retry takes it, with no conflict copy beside it.
  assert.deepEqual(applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in")), ["storage/a.bin"]);
  assert.equal(sha(fs.readFileSync(d.host("storage/a.bin"))), sha(fill(2, 2)));
});

test("a large file a sandbox: own job handed back is not the step's change; an approved step's large code comes back", (t) => {
  const d = dirs(t);
  const job = fill(5, 5);
  d.out("storage/job.bin", job);
  d.host("storage/job.bin", fill(6, 6)); // the project moved on since the job's reply landed
  d.out(".foldrun/copied-back.json", JSON.stringify({ "storage/job.bin": sha(job) }));
  d.out("tools/x/run.mjs", fill(7, 7));
  const kept: string[] = [];
  const applied = applyContainerChanges(d.dir("host"), d.dir("out"), {}, undefined, undefined, { handedBack: { "storage/job.bin": sha(job) }, allowConfig: true, onKept: (k) => kept.push(k.path) });
  assert.deepEqual([applied, kept], [["tools/x/run.mjs"], ["tools/x/run.mjs"]]);
  assert.equal(sha(fs.readFileSync(d.host("storage/job.bin"))), sha(fill(6, 6)));
});

for (const [what, baseline] of [["beside it as a conflict", true], ["as work of its own when it was a new file", false]] as const) {
  test(`a save by someone else while the large copy is made is kept: the step's goes ${what}`, (t) => {
    const d = dirs(t);
    if (baseline) { d.handed("storage/a.bin", fill(1, 1)); d.host("storage/a.bin", fill(1, 1)); }
    d.out("storage/a.bin", fill(2, 2));
    const target = path.join(d.dir("host"), "storage/a.bin");
    const real = fs.writeSync;
    let saved = false;
    const m = mock.method(fs, "writeSync", ((...a: unknown[]) => {
      if (!saved) { saved = true; d.host("storage/a.bin", fill(9, 9)); }
      return (real as (...x: unknown[]) => number)(...a);
    }) as never);
    t.after(() => m.mock.restore());
    const applied = applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in"));
    m.mock.restore();
    assert.equal(sha(fs.readFileSync(target)), sha(fill(9, 9)), "the other's save is not lost");
    assert.equal(applied.length, 1);
    assert.match(applied[0]!, /a\.conflict-/);
    assert.equal(sha(fs.readFileSync(d.host(applied[0]!))), sha(fill(2, 2)));
  });
}

test("a project file that never stands still: the copy-back fails, and theirs stays", (t) => {
  const d = dirs(t);
  // No baseline: every try would write over it.
  d.host("storage/a.bin", fill(1, 1)); d.out("storage/a.bin", fill(2, 2));
  const real = fs.writeSync;
  let n = 0, saving = false; // saving a file calls writeSync itself
  const m = mock.method(fs, "writeSync", ((...a: unknown[]) => {
    if (!saving) { saving = true; d.host("storage/a.bin", fill(9, 100 + n++)); saving = false; }
    return (real as (...x: unknown[]) => number)(...a);
  }) as never);
  t.after(() => m.mock.restore());
  assert.throws(() => applyContainerChanges(d.dir("host"), d.dir("out")), /kept changing while/);
  m.mock.restore();
  assert.equal(sha(fs.readFileSync(d.host("storage/a.bin"))), sha(fill(9, 99 + n)));
});

test("bytes that are not UTF-8 are never merged as text", (t) => {
  const d = dirs(t);
  const latin = (s: string) => Buffer.from(s, "latin1");
  d.handed("state/log.txt", "log\n"); d.host("state/log.txt", latin("log\nété\n")); d.out("state/log.txt", latin("log\nthé\n"));
  const [copy] = applyContainerChanges(d.dir("host"), d.dir("out"), d.dir("in"));
  assert.match(copy!, /log\.conflict-/);
  assert.deepEqual(fs.readFileSync(d.host("state/log.txt")), latin("log\nété\n"));
  assert.deepEqual(fs.readFileSync(d.host(copy!)), latin("log\nthé\n"));
});
