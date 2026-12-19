import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apiSkillShelf, getSkill, listSkills, publishSkill, removeSkill, skillVersions } from "../src/api-skills.ts";
import { uploadedSkill, SKILL_IMPORT_LIMITS } from "../src/skill-import.ts";
import { headRevisionLocal, listRevisionsLocal, revisionFile, snapshotAtLocal } from "../src/history.ts";
import { renameWorkspace, saveWorkspace, writeSourceFiles, writeWorkspaceFile } from "../src/store.ts";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "publication-test-"));
process.env.FOLDRUN_DATA = data;
test.after(() => fs.rmSync(data, { recursive: true, force: true }));
const tenant = "acme";
function project(workspace: string) {
  fs.mkdirSync(path.join(data, tenant, "workspaces", workspace), { recursive: true });
  return apiSkillShelf(tenant, { workspace });
}
function upload(description: string) {
  return uploadedSkill([{ path: "reports/SKILL.md", bytes: Buffer.from(`---\nname: reports\ndescription: ${description}\n---\n`) }], "project");
}
const publish = (s: ReturnType<typeof project>, description: string, id?: string) => publishSkill(s, id, upload(description), null, "editor");
test("restoring source from before publication also rewinds the visible release history", async () => {
  const s = project("restore");
  const file = "skills/reports/SKILL.md";
  writeWorkspaceFile(tenant, s.scope, file, upload("Original").files[0].content);
  const point = headRevisionLocal(tenant, s.scope)!.id;
  const [{ id }] = await listSkills(s);
  await publish(s, "First", id);
  await publish(s, "Second", id);
  const files = snapshotAtLocal(tenant, s.scope, point)!;
  saveWorkspace(tenant, s.scope, files, { restoredFrom: point });
  assert.deepEqual(skillVersions(await getSkill(s, id)), []);
  assert.deepEqual(fs.readdirSync(path.join(s.root, "reports")), ["SKILL.md"]);
  assert.deepEqual(snapshotAtLocal(tenant, s.scope, headRevisionLocal(tenant, s.scope)!.id), files);
});

test("renaming carries published identity and restorable snapshots while copied source starts fresh", async () => {
  const s = project("before");
  const { result: first } = await publish(s, "First");
  await publish(s, "Second", first.id);
  renameWorkspace(tenant, s.scope, "after");
  const moved = project("after");
  const [row] = await listSkills(moved);
  assert.equal(row.id, first.id);
  const versions = skillVersions(await getSkill(moved, first.id));
  assert.deepEqual(versions.map(r => r.description), ["Second", "First"]);
  const { result: third } = await publish(moved, "Third", first.id);
  assert.ok("version" in third);
  await removeSkill(moved, first.id, third.version, "editor");
  await removeSkill(moved, first.id, versions[0].version, "editor");
  assert.equal(fs.readFileSync(path.join(moved.root, "reports/SKILL.md"), "utf8"), upload("First").files[0].content);
  const copy = project("copy");
  fs.cpSync(moved.root, copy.root, { recursive: true });
  assert.deepEqual(skillVersions(await getSkill(copy, first.id)), []);
});

test("concurrent publications keep both named snapshots and create no private files", async () => {
  const s = project("concurrent");
  const { result: first } = await publish(s, "First");
  const versions = await Promise.all(["Second", "Third"].map(desc => publish(s, desc, first.id)));
  const history = listRevisionsLocal(tenant, s.scope);
  assert.equal(history.length, 3);
  assert.equal(skillVersions(await getSkill(s, first.id)).length, 3);
  for (const v of versions) {
    assert.ok("version" in v.result);
    const description = v.result.description;
    const row = history.find(r => r.message.includes(description))!;
    const files = snapshotAtLocal(tenant, s.scope, row.id)!;
    assert.deepEqual(files.map(f => f.path), ["skills/reports/SKILL.md"]);
    assert.match(files[0].content, new RegExp(v.result.description));
  }
  assert.deepEqual(fs.readdirSync(s.root), ["reports"]);
  assert.deepEqual(fs.readdirSync(path.join(s.root, "reports")), ["SKILL.md"]);
});

test("source pinning and restoration retain nested executable modes", async () => {
  const s = project("modes");
  const dir = path.join(s.root, "reports");
  fs.mkdirSync(path.join(dir, "helpers/scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), upload("First").files[0].content);
  const script = path.join(dir, "helpers/scripts/run.sh");
  fs.writeFileSync(script, "echo report\n", { mode: 0o750 });
  const [{ id }] = await listSkills(s);
  const { result } = await publish(s, "Second", id);
  assert.ok("version" in result);
  await removeSkill(s, id, result.version, "editor");
  assert.equal(fs.statSync(script).mode & 0o777, 0o750);
});

test("a failed source write restores the bytes of an attachment already replaced", () => {
  const s = project("rollback-bytes");
  const asset = "skills/reports/chart.png";
  const before = Buffer.from([137, 80, 78, 71, 0, 255]);
  writeWorkspaceFile(tenant, s.scope, asset, before);
  const head = headRevisionLocal(tenant, s.scope)!.id;
  const dir = path.dirname(s.root);
  assert.throws(() => writeSourceFiles(tenant, s.scope, dir, [
    revisionFile(asset, before, Buffer.from([255, 0])),
    revisionFile(asset + "/child", null, Buffer.from("child")),
  ], {}));
  assert.deepEqual(fs.readFileSync(path.join(dir, asset)), before);
  assert.equal(headRevisionLocal(tenant, s.scope)!.id, head);
  assert.deepEqual(snapshotAtLocal(tenant, s.scope, head, asset), [
    { path: asset, content: before.toString("base64"), encoding: "base64" },
  ]);
});

test("the upload reader refuses excess aggregate source bytes", () => {
  const bytes = Buffer.alloc(SKILL_IMPORT_LIMITS.maxFileBytes, 97);
  assert.throws(() => uploadedSkill([
    { path: "reports/SKILL.md", bytes: Buffer.from(upload("One").files[0].content) },
    ...Array.from({ length: 5 }, (_, i) => ({ path: `reports/${i}.md`, bytes })),
  ], "project"), { status: 413 });
});

test("invalid and colliding source entries have independent identities and failures", async () => {
  const s = project("entries");
  const { result: first } = await publish(s, "One");
  const md = path.join(s.root, "reports/SKILL.md");
  fs.writeFileSync(md, "broken header");
  assert.equal((await listSkills(s))[0].id, first.id);
  assert.equal(skillVersions(await getSkill(s, first.id))[0].description, "One");
  await publish(s, "Repaired", first.id);
  fs.writeFileSync(path.join(s.root, "reports.md"), "---\nname: legacy\ndescription: Flat\n---\n");
  const rows = await listSkills(s);
  assert.equal(new Set(rows.map(r => r.id)).size, 2);
  const flat = rows.find(r => r.id !== first.id)!;
  assert.deepEqual(skillVersions(await getSkill(s, flat.id)), []);
  const bytes = Buffer.concat([Buffer.from("---\nname: legacy\ndescription: Flat\n---\n"), Buffer.from([255])]);
  fs.writeFileSync(path.join(s.root, "reports.md"), bytes);
  await assert.rejects(getSkill(s, flat.id, true), { status: 404 });
  assert.deepEqual(fs.readFileSync(path.join(s.root, "reports.md")), bytes);
});

test("creation checks runtime names and reuses only empty directory trees", async () => {
  const s = project("collisions");
  fs.mkdirSync(path.join(s.root, "reports/refs/empty"), { recursive: true });
  const legacy = path.join(s.root, "legacy.md");
  fs.writeFileSync(legacy, upload("Existing").files[0].content);
  await assert.rejects(publish(s, "One"), { status: 409 });
  fs.unlinkSync(legacy);
  const untracked = path.join(s.root, "reports/refs/private");
  fs.writeFileSync(untracked, "keep");
  await assert.rejects(publish(s, "One"), { status: 409 });
  assert.equal(fs.readFileSync(untracked, "utf8"), "keep");
  fs.unlinkSync(untracked);
  await publish(s, "One");
  assert.equal((await listSkills(s)).length, 1);
});

test("a failed mirrored source capture leaves the only copy in place until the named snapshot is durable", async t => {
  const { setRevisionBackend, resetJournalForTests, flushRevisions } = await import("../src/workspace-revisions.ts");
  const { setMirrorGate } = await import("../src/mirror-base.ts");
  const { fsBlobStore } = await import("../src/blob-store.ts");
  const { localRevisionStore } = await import("../src/revision-store.ts");
  const s = project("failed-pin");
  const folder = path.join(s.root, "reports");
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "SKILL.md");
  fs.writeFileSync(file, upload("Original").files[0].content);
  const [{ id }] = await listSkills(s);
  const revisions = localRevisionStore(path.join(data, ".heads"));
  const commit = revisions.commit.bind(revisions);
  let offline = true;
  revisions.commit = (...args) => {
    if (offline) throw new Error("paused revision store");
    return commit(...args);
  };
  setRevisionBackend({ revisions, blobs: fsBlobStore(path.join(data, ".objects")) }, { journal: () => true, read: () => true });
  setMirrorGate(() => true);
  t.after(() => { setMirrorGate(null); setRevisionBackend(null); resetJournalForTests(); });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(publish(s, "Replacement", id), { status: 503 });
    assert.equal(fs.readFileSync(file, "utf8"), upload("Original").files[0].content);
    assert.equal(skillVersions(await getSkill(s, id)).length, 0);
  }
  offline = false;
  await flushRevisions({ tenant, workspace: s.scope });
  const { result } = await publish(s, "Replacement", id);
  assert.ok("version" in result);
  assert.equal(skillVersions(await getSkill(s, id)).length, 2);
  await removeSkill(s, id, result.version, "editor");
  assert.equal(fs.readFileSync(file, "utf8"), upload("Original").files[0].content);
});

test("mode-only source edits are recoverable and runtime-name collisions also refuse updates", async () => {
  const s = project("mode-edit");
  const bundle = upload("First");
  bundle.files.push({ path: "helper.sh", content: "echo report\n" });
  const { result } = await publishSkill(s, undefined, bundle, null, "editor");
  const helper = path.join(s.root, "reports/helper.sh");
  fs.chmodSync(helper, 0o750);
  const newer = (await publish(s, "Second", result.id)).result;
  assert.ok("version" in newer);
  await removeSkill(s, result.id, newer.version, "editor");
  assert.equal(fs.statSync(helper).mode & 0o777, 0o750);
  fs.writeFileSync(path.join(s.root, "legacy.md"), bundle.files[0].content);
  await assert.rejects(publish(s, "Clash", result.id), { status: 409 });
});

test("a publication waits for another process editing the shelf and preserves the completed edit", async () => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const s = project("editor-lock");
  const { result: first } = await publish(s, "First");
  const lock = new URL("../src/source-lock.ts", import.meta.url).href;
  const store = new URL("../src/store.ts", import.meta.url).href;
  const editor = spawn(process.execPath, ["--input-type=module", "-e", `
    import { withSourceLock } from ${JSON.stringify(lock)};
    import { writeWorkspaceFile } from ${JSON.stringify(store)};
    import { once } from "node:events";
    await withSourceLock("acme", "editor-lock", async () => {
      process.send("locked");
      await once(process, "message");
      writeWorkspaceFile("acme", "editor-lock", "skills/reports/SKILL.md", "---\\nname: reports\\ndescription: Editor\\n---\\n");
    });
    process.disconnect();
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(editor, "exit");
  try {
    await once(editor, "message");
    const publication = publish(s, "Replacement", first.id);
    editor.send("save");
    const [{ result }, [code]] = await Promise.all([publication, exited]);
    assert.equal(code, 0);
    assert.ok("version" in result);
    const versions = skillVersions(await getSkill(s, first.id));
    assert.deepEqual(versions.map(r => r.description), ["Replacement", "Editor", "First"]);
    await removeSkill(s, first.id, result.version, "editor");
    assert.match(fs.readFileSync(path.join(s.root, "reports/SKILL.md"), "utf8"), /description: Editor/);
  } finally { editor.kill(); }
});

test("restoring a skill needs only the blobs inside its version's folder", async () => {
  const { createHash } = await import("node:crypto");
  const s = project("narrow-restore");
  const other = "unique unrelated content\n";
  writeWorkspaceFile(tenant, s.scope, "knowledge/other.md", other);
  const first = (await publish(s, "First")).result;
  const second = (await publish(s, "Second", first.id)).result;
  assert.ok("version" in second);
  const sha = createHash("sha256").update(other).digest("hex");
  fs.unlinkSync(path.join(data, tenant, ".history", s.scope, "blobs", sha.slice(0, 2), sha));
  await removeSkill(s, first.id, second.version, "editor");
  assert.equal(fs.readFileSync(path.join(s.root, "reports/SKILL.md"), "utf8"), upload("First").files[0].content);
});

test("a moved publication keeps releases under a fresh skill ID", async (t) => {
  const { moveSkillIds, setMovedSkillIds } = await import("../src/api-skills.ts");
  const source = project("move-skills");
  const { result } = await publish(source, "Before move");
  await publish(source, "Last release", result.id);
  const mapping = await moveSkillIds(tenant, source.scope, tenant, "incoming", "move-123");
  assert.equal(mapping.links[0].from, result.id);
  assert.notEqual(mapping.links[0].to, result.id);
  renameWorkspace(tenant, source.scope, "incoming");
  const target = project("incoming");
  setMovedSkillIds((_tenant, scope) => scope === target.scope ? mapping.ids : undefined);
  t.after(() => setMovedSkillIds(() => undefined));
  await assert.rejects(getSkill(target, result.id), { status: 404 });
  const moved = await getSkill(target, mapping.links[0].to);
  assert.deepEqual(skillVersions(moved).map((r) => r.description), ["Last release", "Before move"]);
  await removeSkill(target, moved.id, undefined, "editor");
  const { result: recreated } = await publish(target, "Recreated");
  assert.equal(recreated.id, moved.id);
  assert.equal(skillVersions(await getSkill(target, recreated.id))[0].description, "Recreated");
});
