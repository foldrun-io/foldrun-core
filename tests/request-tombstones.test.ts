// A file install remembers the request id of a deleted run (FOL-729): every
// deletion's note survives another deletion beside it, and any request id is
// a key, `__proto__` included (Codex r1).
//
//   node --test tests/request-tombstones.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-tombstones-"));
process.env.FOLDRUN_DATA = root;
delete process.env.FOLDRUN_DATABASE_URL;
const { writeRun, deleteRun, deletedRequestRun } = await import("../src/store.ts");
type Run = Parameters<typeof writeRun>[2];
const made = (id: string, request: string) =>
  writeRun("acme", "desk", { id, flow: "f", status: "done", startedAt: new Date().toISOString(), steps: [], request } as unknown as Run);
fs.mkdirSync(path.join(root, "acme", "workspaces", "desk"), { recursive: true });

test("two deletions at once each keep their request's note (FOL-729, Codex r1)", () => {
  made("run-a", "req-a");
  made("run-b", "req-b");
  const rename = fs.renameSync;
  let nested = false;
  // Another process deletes run-b between this one's read of the notes and its write.
  (fs as { renameSync: unknown }).renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
    if (!nested && String(a).includes("deleted-requests")) {
      nested = true;
      deleteRun("acme", "desk", "run-b");
    }
    return rename(a, b);
  }) as typeof fs.renameSync;
  try {
    deleteRun("acme", "desk", "run-a");
  } finally {
    (fs as { renameSync: unknown }).renameSync = rename;
  }
  assert.equal(nested, true);
  assert.equal(deletedRequestRun("acme", "desk", "req-a"), "run-a");
  assert.equal(deletedRequestRun("acme", "desk", "req-b"), "run-b");
});

test("a request id spelled __proto__ is remembered like any other (FOL-729, Codex r1)", () => {
  made("run-p", "__proto__");
  deleteRun("acme", "desk", "run-p");
  assert.equal(deletedRequestRun("acme", "desk", "__proto__"), "run-p");
  assert.equal(deletedRequestRun("acme", "desk", "constructor"), null);
});
