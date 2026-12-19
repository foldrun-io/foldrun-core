import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installKeyMaterial } from "../src/secrets.ts";

test("first startup reads the key a concurrent initializer published", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "installation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(process, "cwd", () => root);
  const old = { ...process.env };
  t.after(() => { process.env = old; });
  process.env.FOLDRUN_DATA = root;
  delete process.env.FOLDRUN_INSTALL_KEY_ABSENT;
  delete process.env.FOLDRUN_SECRET_KEY;
  const file = path.join(root, ".secret-key");
  const winner = "ab".repeat(32);
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (name: fs.PathLike) => {
    const found = exists(name);
    if (name === file && !found) fs.writeFileSync(file, winner, { flag: "wx", mode: 0o600 });
    return found;
  });
  assert.ok(installKeyMaterial() === winner, "initializer replaced the winning file");
});

test("existing install key material is read byte for byte", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "installation-existing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, FOLDRUN_DATA: root };
  delete env.FOLDRUN_SECRET_KEY;
  delete env.FOLDRUN_INSTALL_KEY_ABSENT;
  t.mock.method(process, "cwd", () => root);
  const old = process.env;
  process.env = env;
  t.after(() => { process.env = old; });
  fs.writeFileSync(path.join(root, ".secret-key"), "existing installation material\n", { mode: 0o600 });
  assert.equal(installKeyMaterial(), "existing installation material\n");
});
