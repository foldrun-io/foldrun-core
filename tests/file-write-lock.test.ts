import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { lockFileForProcess } from "../src/secrets.ts";

test("a paused holder keeps its write lock after the stale interval", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "write-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "state");
  const release = lockFileForProcess(file);
  try {
    // Advance the wall clock between attempts to take the same file lock.
    let now = Date.now();
    t.mock.method(Date, "now", () => (now += 60_000));
    assert.throws(() => lockFileForProcess(file), /busy/);
  } finally {
    release();
  }
  lockFileForProcess(file)();
});
