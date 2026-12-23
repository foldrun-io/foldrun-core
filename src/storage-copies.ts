// Which files under this machine's `<project>/storage/` are only copies of
// what the file store holds or held (23 Dec 2026).
//
// Every machine that drives runs keeps its own copy of a project's storage/.
// A delete or a rename changes the shared index and the copy on the machine
// that served it; the other machines still held the file, the next run there
// was handed it, and the harvest, finding a file the index did not know, saved
// it back as that run's work.
//
// So each machine notes, per path, the sha of the bytes it brought from the
// store or saved to it. A file that still matches its note is a copy: when the
// index no longer has the path, it was deleted elsewhere and goes. A file with
// no note, or other bytes than its note, is work nobody has saved yet and is
// never removed on this evidence.
//
// One small file per path, so processes sharing a disk need no lock. It lives
// in .foldrun/ (isPlatformPath): never staged into a sandbox, never source,
// and it moves and goes with the project's folder.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { opsError } from "./ops-log.ts";

export const STORAGE_COPIES_DIR = ".foldrun/storage-copies";

const dirOf = (root: string) => path.join(root, STORAGE_COPIES_DIR);
const noteOf = (root: string, rel: string) => path.join(dirOf(root), crypto.createHash("sha256").update(rel).digest("hex") + ".json");

/** A name for a file being written, on the same disk as storage/ but outside
 *  it, so one a crash leaves behind is never taken for a run's file. */
export function copyTemp(root: string): string {
  fs.mkdirSync(dirOf(root), { recursive: true });
  return path.join(dirOf(root), `${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
}

function readNote(file: string): { path: string; sha: string } | null {
  try {
    const note = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof note?.path === "string" && typeof note.sha === "string" ? note : null;
  } catch {
    return null; // none, or unreadable: the file counts as unsaved work
  }
}

/** The sha this machine last brought or saved at `rel`, or null. */
export function copySha(root: string, rel: string): string | null {
  const note = readNote(noteOf(root, rel));
  return note?.path === rel ? note.sha : null;
}

/** Never throws: a note that cannot be written costs this machine the proof
 *  that a file is a copy, and must not cost a run its files. */
export function noteCopy(root: string, rel: string, sha: string): void {
  if (copySha(root, rel) === sha) return;
  try {
    const tmp = copyTemp(root);
    fs.writeFileSync(tmp, JSON.stringify({ path: rel, sha }));
    fs.renameSync(tmp, noteOf(root, rel));
  } catch (err) {
    opsError("storage.copy_note_failed", err);
  }
}

/** Never throws either: the delete or rename it follows already happened. */
export function dropCopy(root: string, rel: string): void {
  try {
    fs.rmSync(noteOf(root, rel), { force: true });
  } catch (err) {
    opsError("storage.copy_note_failed", err);
  }
}

const TEMP_MAX_AGE_MS = 60 * 60_000;

/** Every note this machine holds; clears what a crash left half written. */
export function listCopies(root: string): { path: string; sha: string }[] {
  let names: string[];
  try {
    names = fs.readdirSync(dirOf(root));
  } catch {
    return [];
  }
  const out: { path: string; sha: string }[] = [];
  for (const name of names) {
    const file = path.join(dirOf(root), name);
    if (name.endsWith(".tmp")) {
      const st = fs.statSync(file, { throwIfNoEntry: false });
      if (st && Date.now() - st.mtimeMs > TEMP_MAX_AGE_MS) fs.rmSync(file, { force: true });
      continue;
    }
    const note = readNote(file);
    if (note) out.push(note);
  }
  return out;
}
