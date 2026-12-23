import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { moveDeclaration, moveDefinitions, moveFileKind, moveFileStorage, moveProjectTree, moveTargetNameAvailable } from "../src/project-move-inventory.ts";

test("run credential history travels with artifacts and drive ownership stays local", () => {
  assert.equal(moveFileKind("runs/r1/secret-hashes.json"), "run_artifacts");
  assert.equal(moveFileKind("runs/r1/storage-drive"), "execution_cache");
});

test("move metadata reads both project layouts and the legacy storage index without adopting it", async (t) => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "foldrun-move-core-"));
  const old = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = data;
  t.after(async () => {
    if (old === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = old;
    await fs.rm(data, { recursive: true, force: true });
  });
  for (const [tenant, layout] of [["modern", "projects"], ["legacy", "workspaces"]]) {
    const dir = path.join(data, tenant, layout, "desk");
    await fs.mkdir(path.join(dir, "state"), { recursive: true });
    await fs.writeFile(path.join(dir, "state", "data"), "saved");
    await fs.mkdir(path.join(dir, ".foldrun", "storage-copies"), { recursive: true });
    await fs.writeFile(path.join(dir, ".foldrun", "storage-copies", "note.json"), "{}");
    const indexDir = path.join(data, tenant, "files", "desk");
    await fs.mkdir(indexDir, { recursive: true });
    await fs.writeFile(path.join(indexDir, "index.json"), JSON.stringify({
      version: 1,
      files: [{ path: ".foldrun/run-inputs/run/a", sha: "1".repeat(64), size: 5 }],
    }));
    const tree = await moveProjectTree(tenant, "desk");
    assert.equal(tree.dir, dir);
    assert.deepEqual([...tree.files], [["state/data", 5]]);
    assert.equal(moveFileKind("state/data"), "state");
    assert.equal(moveFileKind(".foldrun/unknown.json"), undefined);
    assert.equal((await moveFileStorage(tenant, "desk")).files.length, 1);
    await assert.rejects(fs.stat(path.join(data, tenant, "storage")), { code: "ENOENT" });
  }
  const current = path.join(data, "modern", "storage", "desk");
  await fs.mkdir(current, { recursive: true });
  const index = path.join(current, "index.json");
  await fs.writeFile(index, JSON.stringify({ version: 1, files: [{ path: "current", sha: "2".repeat(64), size: 9 }] }));
  assert.deepEqual((await moveFileStorage("modern", "desk")).files.map((file) => file.path), ["current"]);
  await fs.unlink(index);
  assert.deepEqual((await moveFileStorage("modern", "desk")).files, []);
  await fs.writeFile(index, "null");
  await assert.rejects(moveFileStorage("modern", "desk"), /unsupported storage index/);
  assert.equal((await fs.stat(path.join(data, "modern", "files", "desk", "index.json"))).isFile(), true);

  for (const layout of ["projects", "workspaces"]) {
    const dir = path.join(data, "modern", layout);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, layout), "occupied");
    assert.equal(await moveTargetNameAvailable("modern", layout), false);
  }
  assert.equal(await moveTargetNameAvailable("modern", "free"), true);
  await fs.mkdir(path.join(data, "legacy", "projects", "desk"), { recursive: true });
  assert.equal((await moveProjectTree("legacy", "desk")).unsupported, true);

  await fs.symlink(path.join(data, "modern", "projects", "desk"), path.join(data, "legacy", "workspaces", "link"));
  assert.equal((await moveProjectTree("legacy", "link")).unsupported, true);
});

test("move dependencies recognize tool and hook definitions, signing keys, and runtime references", () => {
  assert.deepEqual(moveDefinitions(["tools/email.md", "tools/notify/tool.md", "hooks/audit/hook.md",
    "hooks/audit/run.mjs", "tools/email/README.md"]), ["tools/email.md", "tools/notify/tool.md", "hooks/audit/hook.md"]);
  assert.deepEqual(moveDefinitions(["flows/live.md", "flows/example/flow.md", "flows/example/tool.md",
    "agents/writer/flows/local.md", "agents/writer/flows/example/flow.md"]), ["flows/live.md"]);
  const declaration = moveDeclaration([
    "---", "tools: [{shared-tool: ask}]", "hooks: audit, check", "skills: [review]",
    "signing_secret: WEBHOOK_KEY", 'notify: {signing_secret: "${NOTIFY_KEY}"}', "---",
  ].join("\n"));
  assert.deepEqual([...declaration.secrets].sort(), ["NOTIFY_KEY", "WEBHOOK_KEY"]);
  assert.deepEqual([...declaration.references].sort(), ["audit", "check", "review", "shared-tool"]);
});

test("move dependencies recognize remote vault names with the runtime spelling", () => {
  const declaration = moveDeclaration([
    "---", "remotes:",
    '  - secret: "  TEAM_KEY  "',
    '  - secret: " ${OTHER_KEY} "',
    '  - secret: "from an expression"',
    "---",
  ].join("\n"));
  assert.deepEqual([...declaration.secrets].sort(), ["OTHER_KEY", "TEAM_KEY"]);
  assert.equal(declaration.dynamicSecrets, 1);
});
