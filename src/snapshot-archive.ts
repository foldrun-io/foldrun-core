// Snapshot archives (Part B3, 10 Nov 2026): a folder from the user's machine,
// as one gzipped tar, for an agent on foldrun to work on.
//
// One writer and one strict reader, here, so the CLI (which packs) and the
// platform (which unpacks what a stranger sent) hold the same rules:
//
//   - only regular files and directories — no links, devices, FIFOs or
//     sparse files;
//   - the formats `tar` writes are read (9 Dec 2026, a customer's plain
//     `tar czf` was refused): ustar, GNU (its magic, and its long names,
//     `././@LongLink` type L) and pax (type x for the next entry, g for all).
//     Of an extended header only `path` is used — the long name goes through
//     every path rule below, as any name does. Times, owners and extended
//     attributes are passed over (PAX_IGNORED); every other key (`size`,
//     `linkpath`, sparse maps) is refused, and so are global headers (g:
//     one header meaning something for every entry), two headers for one entry, a header with no entry after
//     it, a record that does not parse and a name that is not UTF-8;
//   - every path relative, `/`-separated, no `.`/`..`/empty segment, no
//     backslash, NUL or control character, ≤ 255 bytes and ≤ 32 levels. One
//     leading `./` is taken off, and the `./` folder entry skipped: that is
//     what `tar -C dir -czf x.tgz .` writes (9 Dec 2026);
//   - no path twice, also when only its case differs, and no file where a
//     directory is (`a` and `a/b`);
//   - limits on file count, one file's size and the whole, enforced while
//     reading — before a byte past them is held;
//   - header checksums verified; nothing after the end-of-archive blocks;
//   - modes are 0644 or 0755 (the owner's exec bit), nothing else kept.
//
// The writer is deterministic: entries sorted, mtime 0, uid/gid 0, no names
// — the same folder is the same bytes, so a snapshot is known by its hash.

import crypto from "node:crypto";
import zlib from "node:zlib";

export interface SnapshotEntry {
  /** Relative, `/`-separated. */
  path: string;
  /** 0o644 or 0o755. */
  mode: number;
  content: Buffer;
}

export interface SnapshotLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxCompressedBytes: number;
}

export const SNAPSHOT_LIMITS: SnapshotLimits = {
  maxFiles: 20_000,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
  maxCompressedBytes: 50 * 1024 * 1024,
};

const MAX_PATH = 255;
const MAX_DEPTH = 32;

/** Why an archive was refused, in words a person can act on. */
export class SnapshotRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotRefused";
  }
}

export class SnapshotLimitRefused extends SnapshotRefused {}

/** The path rules, for the packer to check before it packs, and the reader after. */
export function snapshotPathProblem(p: string): string | null {
  if (!p) return "an empty path";
  if (Buffer.byteLength(p) > MAX_PATH) return `a path longer than ${MAX_PATH} bytes`;
  if (p.startsWith("/")) return "an absolute path";
  if (/[\u0000-\u001f\u007f\\]/.test(p)) return "a backslash or control character in a path";
  const parts = p.split("/");
  if (parts.length > MAX_DEPTH) return `a path deeper than ${MAX_DEPTH} folders`;
  if (parts.some((s) => s === "" || s === "." || s === "..")) return "an empty, `.` or `..` segment";
  // The files, never a repository: a `.git` sent in could become git's own
  // configuration (hooks, fsmonitor) wherever git later reads the folder.
  if (parts.some((s) => s.toLowerCase() === ".git")) return "a `.git` folder or file — send the files, not the repository";
  return null;
}

/**
 * The set of paths in one archive, with every clash rule in one place for the
 * writer and the reader alike (Codex: the writer packed what the reader then
 * refused). Case-insensitive throughout: `A` and `a/b` cannot both exist on
 * a case-insensitive filesystem, so neither may be here.
 */
class PathSet {
  private kinds = new Map<string, "file" | "dir">();
  private parents = new Set<string>();
  add(p: string, isDir: boolean): void {
    const key = p.toLowerCase();
    if (this.kinds.has(key)) throw new SnapshotRefused(`${p}: there twice (paths may not differ only by case)`);
    const segs = key.split("/");
    for (let i = 1; i < segs.length; i++) {
      const parent = segs.slice(0, i).join("/");
      if (this.kinds.get(parent) === "file") throw new SnapshotRefused(`${p}: inside ${p.split("/").slice(0, i).join("/")}, which is a file`);
    }
    if (!isDir && this.parents.has(key)) throw new SnapshotRefused(`${p}: a file where another entry makes it a folder`);
    this.kinds.set(key, isDir ? "dir" : "file");
    for (let i = 1; i < segs.length; i++) this.parents.add(segs.slice(0, i).join("/"));
  }
}

// ------------------------------------------------------------------ writer

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(path: string, size: number, mode: number, type: "0" | "5"): Buffer {
  const h = Buffer.alloc(512, 0);
  // ustar: name (100) and prefix (155); split at a "/" when it is long.
  let name = path;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const cut = path.lastIndexOf("/", path.length - 1);
    let at = -1;
    for (let i = cut; i > 0; i = path.lastIndexOf("/", i - 1)) {
      if (Buffer.byteLength(path.slice(i + 1)) <= 100 && Buffer.byteLength(path.slice(0, i)) <= 155) {
        at = i;
        break;
      }
    }
    if (at < 0) throw new SnapshotRefused(`${path}: too long to store`);
    prefix = path.slice(0, at);
    name = path.slice(at + 1);
  }
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii"); // uid
  h.write(octal(0, 8), 116, 8, "ascii"); // gid
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(0, 12), 136, 12, "ascii"); // mtime
  h.write("        ", 148, 8, "ascii"); // checksum placeholder
  h.write(type, 156, 1, "ascii");
  h.write("ustar\u000000", 257, 8, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

/** A deterministic gzipped tar of these files (directories are implied). */
export function packSnapshot(entries: SnapshotEntry[], limits: SnapshotLimits = SNAPSHOT_LIMITS): { archive: Buffer; sha256: string; files: number; bytes: number } {
  if (entries.length > limits.maxFiles) throw new SnapshotLimitRefused(`${entries.length} files — the most is ${limits.maxFiles}`);
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parts: Buffer[] = [];
  let total = 0;
  const paths = new PathSet();
  for (const e of sorted) {
    const problem = snapshotPathProblem(e.path);
    if (problem) throw new SnapshotRefused(`${e.path}: ${problem}`);
    paths.add(e.path, false);
    if (e.content.length > limits.maxFileBytes) throw new SnapshotLimitRefused(`${e.path}: ${e.content.length} bytes — the most for one file is ${limits.maxFileBytes}`);
    total += e.content.length;
    if (total > limits.maxTotalBytes) throw new SnapshotLimitRefused(`more than ${limits.maxTotalBytes} bytes in all`);
    parts.push(header(e.path, e.content.length, e.mode === 0o755 ? 0o755 : 0o644, "0"));
    parts.push(e.content);
    const pad = (512 - (e.content.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  const archive = zlib.gzipSync(Buffer.concat(parts), { level: 9, mtime: 0 } as zlib.ZlibOptions);
  // gzip's header carries an mtime and an OS byte; both fixed, so the bytes are the folder's alone.
  archive.writeUInt32LE(0, 4);
  archive[9] = 255;
  if (archive.length > limits.maxCompressedBytes) throw new SnapshotLimitRefused(`${archive.length} bytes compressed — the most is ${limits.maxCompressedBytes}`);
  return { archive, sha256: crypto.createHash("sha256").update(archive).digest("hex"), files: sorted.length, bytes: total };
}

// ------------------------------------------------------------------ reader

// ignoreBOM: a leading U+FEFF is part of the name, not taken off (Codex).
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A name field as UTF-8: bytes that are not UTF-8 are refused, never turned
 *  into U+FFFD (two names would become one). A header field ends at its
 *  first NUL; a pax value is its whole length (`whole`), so a NUL in it
 *  reaches the path rules instead of cutting the name short (Codex). */
function readName(b: Buffer, start: number, len: number, whole = false): string {
  const s = b.subarray(start, start + len);
  const nul = whole ? -1 : s.indexOf(0);
  try {
    return utf8.decode(s.subarray(0, nul < 0 ? len : nul));
  } catch {
    throw new SnapshotRefused("a name that is not UTF-8");
  }
}

/** A path without the slashes that end it, in one pass (a regex retries
 *  from every slash of a long name: Codex). */
function withoutTrailingSlashes(p: string): string {
  let end = p.length;
  while (end > 0 && p.charCodeAt(end - 1) === 0x2f) end--;
  return p.slice(0, end);
}

function readString(b: Buffer, start: number, len: number): string {
  const s = b.subarray(start, start + len);
  const nul = s.indexOf(0);
  return s.subarray(0, nul < 0 ? len : nul).toString("utf8");
}

function readOctal(b: Buffer, start: number, len: number, what: string): number {
  const raw = readString(b, start, len).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) throw new SnapshotRefused(`a header's ${what} is not a number`);
  const n = parseInt(raw, 8);
  if (!Number.isSafeInteger(n)) throw new SnapshotRefused(`a header's ${what} is out of range`);
  return n;
}

/** The most one extended header may hold: a pax header (extended attributes
 *  make it long), and a GNU long name. */
const MAX_EXTENDED = 64 * 1024;
const MAX_LONG_NAME = 4096;

/** pax keys that change nothing here, and so are passed over: times, owners,
 *  a comment, and the extended attributes, ACLs and flags tar records. Any
 *  other key is refused — `size`, `linkpath`, `charset`, sparse maps
 *  (`GNU.sparse.*`, `SCHILY.realsize`), and whatever a reader somewhere may
 *  give a meaning this one does not (Codex). */
const PAX_IGNORED = new Set(["atime", "mtime", "ctime", "uid", "gid", "uname", "gname", "comment", "SCHILY.dev", "SCHILY.ino", "SCHILY.nlink", "SCHILY.fflags", "LIBARCHIVE.creationtime"]);
const PAX_IGNORED_PREFIX = ["SCHILY.xattr.", "LIBARCHIVE.xattr.", "SCHILY.acl."];

/**
 * A pax header's records (POSIX pax, "<length> <key>=<value>\n" each, the
 * length counting the whole record), as far as this reader uses them: `path`.
 * The keys in PAX_IGNORED are passed over; any other is refused, and so is a
 * record that does not parse: a header half-read could mean something else
 * to another reader.
 */
function paxRecords(data: Buffer): { path?: string } {
  const out: { path?: string } = {};
  let at = 0;
  // A header may be padded with NULs after its last record.
  while (at < data.length && data[at] !== 0) {
    const space = data.indexOf(0x20, at);
    const lenText = space < 0 ? "" : data.subarray(at, space).toString("latin1");
    if (!/^[1-9][0-9]{0,6}$/.test(lenText)) throw new SnapshotRefused("a pax header that does not parse");
    const len = Number(lenText);
    const end = at + len;
    if (end > data.length || data[end - 1] !== 0x0a) throw new SnapshotRefused("a pax header that does not parse");
    const record = data.subarray(space + 1, end - 1);
    const eq = record.indexOf(0x3d);
    // A key is UTF-8 (an extended attribute's name may be any: Codex), with
    // no space, control character or `=` in it.
    let key = "";
    try {
      key = eq > 0 ? utf8.decode(record.subarray(0, eq)) : "";
    } catch {
      throw new SnapshotRefused("a pax header that does not parse");
    }
    if (!/^[^\u0000-\u0020\u007f-\u009f=]+$/u.test(key)) throw new SnapshotRefused("a pax header that does not parse");
    if (key === "path") out.path = readName(record, eq + 1, record.length - eq - 1, true);
    else if (key.startsWith("GNU.sparse.") || key.startsWith("SCHILY.sparse") || key === "SCHILY.realsize") throw new SnapshotRefused("a sparse file — only plain files and folders");
    else if (!PAX_IGNORED.has(key) && !PAX_IGNORED_PREFIX.some((p) => key.startsWith(p))) throw new SnapshotRefused(`a pax header with ${JSON.stringify(key)}, which this reader does not take`);
    at = end;
  }
  if (data.subarray(at).some((x) => x !== 0)) throw new SnapshotRefused("a pax header that does not parse");
  return out;
}

/**
 * Unpack an archive a stranger sent, under every rule above. Throws
 * SnapshotRefused naming the first thing wrong; nothing is written anywhere —
 * the caller gets the entries to store.
 */
export function unpackSnapshot(archive: Buffer, limits: SnapshotLimits = SNAPSHOT_LIMITS, gitCommit?: string): { entries: SnapshotEntry[]; sha256: string; bytes: number } {
  if (archive.length > limits.maxCompressedBytes) throw new SnapshotLimitRefused(`${archive.length} bytes compressed — the most is ${limits.maxCompressedBytes}`);
  let tar: Buffer;
  try {
    // The tar is at most the files, their headers and padding: past that, a
    // bomb. Up to three headers an entry (a pax header, a GNU long name, its
    // own), each with its padding; what extended headers hold counts against
    // maxTotalBytes below, with the files.
    const ceiling = limits.maxTotalBytes + (limits.maxFiles + 2) * 3072 + 1024;
    tar = zlib.gunzipSync(archive, { maxOutputLength: ceiling });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ERR_BUFFER_TOO_LARGE" || /larger than/i.test(String((err as Error).message))) throw new SnapshotLimitRefused(`it unpacks past ${limits.maxTotalBytes} bytes`);
    throw new SnapshotRefused("it is not a gzip archive");
  }
  const entries: SnapshotEntry[] = [];
  const paths = new PathSet();
  // Every entry counts against maxFiles, folders too, before its path is
  // recorded: an archive of folders alone would otherwise pass every limit
  // and fill memory with paths (Codex). Our writer emits no folder entries.
  // An extended header belongs to the one entry after it, at most one of
  // each kind (x, L), so there are at most two for each entry counted.
  let count = 0;
  let total = 0;
  /** What the extended headers held, held to maxTotalBytes with the files. */
  let extended = 0;
  let off = 0;
  let ended = false;
  /** What the extended headers before this entry said of it. */
  let pending: { pax?: { path?: string }; longName?: string } = {};
  const takeData = (size: number, what: string): Buffer => {
    if (size > MAX_EXTENDED) throw new SnapshotRefused(`${what} of ${size} bytes — the most is ${MAX_EXTENDED}`);
    if (off + size > tar.length) throw new SnapshotRefused(`${what}: cut short`);
    extended += size;
    if (total + extended > limits.maxTotalBytes) throw new SnapshotLimitRefused(`more than ${limits.maxTotalBytes} bytes in all`);
    const data = tar.subarray(off, off + size);
    off += size + ((512 - (size % 512)) % 512);
    return data;
  };
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) {
      const next = tar.subarray(off + 512, off + 1024);
      if (next.length === 512 && next.every((x) => x === 0)) {
        ended = true;
        off += 1024;
        break;
      }
      throw new SnapshotRefused("a lone empty block before the end");
    }
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (readOctal(h, 148, 8, "checksum") !== sum) throw new SnapshotRefused("a header's checksum is wrong");
    // POSIX ustar and pax: "ustar\0" and version "00"; GNU: "ustar  \0", whose
    // bytes 345–499 are times and offsets, not a name prefix.
    const magic = h.subarray(257, 265).toString("latin1");
    const gnu = magic === "ustar  \0";
    if (!gnu && magic !== "ustar\x0000") throw new SnapshotRefused("not a tar archive in the ustar, pax or GNU format");
    const type = String.fromCharCode(h[156]!);
    const size0 = readOctal(h, 124, 12, "size");
    off += 512;
    // git archive writes one global comment before the tree. Accept only that
    // exact record for the requested commit, never global path or size rules.
    if (type === "g" && off === 512 && gitCommit && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(gitCommit)) {
      const record = Buffer.from(`${gitCommit.length + 12} comment=${gitCommit}\n`);
      if (!takeData(size0, "the Git commit header").equals(record)) throw new SnapshotRefused("unexpected Git archive header");
      continue;
    }
    if (type === "x" || type === "L") {
      if (type === "x") {
        if (pending.pax) throw new SnapshotRefused("two pax headers for one entry");
        pending.pax = paxRecords(takeData(size0, "a pax header"));
      } else {
        if (pending.longName !== undefined) throw new SnapshotRefused("two GNU long names for one entry");
        if (size0 > MAX_LONG_NAME) throw new SnapshotRefused(`a GNU long name of ${size0} bytes — the most is ${MAX_LONG_NAME}`);
        pending.longName = readName(takeData(size0, "a GNU long name"), 0, size0);
      }
      if (pending.pax?.path !== undefined && pending.longName !== undefined && pending.pax.path !== pending.longName) {
        throw new SnapshotRefused(`${pending.pax.path}: a pax header and a GNU long name that name one entry differently`);
      }
      continue;
    }
    const said = pending;
    pending = {};
    // The header's own name only when no long name stands for it: that one
    // may be cut inside a character (Codex).
    const ownName = () => {
      const name = readName(h, 0, 100);
      const prefix = gnu ? "" : readName(h, 345, 155);
      return prefix ? `${prefix}/${name}` : name;
    };
    const p0 = said.pax?.path ?? said.longName ?? ownName();
    const isDir = type === "5";
    const p1 = isDir ? withoutTrailingSlashes(p0) : p0;
    if (type !== "0" && type !== "\0" && !isDir) {
      const what = { "1": "a hard link", "2": "a symbolic link", "3": "a character device", "4": "a block device", "6": "a FIFO", g: "a global pax header", K: "a GNU long link", S: "a sparse file" }[type] ?? `an entry of type ${JSON.stringify(type)}`;
      throw new SnapshotRefused(`${p1 || "(unnamed)"}: ${what} — only plain files and folders`);
    }
    // `tar -C dir -czf x.tgz .` names the folder itself `./` and every entry
    // `./…`: that one leading `./` is no part of the path.
    const size = size0;
    if (isDir && p1 === ".") {
      if (size !== 0) throw new SnapshotRefused("./: a folder with a size");
      if (++count > limits.maxFiles) throw new SnapshotLimitRefused(`more than ${limits.maxFiles} entries`);
      continue;
    }
    const p = p1.startsWith("./") ? p1.slice(2) : p1;
    const problem = snapshotPathProblem(p);
    if (problem) throw new SnapshotRefused(`${p}: ${problem}`);
    if (isDir && size !== 0) throw new SnapshotRefused(`${p}: a folder with a size`);
    if (size > limits.maxFileBytes) throw new SnapshotLimitRefused(`${p}: ${size} bytes — the most for one file is ${limits.maxFileBytes}`);
    if (++count > limits.maxFiles) throw new SnapshotLimitRefused(`more than ${limits.maxFiles} entries`);
    paths.add(p, isDir);
    if (!isDir) {
      if (off + size > tar.length) throw new SnapshotRefused(`${p}: cut short`);
      total += size;
      if (total + extended > limits.maxTotalBytes) throw new SnapshotLimitRefused(`more than ${limits.maxTotalBytes} bytes in all`);
      if (entries.length + 1 > limits.maxFiles) throw new SnapshotLimitRefused(`more than ${limits.maxFiles} files`);
      const mode = readOctal(h, 100, 8, "mode");
      entries.push({ path: p, mode: mode & 0o100 ? 0o755 : 0o644, content: Buffer.from(tar.subarray(off, off + size)) });
      off += size + ((512 - (size % 512)) % 512);
    }
  }
  if (pending.pax || pending.longName !== undefined) throw new SnapshotRefused("an extended header with no entry after it");
  if (!ended) throw new SnapshotRefused("no end-of-archive marker");
  if (tar.subarray(off).some((x) => x !== 0)) throw new SnapshotRefused("data after the end of the archive");
  return { entries, sha256: crypto.createHash("sha256").update(archive).digest("hex"), bytes: total };
}
