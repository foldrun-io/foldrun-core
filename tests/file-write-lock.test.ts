import Module from "node:module";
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

test("killing the holder releases its lock for the next process", { timeout: 15000, skip: process.platform === "win32" }, async t => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-holder-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "vault.json");
  const module = new URL("../src/secrets.ts", import.meta.url).href;
  const script = `import { lockFileForProcess } from ${JSON.stringify(module)};
    const release = lockFileForProcess(process.argv[1]); process.send("locked"); process.on("message", release);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, file], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => child.kill());
  assert.deepEqual((await once(child, "message"))[0], "locked");
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  lockFileForProcess(file)();
});

test("an installation without node:sqlite can lock and cannot evict a paused writer", t => {
  const require = Module.prototype.require;
  t.mock.method(Module.prototype, "require", function (this: NodeJS.Module, id: string) {
    if (id === "node:sqlite") throw Object.assign(Error("unknown builtin"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
    return require.call(this, id);
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "writer-fallback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "vault");
  const release = lockFileForProcess(file);
  let now = Date.now();
  t.mock.method(Date, "now", () => (now += 60_000));
  try { assert.throws(() => lockFileForProcess(file), /busy/); }
  finally { release(); }
  lockFileForProcess(file)();
});

test("loading SQLite suppresses only its experimental notice", t => {
  const require = Module.prototype.require;
  const warnings: string[] = [];
  t.mock.method(process, "emitWarning", (message: string) => warnings.push(message));
  t.mock.method(Module.prototype, "require", function (this: NodeJS.Module, id: string) {
    if (id === "node:sqlite") {
      process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");
      process.emitWarning("another module's notice", "ExperimentalWarning");
    }
    return require.call(this, id);
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "writer-warning-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  lockFileForProcess(path.join(root, "state"))();
  assert.deepEqual(warnings, ["another module's notice"]);
});
