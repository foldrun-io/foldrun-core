// The sha256 of a large file, without keeping the process from its other work
// (24 Dec 2026).
//
// A worker compares a project's stored files with their copies several times a
// run, and it read and hashed each one whole in one go. A project holding
// 1.4 GB of video kept the worker from doing anything else for seconds at a
// time, every five minutes: other runs' database calls passed their three
// seconds meanwhile, and one customer's files failed another's run.
//
// So a large file is hashed ahead of the comparison, a piece at a time
// (warmFileShas), and the comparison itself, which must not wait halfway, asks
// here (knownFileSha). A hash is given back only while the file is the very one
// hashed: same inode, size, mtime and ctime. The ctime cannot be set by a
// program, so new bytes under an old date are not mistaken for the old ones.
// Anything not known is read by the caller, as before.
//
// One write it cannot see: a program storing through mmap to a page already
// dirty does not move the ctime. Only a process writing straight into a
// project's storage/ on a laptop could do that, while it is being hashed; a
// sandbox in the cloud writes to a disk of its own.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { openPlain, type PlainOpts } from "./safe-open.ts";

/** Smaller files are read whole by the comparison: too short a read to matter. */
export const LARGE_FILE_BYTES = 1024 * 1024;
const CHUNK = 1024 * 1024;
/** A file system stamps times by its own coarse tick: a second write in the
 *  tick of the first leaves the same ctime. No hash is started on a file this
 *  fresh. */
const SETTLE_MS = 100;
/** A timer may fire a little early. */
const TIMER_SLACK_MS = 10;
const MAX_KNOWN = 20_000;

const known = new Map<string, { stamp: string; sha: string }>();

const idOf = (st: fs.BigIntStats) => `${st.dev}:${st.ino}`;
const stampOf = (st: fs.BigIntStats) => `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

function shaFor(st: fs.BigIntStats): string | null {
  if (!st.isFile()) return null;
  const hit = known.get(idOf(st));
  return hit && hit.stamp === stampOf(st) ? hit.sha : null;
}

/** The hash of the file at `file` if it was taken from these very bytes, else
 *  null. Never through a link, never throws. */
export function knownFileSha(file: string): string | null {
  try {
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return st ? shaFor(st) : null;
  } catch {
    return null;
  }
}

/** The same, for a file already open. */
export function knownFdSha(fd: number): string | null {
  return shaFor(fs.fstatSync(fd, { bigint: true }));
}

/** The hash of a file, read a piece at a time and never whole. */
export function hashFileSync(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(1, fs.fstatSync(fd).size)));
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) return hash.digest("hex");
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** The same, without holding the process. */
export async function hashFile(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const piece of fs.createReadStream(file, { highWaterMark: CHUNK })) hash.update(piece as Buffer);
  return hash.digest("hex");
}

/** Hash one large file a piece at a time and remember it. Best effort: a file
 *  that is gone, changes meanwhile or cannot be read is simply not known. */
export async function warmFileSha(file: string, expect: PlainOpts = {}): Promise<void> {
  let handle: number | undefined;
  try {
    const seen = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!seen?.isFile() || seen.size < BigInt(LARGE_FILE_BYTES) || shaFor(seen)) return;
    const age = Date.now() - Number(seen.ctimeMs);
    if (age < SETTLE_MS) await new Promise((r) => setTimeout(r, Math.min(SETTLE_MS, SETTLE_MS - age) + TIMER_SLACK_MS));
    const fd = handle = openPlain(file, expect).fd;
    const before = fs.fstatSync(fd, { bigint: true });
    // Written again while it settled: left for the comparison to read.
    if (Date.now() - Number(before.ctimeMs) < SETTLE_MS) return;
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const n = await new Promise<number>((ok, no) => fs.read(fd, buf, 0, CHUNK, null, (err, got) => (err ? no(err) : ok(got))));
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (stampOf(after) !== stampOf(before)) return;
    known.delete(idOf(after));
    known.set(idOf(after), { stamp: stampOf(after), sha: hash.digest("hex") });
    if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
  } catch {
    /* not known: the comparison reads it and says what is wrong */
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/** One after another: side by side they would only share the same disk. */
export async function warmFileShas(files: Iterable<string>): Promise<void> {
  for (const file of files) await warmFileSha(file);
}

/** Every large regular file under `dir`, links never followed. */
export function largeFilesUnder(dir: string, keep: (rel: string) => boolean = () => true): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, entry.name);
      if (!keep(path.relative(dir, abs))) continue;
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && (fs.lstatSync(abs, { throwIfNoEntry: false })?.size ?? 0) >= LARGE_FILE_BYTES) out.push(abs);
    }
  };
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir);
  return out;
}

/** Hash the large files of a folder ahead of hashTree or applyContainerChanges. */
export async function warmTree(dir: string): Promise<void> {
  await warmFileShas(largeFilesUnder(dir));
}

/** Copy one file off the main thread, whole: a copy taken while the file was
 *  written in place is taken again. False when it is gone. */
export async function copySteady(from: string, to: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const before = fs.lstatSync(from, { bigint: true, throwIfNoEntry: false });
    // An earlier try may have left one, read-only like its source.
    // Or a folder was here, and is a file now. `to` is in the step's own staging.
    fs.rmSync(to, { recursive: true, force: true });
    if (!before?.isFile()) return false;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      if (attempt < 3) await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
      else fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE); // still being written: in one go
    } catch (err) {
      fs.rmSync(to, { force: true });
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && !fs.existsSync(from)) return false;
      throw err;
    }
    const after = fs.lstatSync(from, { bigint: true, throwIfNoEntry: false });
    if (attempt >= 3 || (after && idOf(after) === idOf(before) && stampOf(after) === stampOf(before))) {
      fs.utimesSync(to, Number(before.atimeMs) / 1000, Number(before.mtimeMs) / 1000);
      return true;
    }
  }
}

/** A project's folder copied for a step: everything but the large files of
 *  storage/ in one go, as one moment of the folder. Those stand alone each, and
 *  the function returned copies them without holding the process. */
export function copyAllButLarge(from: string, to: string, skip: (rel: string) => boolean): () => Promise<void> {
  const list = () => (skip("storage") ? [] : largeFilesUnder(path.join(from, "storage"), (rel) => !skip(path.join("storage", rel))));
  let next = list();
  const held = new Set(next);
  fs.cpSync(from, to, {
    recursive: true,
    // Times too: a verify that asks "was this written in the last hour?" is
    // asking about the step (mtimeManifest).
    preserveTimestamps: true,
    filter: (src) => !held.has(src) && !skip(path.relative(from, src)),
  });
  return async () => {
    const tried = new Set<string>();
    while (next.length) {
      let gone = false;
      for (const file of next) {
        tried.add(file);
        if (!(await copySteady(file, path.join(to, path.relative(from, file))))) gone = true;
      }
      // Renamed meanwhile, perhaps: it is there under its new name.
      next = gone ? list().filter((f) => !tried.has(f)) : [];
    }
  };
}

export async function copyForStep(from: string, to: string, skip: (rel: string) => boolean): Promise<void> {
  await copyAllButLarge(from, to, skip)();
}
