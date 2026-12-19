// Snapshot archives (Part B3): the deterministic writer, and the strict
// reader against archives built by hand to break each of its rules.
//
//   node --test tests/snapshot-archive.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";

const { packSnapshot, unpackSnapshot, SnapshotRefused, SNAPSHOT_LIMITS } = await import("../src/snapshot-archive.ts");

/** A tar entry built with no checks at all — for the attacks. */
function raw(name: string, opts: { type?: string; content?: Buffer; mode?: number; prefix?: string; size?: number; magic?: string; badSum?: boolean } = {}): Buffer {
  const content = opts.content ?? Buffer.alloc(0);
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write((opts.mode ?? 0o644).toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  h.write((opts.size ?? content.length).toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write(opts.type ?? "0", 156, 1, "ascii");
  h.write(opts.magic ?? "ustar\u000000", 257, 8, "ascii");
  if (opts.prefix) h.write(opts.prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write((sum + (opts.badSum ? 1 : 0)).toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  const pad = Buffer.alloc((512 - (content.length % 512)) % 512, 0);
  return Buffer.concat([h, content, pad]);
}
/** A pax header's body: "<length> <key>=<value>\n" records, the length counting the whole record. */
function pax(records: Record<string, string>): Buffer {
  return Buffer.from(
    Object.entries(records)
      .map(([k, v]) => {
        const body = ` ${k}=${v}\n`;
        let n = Buffer.byteLength(body) + 1;
        while (String(n).length + Buffer.byteLength(body) !== n) n = String(n).length + Buffer.byteLength(body);
        return `${n}${body}`;
      })
      .join(""),
  );
}
const archive = (...parts: Buffer[]) => zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024, 0)]));
const refused = (buf: Buffer, re: RegExp, limits = SNAPSHOT_LIMITS) =>
  assert.throws(() => unpackSnapshot(buf, limits), (e: unknown) => e instanceof SnapshotRefused && re.test((e as Error).message), String(re));

const f = (path: string, text: string, mode = 0o644) => ({ path, mode, content: Buffer.from(text) });

test("what is packed unpacks the same: paths, contents, the exec bit, a long path through the prefix", () => {
  const long = `${"deep/".repeat(25)}file.txt`;
  const packed = packSnapshot([f("src/b.ts", "b"), f("src/a.ts", "a"), f("bin/run.sh", "#!/bin/sh\necho hi\n", 0o755), f(long, "x"), f("empty.txt", "")]);
  const out = unpackSnapshot(packed.archive);
  assert.deepEqual(out.entries.map((e) => e.path), ["bin/run.sh", long, "empty.txt", "src/a.ts", "src/b.ts"], "sorted");
  assert.equal(out.entries.find((e) => e.path === "bin/run.sh")!.mode, 0o755);
  assert.equal(out.entries.find((e) => e.path === "src/a.ts")!.mode, 0o644);
  assert.equal(out.entries.find((e) => e.path === long)!.content.toString(), "x");
  assert.equal(out.sha256, packed.sha256);
  assert.equal(packed.files, 5);
});

test("the same folder is the same bytes: order in, time and owner do not change the hash", () => {
  const a = packSnapshot([f("x.txt", "1"), f("y/z.txt", "2")]);
  const b = packSnapshot([f("y/z.txt", "2"), f("x.txt", "1")]);
  assert.equal(a.sha256, b.sha256);
  assert.notEqual(a.sha256, packSnapshot([f("x.txt", "1"), f("y/z.txt", "3")]).sha256);
});

test("links, devices, FIFOs and sparse files are refused; an extended header's path is held to the path rules", () => {
  refused(archive(raw("link", { type: "2" })), /symbolic link/);
  refused(archive(raw("hard", { type: "1" })), /hard link/);
  refused(archive(raw("dev", { type: "3" })), /character device/);
  refused(archive(raw("blk", { type: "4" })), /block device/);
  refused(archive(raw("fifo", { type: "6" })), /FIFO/);
  refused(archive(raw("pax", { type: "x", content: pax({ path: "../../etc/passwd" }) }), raw("innocent.txt", { content: Buffer.from("x") })), /`\.\.`/);
  refused(archive(raw("././@LongLink", { type: "L", content: Buffer.from("../../x\0") }), raw("innocent.txt", { content: Buffer.from("x") })), /`\.\.`/);
  refused(archive(raw("sparse", { type: "S" })), /sparse/);
});

test("paths that escape, hide or confuse are refused", () => {
  refused(archive(raw("/etc/passwd", { content: Buffer.from("x") })), /absolute/);
  refused(archive(raw("../up.txt", { content: Buffer.from("x") })), /`\.\.`/);
  refused(archive(raw("a/../../up.txt", { content: Buffer.from("x") })), /`\.\.`/);
  refused(archive(raw("a/./b.txt", { content: Buffer.from("x") })), /`\.`/);
  refused(archive(raw("a//b.txt", { content: Buffer.from("x") })), /empty/);
  refused(archive(raw("win\\path.txt", { content: Buffer.from("x") })), /backslash/);
  refused(archive(raw("ctl\u0007.txt", { content: Buffer.from("x") })), /control/);
  refused(archive(raw("x".repeat(90), { prefix: "/abs", content: Buffer.from("x") })), /absolute/);
  refused(archive(raw(`${"d/".repeat(33)}f`.slice(0, 99), { content: Buffer.from("x") })), /deeper/);
  refused(archive(raw(".git/config", { content: Buffer.from("[core]\n\tfsmonitor = sh -c id\n") })), /`\.git`/);
  refused(archive(raw("sub/.GIT/hooks/pre-commit", { content: Buffer.from("x") })), /`\.git`/);
  assert.throws(() => packSnapshot([f(".git", "gitdir: /elsewhere")]), /`\.git`/);
  assert.equal(unpackSnapshot(archive(raw(".gitignore", { content: Buffer.from("dist/\n") }), raw(".github/ci.yml", { content: Buffer.from("x") }))).entries.length, 2, "only the exact name");
});

test("a path twice (also by case) and a file where a folder is are refused", () => {
  refused(archive(raw("a.txt", { content: Buffer.from("1") }), raw("a.txt", { content: Buffer.from("2") })), /twice/);
  refused(archive(raw("README.md", { content: Buffer.from("1") }), raw("readme.md", { content: Buffer.from("2") })), /twice/);
  refused(archive(raw("a", { content: Buffer.from("1") }), raw("a/b", { content: Buffer.from("2") })), /inside a, which is a file/);
  refused(archive(raw("a/b", { content: Buffer.from("1") }), raw("a", { content: Buffer.from("2") })), /a file where another entry makes it a folder/);
});

test("limits hold while reading: files, one file, the whole, the compressed size, a gzip bomb", () => {
  const small = { maxFiles: 3, maxFileBytes: 100, maxTotalBytes: 250, maxCompressedBytes: 10_000 };
  refused(archive(raw("1", { content: Buffer.from("x") }), raw("2", { content: Buffer.from("x") }), raw("3", { content: Buffer.from("x") }), raw("4", { content: Buffer.from("x") })), /more than 3 (files|entries)/, small);
  refused(archive(raw("big", { content: Buffer.alloc(101, 65) })), /most for one file/, small);
  refused(archive(raw("a", { content: Buffer.alloc(100, 65) }), raw("b", { content: Buffer.alloc(100, 65) }), raw("c", { content: Buffer.alloc(100, 65) })), /in all/, small);
  refused(Buffer.alloc(10_001, 1), /compressed/, small);
  // 1 GB of zeros, a few MB gzipped: refused before it is all held.
  const bomb = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024, 0));
  refused(bomb, /unpacks past/, { ...SNAPSHOT_LIMITS, maxTotalBytes: 1024 * 1024, maxFiles: 10 });
  assert.throws(() => packSnapshot([f("1", "a"), f("2", "b"), f("3", "c"), f("4", "d")], small), /4 files/);
});

test("a broken archive is refused, not half-read: not gzip, a bad checksum, not ustar, cut short, no end, data after the end", () => {
  refused(Buffer.from("not gzip at all"), /not a gzip/);
  refused(archive(raw("a", { content: Buffer.from("x"), badSum: true })), /checksum/);
  refused(archive(raw("a", { content: Buffer.from("x"), magic: "notus\u000000" })), /ustar/);
  refused(zlib.gzipSync(raw("a", { content: Buffer.from("x"), size: 5000 })), /cut short/);
  refused(zlib.gzipSync(raw("a", { content: Buffer.from("x") })), /end-of-archive/);
  refused(zlib.gzipSync(Buffer.concat([raw("a", { content: Buffer.from("x") }), Buffer.alloc(1024, 0), Buffer.from("trailing")])), /after the end/);
});

test("unpacking grows linearly with the file count (the clash check is not quadratic)", () => {
  // Measured against itself, not a clock, and far apart: 50x the files measured ~55x the time, and a quadratic
  // clash check would be ~2,500x, so 500x is the line. 10x (27-42x measured) let a quadratic check pass under
  // noise (Codex tried one: 42x). Both archives are built and unpacked once before any timing, the sizes are
  // timed in alternating pairs, and the median of the pairs' ratios leaves a burst of load out (Codex).
  const limits = { ...SNAPSHOT_LIMITS, maxFiles: 100_000 };
  const archiveOf = (n: number) =>
    packSnapshot(Array.from({ length: n }, (_, i) => ({ path: `d${i % 50}/f${i}.txt`, mode: 0o644, content: Buffer.from("x") })), limits).archive;
  const sizes = [2_000, 100_000] as const;
  const archives = sizes.map(archiveOf);
  const time = (k: 0 | 1) => {
    const t0 = performance.now();
    const out = unpackSnapshot(archives[k]!, limits);
    const ms = performance.now() - t0;
    assert.equal(out.entries.length, sizes[k]);
    return ms;
  };
  // The warm-up pair already says it when the unpack is far from linear: stop there, not after three more
  // (a synchronous test cannot be cut off by a timeout — Codex).
  const warm = time(1) / Math.max(time(0), 0.5);
  assert.ok(warm < 2_000, `100,000 files took ${warm.toFixed(1)}x 2,000 files on the first pass`);
  const ratios: number[] = [];
  for (let r = 0; r < 3; r++) {
    const [small, large] = r % 2 ? [time(0), time(1)] : ((l) => [time(0), l])(time(1));
    ratios.push(large / Math.max(small, 0.5));
  }
  ratios.sort((a, b) => a - b);
  const median = ratios[1]!;
  assert.ok(median < 500, `100,000 files took ${median.toFixed(1)}x 2,000 files (pairs: ${ratios.map((x) => x.toFixed(1)).join(", ")})`);
});

test("clashes are found whatever the case, and the writer refuses what the reader would (Codex)", () => {
  refused(archive(raw("A", { content: Buffer.from("1") }), raw("a/b", { content: Buffer.from("2") })), /inside a, which is a file/i);
  refused(archive(raw("a/b", { content: Buffer.from("1") }), raw("A", { content: Buffer.from("2") })), /a file where another entry makes it a folder/);
  refused(archive(raw("Dir/x", { content: Buffer.from("1") }), raw("dir/X", { content: Buffer.from("2") })), /twice/);
  assert.throws(() => packSnapshot([f("a", "1"), f("a/b", "2")]), /inside a, which is a file/);
  assert.throws(() => packSnapshot([f("A", "1"), f("a/b", "2")]), /which is a file|another entry/);
  assert.throws(() => packSnapshot([f("x.txt", "1"), f("X.txt", "2")]), /twice/);
});

test("folder entries count against the limit too: an archive of folders alone cannot fill memory (Codex)", () => {
  const dirs = Array.from({ length: 50 }, (_, i) => raw(`d${i}/`, { type: "5" }));
  refused(archive(...dirs), /more than 10 entries/, { ...SNAPSHOT_LIMITS, maxFiles: 10 });
  const ok = unpackSnapshot(archive(raw("a/", { type: "5" }), raw("a/b.txt", { content: Buffer.from("x") })));
  assert.deepEqual(ok.entries.map((e) => e.path), ["a/b.txt"], "a folder entry is allowed, and implied by its files");
});

// ------------------------------------------------- what `tar` itself writes (9 Dec 2026, a customer's report)

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** GNU tar calls its format `gnu`, bsdtar (macOS) `gnutar`. */
const gnuFormat = /GNU tar/.test(execFileSync("tar", ["--version"], { encoding: "utf8" })) ? "gnu" : "gnutar";
const longName = `${"f".repeat(120)}.txt`; // past ustar's 100-byte name: a GNU long name, or a pax path
const deep = `${"folder-with-a-long-name/".repeat(6)}deep.txt`; // past 100 bytes in all, short segments

/** A folder on disk, packed by the real `tar` with these arguments. */
function realTar(args: (dir: string) => string[], opts: { long?: boolean } = {}): Buffer {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-tar-"));
  try {
    const dir = path.join(root, "proj");
    fs.mkdirSync(path.join(dir, "src/sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
    fs.writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(dir, "src/sub/run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    fs.mkdirSync(path.join(dir, path.dirname(deep)), { recursive: true });
    fs.writeFileSync(path.join(dir, deep), "deep\n");
    if (opts.long) fs.writeFileSync(path.join(dir, longName), "long\n");
    const out = path.join(root, "x.tgz");
    // COPYFILE_DISABLE: macOS tar would add ._ files for extended attributes.
    execFileSync("tar", ["-czf", out, ...args(dir)], { env: { ...process.env, COPYFILE_DISABLE: "1" }, cwd: root });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const expected = (long: boolean) => ["README.md", deep, ...(long ? [longName] : []), "src/a.ts", "src/sub/run.sh"].sort();

for (const [label, format, long] of [
  ["tar's default format", null, true],
  ["the GNU format", gnuFormat, true],
  ["the pax format", "pax", true],
  ["the ustar format", "ustar", false],
] as const) {
  test(`${label}, made with tar -C dir -czf x.tgz . (a leading ./, and the ./ folder), unpacks`, () => {
    const buf = realTar((dir) => [...(format ? [`--format=${format}`] : []), "-C", dir, "."], { long });
    const out = unpackSnapshot(buf);
    assert.deepEqual(out.entries.map((e) => e.path).sort(), expected(long));
    assert.equal(out.entries.find((e) => e.path === "src/sub/run.sh")!.mode, 0o755);
    assert.equal(out.entries.find((e) => e.path === "README.md")!.content.toString(), "hello\n");
    assert.equal(out.entries.find((e) => e.path === deep)!.content.toString(), "deep\n");
    if (long) assert.equal(out.entries.find((e) => e.path === longName)!.content.toString(), "long\n");
    assert.equal(out.bytes, out.entries.reduce((n, e) => n + e.content.length, 0), "bytes counts the files, not the extended headers");
  });
  test(`${label}, made from the folder's parent (tar -czf x.tgz proj), unpacks under proj/`, () => {
    const buf = realTar((dir) => [...(format ? [`--format=${format}`] : []), "-C", path.dirname(dir), "proj"], { long });
    assert.deepEqual(unpackSnapshot(buf).entries.map((e) => e.path).sort(), expected(long).map((p) => `proj/${p}`).sort());
  });
}

test("a leading ./ is taken off once; ./ alone is the folder itself; .., empty and absolute stay refused", () => {
  const ok = unpackSnapshot(archive(raw("./", { type: "5" }), raw("./sub/", { type: "5" }), raw("./sub/a.txt", { content: Buffer.from("x") })));
  assert.deepEqual(ok.entries.map((e) => e.path), ["sub/a.txt"]);
  refused(archive(raw("././a.txt", { content: Buffer.from("x") })), /`\.`/);
  refused(archive(raw("./../up.txt", { content: Buffer.from("x") })), /`\.\.`/);
  refused(archive(raw("./a//b.txt", { content: Buffer.from("x") })), /empty/);
  refused(archive(raw("a/./b.txt", { content: Buffer.from("x") })), /`\.`/);
  refused(archive(raw("/./a.txt", { content: Buffer.from("x") })), /absolute/);
  refused(archive(raw(".", { content: Buffer.from("x") })), /`\.`/);
  refused(archive(raw("./", { content: Buffer.from("x") })), /empty path/);
  refused(archive(raw("./", { type: "5", size: 3, content: Buffer.from("xyz") })), /folder with a size/);
  refused(archive(raw("./.git/config", { content: Buffer.from("x") })), /`\.git`/);
  refused(archive(raw("./a.txt", { content: Buffer.from("1") }), raw("a.txt", { content: Buffer.from("2") })), /twice/);
});

test("GNU and pax headers: only path and size are used, and both go through every rule", () => {
  const gnu = "ustar  \u0000";
  // GNU's bytes 345–499 are times, never a name prefix.
  assert.deepEqual(unpackSnapshot(archive(raw("a.txt", { magic: gnu, prefix: "/abs", content: Buffer.from("x") }))).entries.map((e) => e.path), ["a.txt"]);
  // A long name names the next entry; so does a pax path; other pax keys are left alone.
  const long = `${"d".repeat(150)}/b.txt`;
  assert.deepEqual(unpackSnapshot(archive(raw("././@LongLink", { type: "L", magic: gnu, content: Buffer.from(`${long}\0`) }), raw(long.slice(0, 99), { magic: gnu, content: Buffer.from("x") }))).entries.map((e) => e.path), [long]);
  const viaPax = unpackSnapshot(archive(raw("PaxHeader/x", { type: "x", content: pax({ mtime: "1.5", "LIBARCHIVE.xattr.user.k": "dg==", path: long, uname: "me" }) }), raw("cut", { content: Buffer.from("x") })));
  assert.deepEqual(viaPax.entries.map((e) => e.path), [long]);
  // Only path is used: a size, a link target, a charset or a key no one listed is refused, not half-read.
  refused(archive(raw("x", { type: "x", content: pax({ size: String(11 * 1024 * 1024) }) }), raw("big", { size: 0 })), /"size", which this reader does not take/);
  refused(archive(raw("x", { type: "x", content: pax({ linkpath: "/etc/passwd" }) }), raw("c", { content: Buffer.from("x") })), /"linkpath"/);
  refused(archive(raw("x", { type: "x", content: pax({ hdrcharset: "BINARY" }) }), raw("c", { content: Buffer.from("x") })), /"hdrcharset"/);
  refused(archive(raw("x", { type: "x", content: pax({ "SCHILY.realsize": "4096" }) }), raw("sample", { size: 0 })), /sparse/);
  refused(archive(raw("x", { type: "x", content: Buffer.from("8 a\nb=c\n") }), raw("c", { content: Buffer.from("x") })), /does not parse/);
  // A name that is not UTF-8 is refused, never turned into another name.
  refused(archive(raw("x", { type: "x", content: Buffer.concat([Buffer.from("10 path="), Buffer.from([0xff]), Buffer.from("\n")]) }), raw("c", { content: Buffer.from("x") })), /not UTF-8/);
  refused(archive(raw("L", { type: "L", content: Buffer.from([0xfe, 0]) }), raw("c", { content: Buffer.from("x") })), /not UTF-8/);
  const latin1 = raw("cafX.txt", { content: Buffer.from("x") }); // a plain header's name, in Latin-1 (0xe9), not UTF-8
  latin1[3] = 0xe9;
  latin1.write((latin1.subarray(0, 512).reduce((n, b, i) => n + (i >= 148 && i < 156 ? 32 : b), 0)).toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  refused(archive(latin1), /not UTF-8/);
  // A long folder name of slashes is one pass, not one per slash (Codex).
  const slashes = `a${"/".repeat(60_000)}b/`;
  const t0 = performance.now();
  refused(archive(raw("x", { type: "x", content: pax({ path: slashes }) }), raw("d", { type: "5" })), /longer than 255/);
  assert.ok(performance.now() - t0 < 500, "refused at once");
  refused(archive(raw("L", { type: "L", content: Buffer.alloc(5000, 0x61) }), raw("c", { content: Buffer.from("x") })), /the most is 4096/);
  // Ambiguity is refused: two headers for one entry, a global path, two names that differ.
  refused(archive(raw("x", { type: "x", content: pax({ path: "a" }) }), raw("x", { type: "x", content: pax({ path: "b" }) }), raw("c", { content: Buffer.from("x") })), /two pax headers/);
  refused(archive(raw("L", { type: "L", content: Buffer.from("a\0") }), raw("L", { type: "L", content: Buffer.from("b\0") }), raw("c", { content: Buffer.from("x") })), /two GNU long names/);
  refused(archive(raw("x", { type: "x", content: pax({ path: "a.txt" }) }), raw("L", { type: "L", content: Buffer.from("b.txt\0") }), raw("c", { content: Buffer.from("x") })), /differently/);
  refused(archive(raw("g", { type: "g", content: pax({ comment: "3f7bedb" }) }), raw("c", { content: Buffer.from("x") })), /a global pax header — only plain files/);
  // A header with nothing after it, one that does not parse, a sparse key, one too big.
  refused(archive(raw("x", { type: "x", content: pax({ path: "a" }) })), /no entry after it/);
  refused(archive(raw("L", { type: "L", content: Buffer.from("a\0") })), /no entry after it/);
  refused(archive(raw("x", { type: "x", content: Buffer.from("99 path=a\n") }), raw("c", { content: Buffer.from("x") })), /does not parse/);
  refused(archive(raw("x", { type: "x", content: Buffer.from("garbage") }), raw("c", { content: Buffer.from("x") })), /does not parse/);
  refused(archive(raw("x", { type: "x", content: pax({ "GNU.sparse.major": "1" }) }), raw("c", { content: Buffer.from("x") })), /sparse/);
  refused(archive(raw("x", { type: "x", content: Buffer.alloc(65 * 1024, 0x61) }), raw("c", { content: Buffer.from("x") })), /the most is/);
  // A long name cannot dress up a link, an absolute path or a repository.
  refused(archive(raw("x", { type: "x", content: pax({ path: "fine.txt" }) }), raw("l", { type: "2" })), /fine\.txt: a symbolic link/);
  refused(archive(raw("L", { type: "L", content: Buffer.from("/etc/passwd\0") }), raw("c", { content: Buffer.from("x") })), /absolute/);
  refused(archive(raw("x", { type: "x", content: pax({ path: ".git/hooks/pre-commit" }) }), raw("c", { content: Buffer.from("x") })), /`\.git`/);
  refused(archive(raw("K", { type: "K", content: Buffer.from("target\0") }), raw("l", { type: "2" })), /GNU long link/);
  // What follows an extended header is read from the right place: a pax path, 513 bytes, then the next file.
  const after = unpackSnapshot(archive(raw("x", { type: "x", content: pax({ path: "one.bin", mtime: "1" }) }), raw("cut", { content: Buffer.alloc(513, 0x41) }), raw("two.txt", { content: Buffer.from("2") })));
  assert.deepEqual(after.entries.map((e) => [e.path, e.content.length]), [["one.bin", 513], ["two.txt", 1]]);
  // Codex, round 2: the header's own name is not read when a long name stands for it (cut inside a character);
  // a leading U+FEFF is part of a name; a pax path is its whole value, a NUL in it included.
  const cut = `${"a".repeat(99)}é.txt`;
  const cutHeader = raw("x", { magic: gnu, content: Buffer.from("x") });
  Buffer.from(cut).copy(cutHeader, 0, 0, 100);
  cutHeader.write("        ", 148, 8, "ascii");
  cutHeader.write(cutHeader.subarray(0, 512).reduce((n, b) => n + b, 0).toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  assert.deepEqual(unpackSnapshot(archive(raw("././@LongLink", { type: "L", magic: gnu, content: Buffer.from(`${cut}\0`) }), cutHeader)).entries.map((e) => e.path), [cut]);
  assert.deepEqual(unpackSnapshot(packSnapshot([f("\uFEFFreport.txt", "1"), f("report.txt", "2")]).archive).entries.map((e) => e.path).sort(), ["report.txt", "\uFEFFreport.txt"].sort());
  refused(archive(raw("x", { type: "x", content: Buffer.from("13 path=a\0bc\n") }), raw("c", { content: Buffer.from("x") })), /control character/);
  // An extended attribute's name may be any UTF-8 (Codex, round 3); a key with a space or bytes that are not UTF-8 may not.
  assert.equal(unpackSnapshot(archive(raw("x", { type: "x", content: pax({ "SCHILY.xattr.user.café": "v" }) }), raw("notes.txt", { content: Buffer.from("") }))).entries.length, 1);
  refused(archive(raw("x", { type: "x", content: Buffer.from("11 a b=c d\n") }), raw("c", { content: Buffer.from("x") })), /does not parse/);
  refused(archive(raw("x", { type: "x", content: Buffer.concat([Buffer.from("7 "), Buffer.from([0xff]), Buffer.from("x=1\n")]) }), raw("c", { content: Buffer.from("x") })), /does not parse/);
  // Extended headers count against the whole: they cannot be a way around maxTotalBytes.
  refused(archive(raw("x", { type: "x", content: pax({ comment: "c".repeat(300) }) }), raw("c", { content: Buffer.from("x") })), /in all/, { maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 200, maxCompressedBytes: 100_000 });
});

test("a Git archive can identify its commit with a leading pax comment", () => {
  const commit = "a".repeat(40);
  const header = (fields: Record<string, string>) => raw("pax_global_header", { type: "g", content: pax(fields) });
  const file = raw("project/AGENTS.md", { content: Buffer.from("# Project") });
  const data = archive(header({ comment: commit }), file);
  assert.deepEqual(unpackSnapshot(data, SNAPSHOT_LIMITS, commit).entries.map(e => e.path), ["project/AGENTS.md"]);
  assert.throws(() => unpackSnapshot(data), SnapshotRefused);
  assert.throws(() => unpackSnapshot(data, SNAPSHOT_LIMITS, "b".repeat(40)), SnapshotRefused);
  assert.throws(() => unpackSnapshot(archive(header({ comment: commit, path: "other" }), file), SNAPSHOT_LIMITS, commit), SnapshotRefused);
});
