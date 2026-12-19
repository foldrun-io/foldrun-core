// A pod's folders as a copy of the heads (FOL-126, the shared volume retired;
// revisions.mirror). Two pods are two data roots over one revision store and
// one blob store: what one writes and publishes, the other's sync brings; a
// change made on a pod is published against the version it synced, so a
// change made meanwhile elsewhere is a conflict (both kept), never lost.
//
//   node --test tests/workspace-mirror.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { saveWorkspace, writeWorkspaceFile, deleteWorkspacePath, workspaceDir, listWorkspaceFiles, listAccountFiles, accountDir, isPlatformPath } from "../src/store.ts";
import { fsBlobStore, bounded } from "../src/blob-store.ts";
import { localRevisionStore } from "../src/revision-store.ts";
import {
  setRevisionBackend, resetJournalForTests, flushRevisions, readAtHead, reconcileWorkspace, syncFromHeads, syncAllFromHeads, syncTenantFromHeads, dropWorkspaceRevisions,
} from "../src/workspace-revisions.ts";
import { setMirrorGate, readMirrorBase, headsSeen } from "../src/mirror-base.ts";
import type { Deps } from "../src/publish.ts";

const T = "acme";
const W = "desk";
const ON = { journal: () => true, read: () => true };
let shared: string;
let podA: string;
let podB: string;

const on = (pod: string) => (process.env.FOLDRUN_DATA = pod);
const file = (rel: string) => path.join(workspaceDir(T, W), rel);
const read = (rel: string) => (fs.existsSync(file(rel)) ? fs.readFileSync(file(rel), "utf8") : null);
const head = async (rel: string) => (await readAtHead(T, W, rel))?.toString("utf8") ?? null;

beforeEach(() => {
  shared = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mirror-shared-"));
  podA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mirror-a-"));
  podB = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mirror-b-"));
  const deps: Deps = { blobs: bounded(fsBlobStore(path.join(shared, ".objects")), { backoffMs: 1 }), revisions: localRevisionStore(path.join(shared, ".revisions")) };
  setRevisionBackend(deps, ON);
  setMirrorGate(() => true);
  // Pod A has the workspace (made there), pod B starts empty, as a new pod does.
  on(podA);
  fs.mkdirSync(path.join(workspaceDir(T, W), "agents", "writer"), { recursive: true });
  fs.writeFileSync(file("AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(file("agents/writer/agent.md"), "---\nname: writer\n---\nv1\n");
});
afterEach(() => {
  setRevisionBackend(null);
  setMirrorGate(null);
  resetJournalForTests();
  for (const d of [shared, podA, podB]) fs.rmSync(d, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});

test("a new pod's sync brings every workspace from the heads, and records what it brought", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "from A\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  assert.equal(fs.existsSync(workspaceDir(T, W)), false);
  const r = await syncAllFromHeads();
  assert.deepEqual(r, { synced: 1, removed: 0, failed: 0, total: 1 });
  assert.equal(read("memory/notes.md"), "from A\n");
  assert.equal(read("agents/writer/agent.md"), "---\nname: writer\n---\nv1\n");
  assert.ok(readMirrorBase(T, W)?.files["memory/notes.md"]);
  assert.equal(await syncFromHeads(T, W), "unchanged", "nothing moved since");
});

test("a later change on one pod reaches the other; a delete there removes it here", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  on(podA);
  writeWorkspaceFile(T, W, "memory/notes.md", "two\n", { by: "user:a" });
  writeWorkspaceFile(T, W, "memory/old.md", "old\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncFromHeads(T, W);
  assert.equal(read("memory/old.md"), "old\n");
  on(podA);
  deleteWorkspacePath(T, W, "memory/old.md", { by: "user:a" });
  await flushRevisions();
  on(podB);
  assert.equal(await syncFromHeads(T, W), "synced");
  assert.equal(read("memory/notes.md"), "two\n");
  assert.equal(read("memory/old.md"), null, "deleted in the heads, untouched here: removed");
});

test("a change made here is never overwritten by a sync; the reconcile publishes it, and the other pod gets it", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  // On B, a file written outside the journal (a tool's output, say).
  fs.writeFileSync(file("memory/b-only.md"), "made on B\n");
  fs.writeFileSync(file("memory/notes.md"), "edited on B\n");
  // Meanwhile A changes another file.
  on(podA);
  writeWorkspaceFile(T, W, "AGENTS.md", "---\nname: desk2\n---\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncFromHeads(T, W);
  assert.equal(read("memory/notes.md"), "edited on B\n", "this pod's edit is kept");
  assert.equal(read("memory/b-only.md"), "made on B\n");
  assert.equal(read("AGENTS.md"), "---\nname: desk2\n---\n", "the other pod's change still came");
  const rec = await reconcileWorkspace(T, W);
  assert.equal(await head("memory/notes.md"), "edited on B\n", JSON.stringify(rec));
  assert.equal(await head("memory/b-only.md"), "made on B\n");
  assert.equal(await head("AGENTS.md"), "---\nname: desk2\n---\n", "the reconcile did not undo A's change it had not seen");
  on(podA);
  await syncFromHeads(T, W);
  assert.equal(read("memory/notes.md"), "edited on B\n");
});

test("the same file changed on both pods: both versions are kept", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "base\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  fs.writeFileSync(file("memory/notes.md"), "B's version\n");
  on(podA);
  writeWorkspaceFile(T, W, "memory/notes.md", "A's version\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncFromHeads(T, W);
  assert.equal(read("memory/notes.md"), "B's version\n", "not overwritten here");
  await reconcileWorkspace(T, W);
  assert.equal(await head("memory/notes.md"), "A's version\n", "the head keeps the version that got there first");
  const copies = fs.readdirSync(path.join(podB, T, "workspaces", W, "memory"));
  on(podA);
  await syncFromHeads(T, W);
  const conflict = fs.readdirSync(path.join(workspaceDir(T, W), "memory")).find((n) => n.includes(".conflict-"));
  assert.ok(conflict, `B's version kept beside it (B had ${copies.join(",")})`);
  assert.equal(read(`memory/${conflict}`), "B's version\n");
});

test("a workspace deleted elsewhere is removed here; one this pod never synced is left alone", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "x\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  fs.mkdirSync(path.join(podB, T, "workspaces", "local-only"), { recursive: true });
  on(podA);
  await dropWorkspaceRevisions(T, W, () => fs.rmSync(workspaceDir(T, W), { recursive: true, force: true }));
  on(podB);
  assert.deepEqual(await syncAllFromHeads(), { synced: 0, removed: 1, failed: 0, total: 1 });
  assert.equal(fs.existsSync(workspaceDir(T, W)), false);
  assert.equal(readMirrorBase(T, W), null);
  assert.ok(fs.existsSync(path.join(podB, T, "workspaces", "local-only")));
});

test("no sync while this pod has changes still to publish", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "x\n", { by: "user:a" });
  // Not flushed: the entry is queued here.
  assert.equal(await syncFromHeads(T, W), "skipped");
  await flushRevisions();
  assert.equal(await syncFromHeads(T, W), "synced");
});

test("off (a laptop, the CLI, until switched on): nothing is synced", async () => {
  setMirrorGate(null);
  writeWorkspaceFile(T, W, "memory/notes.md", "x\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  assert.deepEqual(await syncAllFromHeads(), { synced: 0, removed: 0, failed: 0, total: 0 });
  assert.equal(fs.existsSync(workspaceDir(T, W)), false);
});

test("edited here, deleted elsewhere: the delete stands and this pod's version is kept as a copy — never brought back (Codex review)", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "base\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  fs.writeFileSync(file("memory/notes.md"), "edited on B\n");
  on(podA);
  deleteWorkspacePath(T, W, "memory/notes.md", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncFromHeads(T, W);
  assert.equal(read("memory/notes.md"), "edited on B\n", "not removed under the edit");
  assert.ok(readMirrorBase(T, W)?.files["memory/notes.md"], "its base is kept");
  await reconcileWorkspace(T, W);
  assert.equal(await head("memory/notes.md"), null, "the delete stands");
  assert.equal(read("memory/notes.md"), null, "the original went here too");
  assert.equal(await syncFromHeads(T, W), "synced", "the copy comes with the next sync");
  const copy = fs.readdirSync(path.join(workspaceDir(T, W), "memory")).find((n) => n.includes(".conflict-"));
  assert.ok(copy && read(`memory/${copy}`) === "edited on B\n", "this pod's version kept beside it");
  await reconcileWorkspace(T, W);
  assert.equal(await head("memory/notes.md"), null, "and a second reconcile does not bring it back");
});

test("a sync that stops partway keeps what it wrote as synced, so the rest comes next time without false conflicts (Codex review)", async () => {
  writeWorkspaceFile(T, W, "memory/a.md", "a1\n", { by: "user:a" });
  writeWorkspaceFile(T, W, "memory/b.md", "b1\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  on(podA);
  writeWorkspaceFile(T, W, "memory/a.md", "a2\n", { by: "user:a" });
  writeWorkspaceFile(T, W, "memory/b.md", "b2\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  // The second download fails: the blob is gone.
  const shared2 = fs.readdirSync(path.join(shared, ".objects"), { recursive: true }).map(String);
  const bSha = (await import("../src/manifest.ts")).sha256Hex(Buffer.from("b2\n"));
  const hide = shared2.find((n) => n.includes(bSha));
  assert.ok(hide, "the blob is where the test expects");
  fs.renameSync(path.join(shared, ".objects", hide!), path.join(shared, "hidden"));
  await assert.rejects(syncFromHeads(T, W));
  assert.equal(read("memory/a.md"), "a2\n");
  fs.renameSync(path.join(shared, "hidden"), path.join(shared, ".objects", hide!));
  assert.equal(await syncFromHeads(T, W), "synced");
  assert.equal(read("memory/b.md"), "b2\n");
  assert.equal(await reconcileWorkspace(T, W), null, "nothing here is taken for this pod's own change");
});

test("a file the heads turned into a folder (and back) is followed; a symlinked folder is never written through (Codex review)", async () => {
  writeWorkspaceFile(T, W, "knowledge/item.md", "a file\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  assert.equal(read("knowledge/item.md"), "a file\n");
  on(podA);
  deleteWorkspacePath(T, W, "knowledge/item.md", { by: "user:a" });
  writeWorkspaceFile(T, W, "knowledge/item.md/note.md", "now a folder\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  assert.equal(await syncFromHeads(T, W), "synced");
  assert.equal(read("knowledge/item.md/note.md"), "now a folder\n");
  // A symlinked folder on B: a new file under it in the heads is not written through it.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mirror-outside-"));
  fs.symlinkSync(outside, file("skills"));
  on(podA);
  writeWorkspaceFile(T, W, "skills/new/SKILL.md", "---\nname: new\ndescription: d\n---\nx\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncFromHeads(T, W);
  assert.deepEqual(fs.readdirSync(outside), [], "nothing written outside the workspace");
  fs.rmSync(outside, { recursive: true, force: true });
  // The link removed here: the next pass brings the file, without another commit.
  fs.unlinkSync(file("skills"));
  assert.equal(await syncFromHeads(T, W), "synced");
  assert.match(read("skills/new/SKILL.md") ?? "", /name: new/);
});

test("a copy whose folder was cleared is brought back from the heads, never published as deleted (Codex review)", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "keep me\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  fs.rmSync(workspaceDir(T, W), { recursive: true, force: true });
  assert.ok(readMirrorBase(T, W), "the record survived");
  assert.equal(await syncFromHeads(T, W), "synced");
  assert.equal(read("memory/notes.md"), "keep me\n");
  assert.equal(await reconcileWorkspace(T, W), null);
  assert.equal(await head("memory/notes.md"), "keep me\n");
});

test("a synced folder replaced here by a link: its files are out of reach, never published as deleted (Codex review)", async () => {
  writeWorkspaceFile(T, W, "knowledge/a.md", "a\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mirror-link-"));
  fs.rmSync(file("knowledge"), { recursive: true, force: true });
  fs.symlinkSync(outside, file("knowledge"));
  on(podA);
  writeWorkspaceFile(T, W, "memory/other.md", "moves the head\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncFromHeads(T, W);
  await reconcileWorkspace(T, W);
  assert.equal(await head("knowledge/a.md"), "a\n", "still in the heads");
  fs.rmSync(outside, { recursive: true, force: true });
});

test("a save through the journal on a pod that has not seen another pod's change yet: both kept, nothing overwritten (Codex review)", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "base\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  on(podA);
  writeWorkspaceFile(T, W, "memory/notes.md", "A saved\n", { by: "user:a" });
  await flushRevisions();
  on(podB); // B has not synced A's save yet
  writeWorkspaceFile(T, W, "memory/notes.md", "B saved\n", { by: "user:b" });
  await flushRevisions();
  assert.equal(await head("memory/notes.md"), "A saved\n", "the first save stands");
  await syncFromHeads(T, W);
  const copy = fs.readdirSync(path.join(workspaceDir(T, W), "memory")).find((n) => n.includes(".conflict-"));
  assert.ok(copy && read(`memory/${copy}`) === "B saved\n", "B's save kept beside it");
});

test("the account shelf (account AGENTS.md + library/) is a scope of its own: a library write on one pod reaches the other (FOL-126)", async () => {
  const { writeLibraryFile } = await import("../src/library.ts");
  const { accountDir } = await import("../src/store.ts");
  fs.writeFileSync(path.join(accountDir(T), "AGENTS.md"), "---\nname: acme\n---\naccount rules\n");
  writeLibraryFile(T, "skills", "house-style/SKILL.md", "---\nname: house-style\ndescription: d\n---\nbe brief\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  assert.equal(fs.readFileSync(path.join(accountDir(T), "library", "skills", "house-style", "SKILL.md"), "utf8"), "---\nname: house-style\ndescription: d\n---\nbe brief\n");
  assert.equal(fs.readFileSync(path.join(accountDir(T), "AGENTS.md"), "utf8"), "---\nname: acme\n---\naccount rules\n");
});

test("the account shelf's heads gone: only the shelf's files go, never the account folder (Codex review)", async () => {
  const { writeLibraryFile } = await import("../src/library.ts");
  const { accountDir } = await import("../src/store.ts");
  writeLibraryFile(T, "skills", "s/SKILL.md", "---\nname: s\ndescription: d\n---\nx\n", { by: "user:a" });
  writeWorkspaceFile(T, W, "memory/notes.md", "x\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  await syncAllFromHeads();
  const { setRevisionBackend: _ } = await import("../src/workspace-revisions.ts");
  // The shelf's history dropped in the store (by hand: no lifecycle drops it).
  fs.rmSync(path.join(shared, ".revisions", T, "@library"), { recursive: true, force: true });
  await syncAllFromHeads();
  assert.equal(fs.existsSync(path.join(accountDir(T), "library")), false, "the shelf went");
  assert.equal(read("memory/notes.md"), "x\n", "the workspace stays");
});

test("a blob whose bytes do not hash to its name is refused: never written into a pod's copy (security review)", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "genuine\n", { by: "user:a" });
  await flushRevisions();
  const { sha256Hex } = await import("../src/manifest.ts");
  const sha = sha256Hex(Buffer.from("genuine\n"));
  const objects = fs.readdirSync(path.join(shared, ".objects"), { recursive: true }).map(String);
  const hit = objects.find((n) => n.endsWith(sha));
  assert.ok(hit);
  fs.writeFileSync(path.join(shared, ".objects", hit!), "tampered\n");
  on(podB);
  const r = await syncAllFromHeads();
  assert.equal(r.failed, 1);
  assert.notEqual(read("memory/notes.md"), "tampered\n");
});

test("a mirrored pod keeps no local history: the store is the history, the account shelf's included (FOL-126)", async () => {
  const { writeLibraryFile, deleteLibraryPath } = await import("../src/library.ts");
  const { accountDir } = await import("../src/store.ts");
  const { listRevisions, readRevision, snapshotAt, ensureBaseline } = await import("../src/history.ts");
  fs.writeFileSync(path.join(accountDir(T), "AGENTS.md"), "---\nname: acme\n---\n");
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a" });
  writeLibraryFile(T, "skills", "s/SKILL.md", "---\nname: s\ndescription: d\n---\nv1\n", { by: "user:a" });
  await flushRevisions();
  writeLibraryFile(T, "skills", "s/SKILL.md", "---\nname: s\ndescription: d\n---\nv2\n", { by: "user:a", message: "second" });
  await flushRevisions();
  const local = fs.readdirSync(podA, { recursive: true }).map(String).filter((n) => n.split(path.sep).includes(".history"));
  assert.deepEqual(local, [], "nothing written to this pod's own history");
  assert.equal(await ensureBaseline(T, "brand-new"), null, "no local baseline either");

  const ws = await listRevisions(T, W);
  assert.ok(ws.some((r) => r.paths.includes("memory/notes.md")), "the workspace's history is the store's");

  const shelf = await listRevisions(T, "@library");
  assert.ok(shelf.length >= 2);
  for (const r of shelf) {
    assert.ok(r.paths.length > 0);
    assert.ok(r.paths.every((p) => p.startsWith("skills/")), `shelf paths, not the account's: ${r.paths}`);
  }
  const forPath = await listRevisions(T, "@library", { forPath: "skills/s/SKILL.md" });
  assert.equal(forPath[0].message, "second");
  const detail = await readRevision(T, "@library", forPath[0].id);
  assert.deepEqual(detail?.files.map((f) => [f.path, f.after]), [["skills/s/SKILL.md", "---\nname: s\ndescription: d\n---\nv2\n"]]);
  const snap = await snapshotAt(T, "@library", forPath[1].id);
  assert.deepEqual(snap?.map((f) => f.path), ["skills/s/SKILL.md"], "AGENTS.md is not on the shelf");
  assert.match(snap![0].content, /v1/);

  deleteLibraryPath(T, "skills", "s", { by: "user:a" });
  await flushRevisions();
  assert.match((await listRevisions(T, "@library", { limit: 1 }))[0].message, /deleted skills\/s/);
});

test("the shelf's newest revisions changing only the account AGENTS.md do not hide older shelf history (Codex review)", async () => {
  const { writeLibraryFile } = await import("../src/library.ts");
  const { accountDir } = await import("../src/store.ts");
  const { listRevisions } = await import("../src/history.ts");
  writeLibraryFile(T, "skills", "s/SKILL.md", "---\nname: s\ndescription: d\n---\nv1\n", { by: "user:a", message: "the skill" });
  await flushRevisions();
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(path.join(accountDir(T), "AGENTS.md"), `---\nname: acme\n---\nrules ${n}\n`);
    assert.notEqual(await reconcileWorkspace(T, "@library"), null);
  }
  const [newest] = await listRevisions(T, "@library", { limit: 1 });
  assert.equal(newest?.message, "the skill");
});

test("store registered but not serving reads: the pod keeps its local history (Codex review)", async () => {
  const deps: Deps = { blobs: bounded(fsBlobStore(path.join(shared, ".objects")), { backoffMs: 1 }), revisions: localRevisionStore(path.join(shared, ".revisions")) };
  setRevisionBackend(deps, { journal: () => true, read: () => false });
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a" });
  await flushRevisions();
  assert.ok(fs.existsSync(path.join(podA, T, ".history")) || fs.readdirSync(podA, { recursive: true }).map(String).some((n) => n.includes(".history")));
});

test("read-your-writes: one account synced on demand — its new workspace here, its deleted one gone, other accounts untouched", async () => {
  // 14 Nov 2026: a workspace made on one web pod answered 404 on the other
  // until the poll came round; a request now syncs its account first.
  writeWorkspaceFile(T, W, "memory/notes.md", "made on A\n", { by: "user:a" });
  fs.mkdirSync(workspaceDir("other", "theirs"), { recursive: true });
  writeWorkspaceFile("other", "theirs", "AGENTS.md", "---\nname: theirs\n---\n", { by: "user:o" });
  await flushRevisions();
  on(podB);
  assert.deepEqual(await syncTenantFromHeads(T), { synced: 1, removed: 0, failed: 0 });
  assert.equal(read("memory/notes.md"), "made on A\n", "the account's new workspace is here at once");
  assert.equal(fs.existsSync(workspaceDir("other", "theirs")), false, "another account is not synced by this one's request");
  on(podA);
  await dropWorkspaceRevisions(T, W, () => fs.rmSync(workspaceDir(T, W), { recursive: true, force: true }));
  on(podB);
  assert.deepEqual(await syncTenantFromHeads(T), { synced: 0, removed: 1, failed: 0 });
  assert.equal(fs.existsSync(workspaceDir(T, W)), false, "deleted on A, gone here before any poll");
  setMirrorGate(() => false);
  assert.deepEqual(await syncTenantFromHeads(T), { synced: 0, removed: 0, failed: 0 }, "mirror off: nothing");
});

test("a mirror's temp file left by a crash is never published or listed as a user file (FOL-126)", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a" });
  await flushRevisions();
  const tmp = "memory/x.md.123.abcd1234.mirror-tmp";
  fs.writeFileSync(file(tmp), "half a file\n");
  assert.equal(isPlatformPath(tmp), true);
  assert.equal(isPlatformPath("memory/x.md"), false, "a real file beside it is still a user file");
  assert.equal(isPlatformPath("memory/mirror-tmp.md"), false);
  await reconcileWorkspace(T, W);
  assert.equal(await head(tmp), null, "not published");
  assert.equal(await head("memory/notes.md"), "one\n", "normal files unaffected");
  assert.ok(!listWorkspaceFiles(T, W).includes(tmp), "not listed");
  assert.ok(listWorkspaceFiles(T, W).includes("memory/notes.md"));
  fs.mkdirSync(accountDir(T), { recursive: true });
  fs.mkdirSync(path.join(accountDir(T), "library"), { recursive: true });
  fs.writeFileSync(path.join(accountDir(T), "library", "a.md.9.deadbeef.mirror-tmp"), "x");
  fs.writeFileSync(path.join(accountDir(T), "library", "a.md"), "y");
  assert.deepEqual(listAccountFiles(T).filter((f) => f.startsWith("library/")), ["library/a.md"], "the account shelf's listing too");
});

test("a pass over copies already at their heads reads no head per workspace (one allHeads query only)", async () => {
  writeWorkspaceFile(T, W, "memory/notes.md", "from A\n", { by: "user:a" });
  await flushRevisions();
  // The same stores, with head() counted.
  const store = localRevisionStore(path.join(shared, ".revisions"));
  let heads = 0;
  const counted = { ...store, head: (ws: Parameters<typeof store.head>[0]) => (heads++, store.head(ws)) };
  setRevisionBackend({ blobs: bounded(fsBlobStore(path.join(shared, ".objects")), { backoffMs: 1 }), revisions: counted }, ON);
  on(podB);
  assert.deepEqual(await syncAllFromHeads(), { synced: 1, removed: 0, failed: 0, total: 1 });
  assert.ok(heads > 0, "the first pass reads the heads it syncs to");
  heads = 0;
  assert.deepEqual(await syncAllFromHeads(), { synced: 0, removed: 0, failed: 0, total: 1 }, "still counted as looked at");
  assert.equal(heads, 0, "nothing changed: no per-workspace head reads");
  assert.deepEqual(await syncTenantFromHeads(T), { synced: 0, removed: 0, failed: 0 });
  assert.equal(heads, 0, "the per-account sync takes the same short cut");
  // A change elsewhere: the ids differ, so that workspace goes the long way.
  on(podA);
  writeWorkspaceFile(T, W, "memory/notes.md", "two\n", { by: "user:a" });
  await flushRevisions();
  on(podB);
  heads = 0;
  assert.deepEqual(await syncAllFromHeads(), { synced: 1, removed: 0, failed: 0, total: 1 });
  assert.ok(heads > 0);
  assert.equal(read("memory/notes.md"), "two\n");
  // Its folder gone (a cleared disk): not "already there", synced again.
  fs.rmSync(workspaceDir(T, W), { recursive: true, force: true });
  assert.deepEqual(await syncAllFromHeads(), { synced: 1, removed: 0, failed: 0, total: 1 });
  assert.equal(read("memory/notes.md"), "two\n");
});

test("a full sync copies accounts side by side and each account's workspaces in turn (9 Dec 2026)", async () => {
  // Three accounts, two workspaces each, made on pod A and published.
  const tenants = ["acme", "beta", "gamma"];
  for (const t of tenants) for (const w of ["one", "two"]) {
    fs.mkdirSync(workspaceDir(t, w), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir(t, w), "AGENTS.md"), `---\nname: ${w}\n---\n`);
    writeWorkspaceFile(t, w, "memory/n.md", `${t}/${w}\n`, { by: "user:a" });
  }
  await flushRevisions();
  // Pod B starts empty. Every head read waits a little and is counted: how many
  // accounts are in flight at once, and how many workspaces of one account.
  const store = localRevisionStore(path.join(shared, ".revisions"));
  const busy = new Map<string, Set<string>>();
  let accountsMax = 0;
  let perAccountMax = 0;
  const slow: typeof store = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
    async head(ws: { tenant: string; workspace: string }) {
      const set = busy.get(ws.tenant) ?? new Set<string>();
      busy.set(ws.tenant, set);
      set.add(ws.workspace);
      accountsMax = Math.max(accountsMax, [...busy.values()].filter((s) => s.size > 0).length);
      perAccountMax = Math.max(perAccountMax, set.size);
      await new Promise((r) => setTimeout(r, 20));
      const out = await store.head(ws as never);
      set.delete(ws.workspace);
      return out;
    },
  });
  setRevisionBackend({ blobs: bounded(fsBlobStore(path.join(shared, ".objects")), { backoffMs: 1 }), revisions: slow }, ON);
  on(podB);
  const lanesWas = process.env.FOLDRUN_MIRROR_SYNC_LANES;
  process.env.FOLDRUN_MIRROR_SYNC_LANES = "2"; // two lanes for three accounts: the limit shows
  let r;
  try {
    r = await syncAllFromHeads();
  } finally {
    if (lanesWas === undefined) delete process.env.FOLDRUN_MIRROR_SYNC_LANES;
    else process.env.FOLDRUN_MIRROR_SYNC_LANES = lanesWas;
  }
  assert.equal(r.failed, 0);
  assert.ok(r.synced >= 6, `every workspace synced (${JSON.stringify(r)})`);
  for (const t of tenants) for (const w of ["one", "two"]) assert.equal(fs.readFileSync(path.join(workspaceDir(t, w), "memory/n.md"), "utf8"), `${t}/${w}\n`);
  assert.equal(accountsMax, 2, `two accounts side by side, never more than the lanes (${accountsMax} at once)`);
  assert.equal(perAccountMax, 1, "one account's workspaces never at once");
});

test("a full pass moves a file past 8 MiB only after the lanes, alone (9 Dec 2026, Codex)", async () => {
  const big = "x".repeat(9 * 1024 * 1024);
  for (const t of ["acme", "beta", "gamma"]) {
    fs.mkdirSync(workspaceDir(t, "w"), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir(t, "w"), "AGENTS.md"), "---\nname: w\n---\n");
    writeWorkspaceFile(t, "w", "memory/n.md", `${t}\n`, { by: "user:a" });
  }
  await flushRevisions();
  // Past the editor's limit: a run's output reaches a workspace this way.
  fs.writeFileSync(path.join(workspaceDir("beta", "w"), "memory/n.md"), big);
  await reconcileWorkspace("beta", "w");
  await flushRevisions();
  const inner = bounded(fsBlobStore(path.join(shared, ".objects")), { backoffMs: 1 });
  const { sha256Hex } = await import("../src/manifest.ts");
  const bigKey = sha256Hex(Buffer.from(big));
  let now = 0;
  let bigActive = false;
  let besideBig = false;
  const slowBlobs: typeof inner = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
    async get(...args: Parameters<typeof inner.get>) {
      const isBig = String(args[0]).includes(bigKey);
      // Both ways (Codex r4): the large read starting beside others, and any
      // read starting while the large one is in flight.
      if (bigActive || (isBig && now > 0)) besideBig = true;
      now++;
      if (isBig) bigActive = true;
      await new Promise((r) => setTimeout(r, 15));
      try {
        return new Response(await new Response(await inner.get(...args)).arrayBuffer()).body!;
      } finally {
        now--;
        if (isBig) bigActive = false;
      }
    },
  });
  setRevisionBackend({ blobs: slowBlobs, revisions: localRevisionStore(path.join(shared, ".revisions")) }, ON);
  on(podB);
  const was = process.env.FOLDRUN_MIRROR_SYNC_LANES;
  process.env.FOLDRUN_MIRROR_SYNC_LANES = "3";
  let r;
  try {
    r = await syncAllFromHeads();
  } finally {
    if (was === undefined) delete process.env.FOLDRUN_MIRROR_SYNC_LANES;
    else process.env.FOLDRUN_MIRROR_SYNC_LANES = was;
  }
  assert.equal(r.failed, 0);
  assert.equal(r.synced, 3, JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(workspaceDir("beta", "w"), "memory/n.md"), "utf8").length, big.length);
  assert.equal(besideBig, false, "the large file was read with nothing else in flight");
});

test("a workspace deferred on a fresh pod leaves no folder behind (Codex r5)", async () => {
  fs.mkdirSync(workspaceDir(T, "bigdesk"), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir(T, "bigdesk"), "AGENTS.md"), "---\nname: bigdesk\n---\n");
  writeWorkspaceFile(T, "bigdesk", "memory/n.md", "small\n", { by: "user:a" });
  await flushRevisions();
  fs.writeFileSync(path.join(workspaceDir(T, "bigdesk"), "memory/n.md"), "y".repeat(9 * 1024 * 1024));
  await reconcileWorkspace(T, "bigdesk");
  await flushRevisions();
  on(podB);
  assert.equal(await syncFromHeads(T, "bigdesk", { smallOnly: true }), "deferred");
  assert.equal(fs.existsSync(workspaceDir(T, "bigdesk")), false, "nothing made before the pass decides to apply");
  assert.equal(headsSeen(T, "bigdesk"), false, "no heads-seen marker for a copy not yet applied (Codex r7)");
  assert.equal(await syncFromHeads(T, "bigdesk"), "synced");
  assert.equal(fs.statSync(path.join(workspaceDir(T, "bigdesk"), "memory/n.md")).size, 9 * 1024 * 1024);
});

test("reusing a moved project's name replaces a stale mirror without adopting old edits", async (t) => {
  const { setMirrorIncarnation } = await import("../src/mirror-base.ts");
  t.after(() => setMirrorIncarnation(() => ""));
  writeWorkspaceFile(T, W, "memory/old.md", "prior project");
  await flushRevisions();
  on(podB);
  await syncFromHeads(T, W);
  fs.writeFileSync(file("memory/old.md"), "stale edit");
  on(podA);
  await dropWorkspaceRevisions(T, W);
  fs.rmSync(workspaceDir(T, W), { recursive: true });
  await syncFromHeads(T, W);
  setMirrorIncarnation(() => "recreated");
  saveWorkspace(T, W, [{ path: "AGENTS.md", content: "---\nname: desk\n---\n" }, { path: "memory/new.md", content: "new project" }]);
  await flushRevisions();
  on(podB);
  assert.equal(await reconcileWorkspace(T, W), null);
  assert.equal(await syncFromHeads(T, W), "synced");
  assert.equal(read("memory/old.md"), null);
  assert.equal(read("memory/new.md"), "new project");
});

test("a sync interrupted by name reuse saves the generation it started downloading", async (t) => {
  const { setMirrorIncarnation } = await import("../src/mirror-base.ts");
  let generation = "old-instance";
  setMirrorIncarnation(() => generation);
  t.after(() => setMirrorIncarnation(() => ""));
  writeWorkspaceFile(T, W, "memory/old.md", "prior project");
  await flushRevisions();

  const inner = fsBlobStore(path.join(shared, ".objects"));
  setRevisionBackend({
    blobs: {
      ...inner,
      async get(key) {
        // The heads have already been selected when this download starts.
        if (key.includes("/blobs/")) generation = "replacement";
        return inner.get(key);
      },
    },
    revisions: localRevisionStore(path.join(shared, ".revisions")),
  }, ON);
  on(podB);
  assert.equal(await syncFromHeads(T, W), "synced");
  assert.equal(generation, "replacement");
  assert.equal(readMirrorBase(T, W)?.projectGeneration, "old-instance");
  fs.writeFileSync(file("memory/old.md"), "stale local edit");
  assert.equal(await reconcileWorkspace(T, W), null);
});
