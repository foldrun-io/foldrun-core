// Hostile archives, one case each (FOL-761 review, C 9 Dec 2026): what an
// upload or an import may NOT do, asserted per case beside the broader suites
// (snapshot-archive.test.ts, package.test.ts, path-safety-store.test.ts).
//
//   node --test tests/archive-hostile.test.ts
//
// Every archive is built here at run time; nothing hostile is committed.

import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";

const { unpackSnapshot, SnapshotRefused, SNAPSHOT_LIMITS } = await import("../src/snapshot-archive.ts");
const { zip, unzip, crc32, ZipError } = await import("../src/zip.ts");

// ------------------------------------------------------------------ tar

/** A tar entry built with no checks at all; `link` is the link target field. */
function entry(name: string, o: { type?: string; content?: Buffer; link?: string; prefix?: string; sizeField?: Buffer } = {}): Buffer {
  const content = o.content ?? Buffer.alloc(0);
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  if (o.sizeField) o.sizeField.copy(h, 124);
  else h.write(content.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write(o.type ?? "0", 156, 1, "ascii");
  if (o.link) h.write(o.link, 157, 100, "utf8");
  h.write("ustar\u000000", 257, 8, "ascii");
  if (o.prefix) h.write(o.prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return Buffer.concat([h, content, Buffer.alloc((512 - (content.length % 512)) % 512, 0)]);
}
const pax = (path: string): Buffer => {
  const body = ` path=${path}\n`;
  let n = Buffer.byteLength(body) + 1;
  while (String(n).length + Buffer.byteLength(body) !== n) n = String(n).length + Buffer.byteLength(body);
  return Buffer.from(`${n}${body}`);
};
const archive = (...parts: Buffer[]) => zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024, 0)]));
const refused = (buf: Buffer, re: RegExp, limits = SNAPSHOT_LIMITS) =>
  assert.throws(() => unpackSnapshot(buf, limits), (e: unknown) => e instanceof SnapshotRefused && re.test((e as Error).message), String(re));
const x = Buffer.from("x");

test("tar: a symlink and then a file written through it is refused at the link, nothing is returned", () => {
  // The two-entry attack: `a -> /etc`, then `a/passwd`. The reader refuses the first entry, so the second is never read.
  refused(archive(entry("a", { type: "2", link: "/etc" }), entry("a/passwd", { content: x })), /a: a symbolic link/);
  refused(archive(entry("a", { type: "2", link: "../../outside" }), entry("a/f", { content: x })), /a symbolic link/);
  // The same with the file first: the link is still refused, the archive gives nothing back.
  refused(archive(entry("a/f", { content: x }), entry("a", { type: "2", link: "a/f" })), /a symbolic link/);
});

test("tar: a hard link — to an absolute path, to ../, to an entry just written — is refused, and so is a file written over it", () => {
  refused(archive(entry("h", { type: "1", link: "/etc/passwd" }), entry("h", { content: x })), /h: a hard link/);
  refused(archive(entry("h", { type: "1", link: "../../secret" })), /a hard link/);
  refused(archive(entry("real.txt", { content: x }), entry("h", { type: "1", link: "real.txt" })), /h: a hard link/);
  // A hard link under a long name is still named, and still refused.
  refused(archive(entry("x", { type: "x", content: pax("fine.txt") }), entry("h", { type: "1", link: "/etc/passwd" })), /fine\.txt: a hard link/);
});

test("tar: the ustar prefix field and a pax path are held to the path rules (../, absolute, a backslash)", () => {
  refused(archive(entry("f.txt", { prefix: "../..", content: x })), /`\.\.`/);
  refused(archive(entry("f.txt", { prefix: "ok/../../up", content: x })), /`\.\.`/);
  refused(archive(entry("x", { type: "x", content: pax("/etc/cron.d/job") }), entry("c", { content: x })), /absolute/);
  refused(archive(entry("x", { type: "x", content: pax("a/../../up.txt") }), entry("c", { content: x })), /`\.\.`/);
  refused(archive(entry("x", { type: "x", content: pax("..\\up.txt") }), entry("c", { content: x })), /backslash/);
  // `./../x`: the one leading `./` comes off, what is left still climbs.
  refused(archive(entry("./../x.txt", { content: x })), /`\.\.`/);
  refused(archive(entry("..", { type: "5" })), /`\.\.`/);
});

test("tar: a size field that is not a plain octal number (GNU base-256, a minus sign, a letter) is refused, not read as a number", () => {
  const base256 = Buffer.alloc(12, 0);
  base256[0] = 0x80;
  base256[11] = 0x10;
  refused(archive(entry("big", { sizeField: base256 })), /size is not a number/);
  refused(archive(entry("neg", { sizeField: Buffer.from("-0000000001\0") })), /size is not a number/);
  refused(archive(entry("abc", { sizeField: Buffer.from("0000000abc\0\0") })), /size is not a number/);
  // 8^11 - 1 bytes claimed with no data behind it: cut short, not allocated.
  refused(archive(entry("huge", { sizeField: Buffer.from("77777777777\0") })), /(the most for one file|cut short)/);
});

test("tar: an entry count past the limit is refused whatever the entries are (files, folders, long-name headers)", () => {
  const limits = { ...SNAPSHOT_LIMITS, maxFiles: 5 };
  const files = Array.from({ length: 6 }, (_, i) => entry(`f${i}`, { content: x }));
  refused(archive(...files), /more than 5/, limits);
  const dirs = Array.from({ length: 6 }, (_, i) => entry(`d${i}`, { type: "5" }));
  refused(archive(...dirs), /more than 5/, limits);
  const named = Array.from({ length: 6 }, (_, i) => [entry("x", { type: "x", content: pax(`n${i}`) }), entry("c", { content: x })]).flat();
  refused(archive(...named), /more than 5/, limits);
});

// ------------------------------------------------------------------ zip

/** A one-file zip whose central-directory fields are rewritten by `edit`. */
function zipWith(edit: (central: Buffer, local: Buffer) => void, data = Buffer.from("hello hello hello hello")): Buffer {
  const z = Buffer.from(zip([{ path: "agents/a/agent.md", data }]));
  const cd = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  edit(z.subarray(cd, cd + 46), z.subarray(0, 30));
  return z;
}

test("zip: a symlink entry (unix mode in the attributes) is read as a plain file holding the link text, never as a link", () => {
  const z = zipWith((c) => c.writeUInt32LE((0o120777 << 16) >>> 0, 38));
  const out = unzip(z);
  assert.equal(out.length, 1);
  assert.deepEqual(Object.keys(out[0]!).sort(), ["data", "path"], "an entry is a path and bytes — no mode, no link target");
  assert.equal(out[0]!.data.toString(), "hello hello hello hello");
});

test("zip: names that climb, are absolute, name a drive or a share, or hold a NUL are refused; a ../ folder entry is not content", () => {
  const named = (name: string): Buffer => {
    const slot = "q".repeat(Buffer.byteLength(name));
    const z = Buffer.from(zip([{ path: slot, data: Buffer.from("payload") }]));
    for (let i = z.indexOf(slot); i !== -1; i = z.indexOf(slot, i + 1)) Buffer.from(name).copy(z, i);
    return z;
  };
  for (const bad of ["../up.md", "a/../../up.md", "/etc/passwd", "..\\up.md", "C:\\win\\x.md", "c:/x.md", "\\\\server\\share\\x.md", "a\0/../x.md", "./../x.md", ".."]) {
    assert.throws(() => unzip(named(bad)), ZipError, JSON.stringify(bad));
  }
  assert.deepEqual(unzip(named("../../dir/")), [], "a folder entry carries nothing");
  assert.deepEqual(unzip(named("a/./b.md")).map((e) => e.path), ["a/b.md"], "a . segment is dropped, not kept");
  assert.throws(() => unzip(zip([{ path: "a/b.md", data: x }, { path: "a/b.md", data: x }])), ZipError);
});

test("zip: the entry count, one file, and all files together are capped, and the cap holds when entries share one body", () => {
  const many = zip(Array.from({ length: 6 }, (_, i) => ({ path: `f${i}.md`, data: x })));
  assert.throws(() => unzip(many, { maxEntries: 5 }), /too many files/);
  assert.throws(() => unzip(zip([{ path: "a.md", data: Buffer.alloc(101, 65) }]), { maxFileBytes: 100 }), /too large/);
  assert.throws(() => unzip(zip([{ path: "a.md", data: Buffer.alloc(60, 65) }, { path: "b.md", data: Buffer.alloc(60, 66) }]), { maxFileBytes: 100, maxTotalBytes: 100 }), /together/);
  // The overlap trick: three central entries that all point at one big body. Each is counted at its own size.
  const one = Buffer.alloc(80, 65);
  const z = Buffer.from(zip([{ path: "a.md", data: one }]));
  const cd = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const eocd = z.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const cdBytes = z.subarray(cd, eocd);
  const names = ["b.md", "c.md", "d.md"];
  const copies = names.map((n) => {
    const c = Buffer.from(cdBytes);
    c.write(n, 46, "utf8");
    return c;
  });
  const end = Buffer.from(z.subarray(eocd));
  const all = Buffer.concat([z.subarray(0, cd), cdBytes, ...copies, end]);
  const eo = all.length - 22;
  all.writeUInt16LE(4, eo + 8);
  all.writeUInt16LE(4, eo + 10);
  all.writeUInt32LE(cdBytes.length * 4, eo + 12);
  assert.equal(unzip(all, { maxTotalBytes: 400 }).length, 4, "four entries, 320 bytes: inside the cap");
  assert.throws(() => unzip(all, { maxTotalBytes: 200 }), /together/);
});

test("zip: encrypted, an unknown method, zip64, a lying size, bad offsets and a wrong checksum are refused", () => {
  assert.throws(() => unzip(zipWith((c) => c.writeUInt16LE(0x1, 8))), /encrypted/);
  assert.throws(() => unzip(zipWith((c) => c.writeUInt16LE(14, 10))), /compression method 14/);
  assert.throws(() => unzip(zipWith((c) => c.writeUInt32LE(0xffffffff, 42))), /corrupt local header|out of range/);
  assert.throws(() => unzip(zipWith((c) => c.writeUInt32LE(9999, 20))), ZipError, "a compressed size past the file");
  assert.throws(() => unzip(zipWith((c) => c.writeUInt32LE(5, 24))), /size does not match|could not be decompressed/);
  assert.throws(() => unzip(zipWith((c) => c.writeUInt32LE((crc32(Buffer.from("other")) + 1) >>> 0, 16))), /checksum/);
  const z64 = Buffer.from(zip([{ path: "a.md", data: x }]));
  z64.writeUInt16LE(0xffff, z64.length - 22 + 10);
  assert.throws(() => unzip(z64), /zip64/);
  const outOfRange = Buffer.from(zip([{ path: "a.md", data: x }]));
  outOfRange.writeUInt32LE(outOfRange.length, outOfRange.length - 22 + 16);
  assert.throws(() => unzip(outOfRange), /central directory out of range/);
});
