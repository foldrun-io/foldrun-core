// Workspaces as revisions, first slice (FOL-126 phase 3): every write path
// (they all end in history.recordRevision) is committed through the publish
// protocol; reads and history come back from revisions in history.ts's shapes.
//
//   node --test tests/workspace-revisions.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeWorkspaceFile, deleteWorkspacePath, workspaceDir } from "../src/store.ts";
import { renameWorkspaceFile } from "../src/source-rename.ts";
import { fsBlobStore, bounded } from "../src/blob-store.ts";
import { localRevisionStore, type RevisionStore } from "../src/revision-store.ts";
import {
  setRevisionBackend, resetJournalForTests, setBlobCache, flushRevisions, pendingRevisions, readAtHead, listRevisionSummaries, readRevisionDetail,
  recordStepOutputs, snapshotFiles, restoreRevision, reconcileWorkspace, needsReconcile, readWorkspaceFileSentVia, readWorkspaceFileVia, type BlobCache,
} from "../src/workspace-revisions.ts";
import { headsOf, manifestsAt, type Deps } from "../src/publish.ts";
import { MODE_EXEC } from "../src/manifest.ts";
import { restoreSnapshot } from "../src/history.ts";

const T = "acme";
const W = "desk";
let root: string;
let deps: Deps;

const ON = { journal: () => true, read: () => true };
const AGENT = (name: string) => `---\nname: ${name}\n---\n${name} body\n`;
const text = async (rel: string) => (await readAtHead(T, W, rel))?.toString("utf8") ?? null;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-wsrev-"));
  process.env.FOLDRUN_DATA = root;
  fs.mkdirSync(path.join(workspaceDir(T, W), "agents", "writer"), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir(T, W), "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(workspaceDir(T, W), "agents", "writer", "AGENTS.md"), AGENT("writer"));
  deps = { blobs: bounded(fsBlobStore(path.join(root, ".objects")), { backoffMs: 1 }), revisions: localRevisionStore(path.join(root, ".revisions")) };
});
afterEach(() => {
  setRevisionBackend(null);
  setBlobCache(null);
  resetJournalForTests();
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});

test("with no backend nothing is journalled: a laptop and the CLI are untouched", async () => {
  writeWorkspaceFile(T, W, "agents/writer/AGENTS.md", AGENT("writer2"), { by: "user:a" });
  assert.equal(pendingRevisions(), 0);
  assert.deepEqual(await listRevisionSummaries(T, W), []);
  assert.equal(await readAtHead(T, W, "AGENTS.md"), null);
  assert.equal(fs.existsSync(path.join(root, ".revisions")), false);
});

test("the first write commits the whole tree as the baseline; later writes are one revision each, and reads resolve head → manifest → blob", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "agents/writer/AGENTS.md", AGENT("writer2"), { by: "user:a", message: "rename" });
  assert.equal((await flushRevisions({ tenant: T, workspace: W })).pending, 0);
  const first = await listRevisionSummaries(T, W);
  assert.equal(first.length, 1);
  assert.deepEqual(first[0].paths, ["AGENTS.md", "agents/writer/AGENTS.md"], "the whole tree, with this change in it");
  assert.equal(first[0].by, "user:a");
  assert.equal(await text("agents/writer/AGENTS.md"), AGENT("writer2"));

  writeWorkspaceFile(T, W, "flows/publish.md", "---\nname: publish\ntrigger: manual\nsteps:\n  - agent: writer\n---\n", { by: "user:b", message: "add flow" });
  await flushRevisions();
  const list = await listRevisionSummaries(T, W);
  assert.deepEqual(list.map((r) => r.message), ["add flow", "rename"]);
  assert.deepEqual(list[0].paths, ["flows/publish.md"]);
  assert.equal(await text("AGENTS.md"), "---\nname: desk\n---\n", "an untouched file is still there");
  assert.equal(await readAtHead(T, W, "agents/none.md"), null);
  assert.equal(await readAtHead(T, W, "runs/x.json"), null, "a path on neither side is not a workspace file");
});

test("every writer is journalled: save, delete and rename, in order", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a" });
  writeWorkspaceFile(T, W, "memory/notes.md", "two\n", { by: "assistant" });
  renameWorkspaceFile(T, W, "memory/notes.md", "memory/old.md", { by: "user:a" });
  deleteWorkspacePath(T, W, "memory/old.md", { by: "user:a" });
  await flushRevisions();
  const list = await listRevisionSummaries(T, W);
  assert.equal(list.length, 4);
  assert.deepEqual(list[0].paths, ["memory/old.md"]);
  assert.doesNotMatch(fs.readFileSync(path.join(workspaceDir(T, W), "memory/index.md"), "utf8"), /old\.md/);
  assert.deepEqual(list.map((r) => r.by).reverse(), ["user:a", "assistant", "user:a", "user:a"]);
  assert.equal(await text("memory/notes.md"), null);
  assert.equal(await text("memory/old.md"), null);
});

test("a revision's detail and snapshot come back in history.ts's shapes", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a", message: "first" });
  await flushRevisions();
  writeWorkspaceFile(T, W, "memory/notes.md", "two\n", { by: "user:a", message: "second" });
  await flushRevisions();
  const [second, first] = await listRevisionSummaries(T, W);
  const d = (await readRevisionDetail(T, W, second.id))!;
  assert.deepEqual(d.files, [{ path: "memory/notes.md", before: "one\n", after: "two\n" }]);
  assert.equal(d.commit, null);
  assert.deepEqual((await readRevisionDetail(T, W, second.id, "AGENTS.md"))!.files, []);
  const snap = (await snapshotFiles(T, W, first.id))!;
  assert.equal(snap.find((f) => f.path === "memory/notes.md")!.content, "one\n");
  assert.ok(snap.some((f) => f.path === "AGENTS.md"));
  assert.equal(await readRevisionDetail(T, W, "rev_nope"), null);
  assert.deepEqual((await listRevisionSummaries(T, W, { forPath: "memory/notes.md" })).map((r) => r.id), [second.id, first.id]);
  assert.deepEqual((await listRevisionSummaries(T, W, { forPath: "agents/writer/AGENTS.md" })).map((r) => r.id), [first.id], "only the baseline touched it");
});

test("restore is a NEW revision pointing at old blobs; history is kept; the folder write that follows is a no-op", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a" });
  await flushRevisions();
  const [first] = await listRevisionSummaries(T, W);
  writeWorkspaceFile(T, W, "memory/notes.md", "two\n", { by: "user:a" });
  await flushRevisions();
  const res = (await restoreRevision(T, W, first.id, { by: "user:a", opId: "restore-test-0001" }))!;
  assert.equal(res.status, "committed");
  assert.equal(res.revision!.restoredFrom, first.id);
  assert.equal(await text("memory/notes.md"), "one\n");
  assert.equal((await listRevisionSummaries(T, W)).length, 3, "restore added a revision; nothing was rewritten");
  // The route then writes the folder; the head already holds that content.
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a", message: "restore" });
  await flushRevisions();
  assert.equal((await listRevisionSummaries(T, W)).length, 3, "no fourth revision for the same content");
  const again = (await restoreRevision(T, W, first.id, { by: "user:a", opId: "restore-test-0001" }))!;
  assert.equal(again.status, "duplicate", "a retry never restores twice");
});

test("state/ moves on its own head: a state write never makes a source revision", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "memory/notes.md", "one\n", { by: "user:a" });
  await flushRevisions();
  fs.mkdirSync(path.join(workspaceDir(T, W), "state"), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir(T, W), "state", "cursor.json"), "{}\n");
  // state/ is not an editable path for people; a run's checkpoint writes it and records it.
  const { recordRevision } = await import("../src/history.ts");
  recordRevision(T, W, [{ path: "state/cursor.json", before: null, after: "{}\n" }], { by: "run:run-1:writer", message: "checkpoint" });
  await flushRevisions();
  const heads = await headsOf(deps, { tenant: T, workspace: W });
  assert.ok(heads.state, "a state head exists");
  assert.equal((await listRevisionSummaries(T, W)).length, 1, "the source history did not grow");
  assert.equal(await text("state/cursor.json"), "{}\n");
});

test("an executable script keeps its mode", async () => {
  setRevisionBackend(deps, ON);
  fs.mkdirSync(path.join(workspaceDir(T, W), "tools", "print"), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir(T, W), "tools", "print", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  const { recordRevision } = await import("../src/history.ts");
  recordRevision(T, W, [{ path: "tools/print/run.sh", before: null, after: "#!/bin/sh\necho hi\n" }], { by: "deploy", message: "script" });
  await flushRevisions();
  const heads = await headsOf(deps, { tenant: T, workspace: W });
  const m = await manifestsAt(deps, T, heads);
  assert.equal(m.authored.files["tools/print/run.sh"].mode, MODE_EXEC);
  assert.notEqual(m.authored.files["AGENTS.md"].mode, MODE_EXEC);
});

test("a revision store that is down loses nothing: changes stay queued in order and commit when it is back", async () => {
  let down = true;
  const inner = deps.revisions;
  const flaky: RevisionStore = new Proxy(inner, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop === "commit" && typeof v === "function") return (...a: unknown[]) => (down ? Promise.reject(new Error("database down")) : (v as Function).apply(target, a));
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  setRevisionBackend({ ...deps, revisions: flaky }, ON);
  writeWorkspaceFile(T, W, "memory/a.md", "a\n", { by: "user:a", message: "a" });
  writeWorkspaceFile(T, W, "memory/b.md", "b\n", { by: "user:a", message: "b" });
  const r = await flushRevisions({ tenant: T, workspace: W });
  assert.equal(r.pending, 2, "both still queued");
  assert.equal(await text("memory/a.md"), null, "nothing was committed");
  down = false;
  assert.equal((await flushRevisions({ tenant: T, workspace: W })).pending, 0);
  // The first commit is the baseline: the folder as it is NOW, which already holds b.
  assert.equal(await text("memory/a.md"), "a\n");
  assert.equal(await text("memory/b.md"), "b\n");
  assert.equal((await listRevisionSummaries(T, W)).length, 1, "b was in the baseline, so its own entry changed nothing");
});

test("a change the manifest refuses is dropped and named, not retried for ever: later changes still commit", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "memory/Notes.md", "upper\n", { by: "user:a", message: "first" });
  await flushRevisions({ tenant: T, workspace: W });
  fs.writeFileSync(path.join(workspaceDir(T, W), "memory", "notes.md"), "lower\n"); // on a case-sensitive disk
  const names = fs.readdirSync(path.join(workspaceDir(T, W), "memory"));
  if (!(names.includes("Notes.md") && names.includes("notes.md"))) return; // a case-insensitive disk cannot hold both
  const { recordRevision } = await import("../src/history.ts");
  recordRevision(T, W, [{ path: "memory/notes.md", before: null, after: "lower\n" }], { by: "user:a", message: "collide" });
  const r = await flushRevisions({ tenant: T, workspace: W });
  assert.equal(r.pending, 0, "the queue is not stuck behind it");
  // The repair that follows records one of the two names (the folder's first)
  // and is not stopped by the other (until 13 Nov 2026 it was, for good).
  assert.equal(await text("memory/Notes.md"), "upper\n");
  assert.equal(await text("memory/notes.md"), null);
  assert.equal(needsReconcile(T, W), false);
  writeWorkspaceFile(T, W, "memory/fine.md", "ok\n", { by: "user:a", message: "fine" });
  await flushRevisions();
  assert.equal(await text("memory/fine.md"), "ok\n");
});

test("a retried flush never publishes twice", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "memory/a.md", "a\n", { by: "user:a", message: "a" });
  await Promise.all([flushRevisions(), flushRevisions(), flushRevisions()]);
  assert.equal((await listRevisionSummaries(T, W)).length, 1);
});

test("reconcile brings the heads to the folder's content in one revision, and is a no-op when they agree", async () => {
  setRevisionBackend(deps, ON);
  assert.equal(needsReconcile(T, W), false);
  const r1 = (await reconcileWorkspace(T, W, "importer"))!;
  assert.equal(r1.status, "committed");
  assert.equal(await text("agents/writer/AGENTS.md"), AGENT("writer"));
  assert.equal(await reconcileWorkspace(T, W), null, "nothing differs");
  fs.writeFileSync(path.join(workspaceDir(T, W), "agents", "writer", "AGENTS.md"), AGENT("edited outside"));
  fs.rmSync(path.join(workspaceDir(T, W), "AGENTS.md"));
  const r2 = (await reconcileWorkspace(T, W, "importer"))!;
  assert.equal(r2.status, "committed");
  assert.equal(await text("agents/writer/AGENTS.md"), AGENT("edited outside"));
  assert.equal(await text("AGENTS.md"), null, "a file that is gone from the folder is gone from the head");
});

test("reconcile records every file of the folder — binaries, an agent's outputs — keeps them current, and removes what is gone", async () => {
  setRevisionBackend(deps, ON);
  const dir = workspaceDir(T, W);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0x80]);
  fs.mkdirSync(path.join(dir, "agents", "writer", "outputs", ".cache"), { recursive: true });
  fs.writeFileSync(path.join(dir, "agents", "writer", "outputs", "pic.png"), png);
  fs.writeFileSync(path.join(dir, "agents", "writer", "outputs", ".cache", "blob"), Buffer.from([0, 1, 2, 0xff]));
  fs.writeFileSync(path.join(dir, "agents", "writer", "outputs", "page.html"), "<p>hi</p>\n");
  // never content: the engine's own folder, run records, a link
  fs.mkdirSync(path.join(dir, "agents", "writer", ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, "agents", "writer", ".claude", "settings.json"), "{}");
  fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
  fs.symlinkSync(path.join(dir, "AGENTS.md"), path.join(dir, "memory", "link.md"));
  await reconcileWorkspace(T, W);
  const bytes = async (rel: string) => readAtHead(T, W, rel);
  assert.deepEqual(await bytes("agents/writer/outputs/pic.png"), png);
  assert.deepEqual(await bytes("agents/writer/outputs/.cache/blob"), Buffer.from([0, 1, 2, 0xff]));
  assert.equal(await text("agents/writer/outputs/page.html"), "<p>hi</p>\n");
  assert.equal(await bytes("agents/writer/.claude/settings.json"), null);
  assert.equal(await bytes("memory/link.md"), null);
  assert.equal(await reconcileWorkspace(T, W), null, "nothing differs");

  // the binary changes, another goes: the head follows
  const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xfe, 0x01]);
  fs.writeFileSync(path.join(dir, "agents", "writer", "outputs", "pic.png"), png2);
  fs.rmSync(path.join(dir, "agents", "writer", "outputs", ".cache"), { recursive: true });
  const r = (await reconcileWorkspace(T, W))!;
  assert.equal(r.status, "committed");
  assert.deepEqual(await bytes("agents/writer/outputs/pic.png"), png2);
  assert.equal(await bytes("agents/writer/outputs/.cache/blob"), null);

  // history shows what it is; a snapshot (what a restore writes, as text) leaves it out
  const d = (await readRevisionDetail(T, W, r.revision!.id, "agents/writer/outputs/pic.png"))!;
  assert.match(d.files[0].before!, /^\(binary file, 7 bytes/);
  assert.match(d.files[0].after!, /^\(binary file, 6 bytes/);
  const snap = (await snapshotFiles(T, W, r.revision!.id))!;
  assert.equal(snap.some((f) => f.path.endsWith("pic.png")), false);
  assert.ok(snap.some((f) => f.path === "agents/writer/outputs/page.html"));
});

test("a folder that cannot be listed stops the reconcile: its files are not read as deleted", { skip: process.getuid?.() === 0 }, async () => {
  setRevisionBackend(deps, ON);
  const sub = path.join(workspaceDir(T, W), "memory", "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "kept.md"), "kept\n");
  await reconcileWorkspace(T, W);
  fs.chmodSync(sub, 0o000);
  try {
    await assert.rejects(reconcileWorkspace(T, W));
  } finally {
    fs.chmodSync(sub, 0o755);
  }
  assert.equal(await text("memory/sub/kept.md"), "kept\n");
});

test("two names that differ only by case: one is recorded, and the reconcile still commits the rest", { skip: process.platform === "darwin" || process.platform === "win32" }, async () => {
  setRevisionBackend(deps, ON);
  const dir = path.join(workspaceDir(T, W), "memory");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "a.md"), "lower\n");
  await reconcileWorkspace(T, W);
  fs.writeFileSync(path.join(dir, "A.md"), "upper\n");
  fs.writeFileSync(path.join(dir, "other.md"), "other\n");
  await reconcileWorkspace(T, W);
  assert.equal(await text("memory/other.md"), "other\n");
  assert.equal(await text("memory/A.md"), "upper\n");
  assert.equal(await text("memory/a.md"), null);
});

test("a large file goes to the store from disk and reads back whole", async () => {
  setRevisionBackend(deps, ON);
  const big = crypto.randomBytes(9 * 1024 * 1024);
  fs.mkdirSync(path.join(workspaceDir(T, W), "state"), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir(T, W), "state", "big.db"), big);
  await reconcileWorkspace(T, W);
  assert.ok((await readAtHead(T, W, "state/big.db"))!.equals(big));
});

test("the cache seam: a read asks the cache first, fills it on a miss, and a hit never touches the store", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "memory/a.md", "a\n", { by: "user:a" });
  await flushRevisions();
  const seen: string[] = [];
  const mem = new Map<string, Buffer>();
  const cache: BlobCache = {
    async get(_t, sha) { seen.push(`get ${sha.slice(0, 6)}`); return mem.get(sha) ?? null; },
    async put(_t, sha, b) { seen.push(`put ${sha.slice(0, 6)}`); mem.set(sha, b); },
  };
  setBlobCache(cache);
  assert.equal(await text("memory/a.md"), "a\n");
  await new Promise((r) => setImmediate(r));
  assert.ok(seen.some((s) => s.startsWith("put")), "filled on a miss");
  // Break the store: a hit must be served from the cache alone.
  let blobReads = 0;
  setRevisionBackend({ ...deps, blobs: new Proxy(deps.blobs, { get: (t, p, r) => (p === "get" ? (...a: unknown[]) => { blobReads++; return (t.get as Function)(...a); } : Reflect.get(t, p, r)) }) }, ON);
  assert.equal(await text("memory/a.md"), "a\n");
  assert.ok(blobReads <= 1, `only the manifest was read from the store, not the file (${blobReads})`);
});

// ---- a snapshot is all of a revision or nothing (FOL-152) ----

import crypto from "node:crypto";
import { snapshotAt, hasSnapshot, resolveRevision, listRevisions, listRevisionsRestorable } from "../src/history.ts";

/** Remove one file's blob from the object store, as a sweep or a lost object would. */
function loseBlob(content: string): void {
  const sha = crypto.createHash("sha256").update(content).digest("hex");
  const hit = (fs.readdirSync(path.join(root, ".objects"), { recursive: true }) as string[]).find((f) => f.endsWith(sha));
  assert.ok(hit, "the blob was stored");
  fs.rmSync(path.join(root, ".objects", hit!));
}

test("a snapshot reads its files side by side, a few at a time, and answers them in path order", async () => {
  setRevisionBackend(deps, ON);
  const paths = Array.from({ length: 40 }, (_, i) => `knowledge/n${String(i).padStart(2, "0")}.md`);
  for (const [i, p] of paths.entries()) writeWorkspaceFile(T, W, p, `note ${i}\n`, { by: "user:a", message: "notes" });
  await flushRevisions();
  const [rev] = await listRevisionSummaries(T, W);
  let now = 0, most = 0;
  const slow = new Proxy(deps.blobs, { get(target, name) {
    const v = Reflect.get(target, name);
    if (typeof v !== "function") return v;
    if (name !== "get") return v.bind(target);
    return async (...args: unknown[]) => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 5));
      try { return await v.apply(target, args); } finally { now--; }
    };
  } });
  setRevisionBackend({ ...deps, blobs: slow }, ON);
  // The project's own index.md and log.md are there too.
  const files = (await snapshotFiles(T, W, rev.id, "knowledge"))!.filter((f) => /\/n\d\d\.md$/.test(f.path));
  assert.deepEqual(files.map((f) => f.path), paths);
  assert.deepEqual(files.map((f) => f.content), paths.map((_, i) => `note ${i}\n`));
  assert.ok(most > 1 && most <= 8, `${most} reads at once`);
});

test("a revision one of whose blobs is missing has no snapshot: never a tree that silently lacks the file", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "memory/notes.md", "kept only here\n", { by: "user:a", message: "first" });
  await flushRevisions();
  const [rev] = await listRevisionSummaries(T, W);
  assert.ok((await snapshotFiles(T, W, rev.id))!.some((f) => f.path === "memory/notes.md"));
  loseBlob("kept only here\n");
  await assert.rejects(snapshotFiles(T, W, rev.id), /memory\/notes\.md: its content .* is missing/);
  // Through history (what the restore route asks): no snapshot, so the restore
  // refuses, rather than a tree that would delete memory/notes.md.
  assert.equal(await snapshotAt(T, W, rev.id), null);
});

test("the journal stores a skill attachment as the bytes a deploy restores", async () => {
  setRevisionBackend(deps, ON);
  writeWorkspaceFile(T, W, "skills/print/SKILL.md", "---\ndescription: Print it.\n---\n");
  await flushRevisions();
  const file = "skills/print/sample.pdf";
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  writeWorkspaceFile(T, W, file, bytes);
  await flushRevisions();
  assert.deepEqual(await readAtHead(T, W, file), bytes);
  const [latest] = await listRevisionSummaries(T, W);
  assert.equal((await restoreSnapshot(T, W, latest.id))?.trackSkillAssets, true);
  const snapshot = await snapshotFiles(T, W, latest.id);
  assert.deepEqual(snapshot?.find((f) => f.path === file), { path: file, content: bytes.toString("base64"), encoding: "base64" });
  // Distinguish the revision from the folder, then switch reads off.
  fs.writeFileSync(path.join(workspaceDir(T, W), file), "PDF ");
  assert.deepEqual(await readWorkspaceFileSentVia(T, W, file), { content: bytes.toString("base64"), encoding: "base64" });
  await assert.rejects(readWorkspaceFileVia(T, W, file), /not an editable path/);
  setRevisionBackend(deps, { ...ON, read: () => false });
  assert.deepEqual(await readWorkspaceFileSentVia(T, W, file), { content: Buffer.from("PDF ").toString("base64"), encoding: "base64" });
});

test("renaming and deleting a skill attachment preserves bytes in the journal", async () => {
  setRevisionBackend(deps, ON);
  const from = "skills/memory/old.bin";
  const to = "agents/writer/skills/other/new.png";
  const bytes = Buffer.from([0xff, 0, 1]);
  writeWorkspaceFile(T, W, from, bytes);
  await flushRevisions();
  assert.throws(() => renameWorkspaceFile(T, W, from, "flows/other.md"));
  assert.throws(() => renameWorkspaceFile(T, W, from, "skills/other/.hidden/file.png"));
  renameWorkspaceFile(T, W, from, to);
  await flushRevisions();
  assert.deepEqual(await readAtHead(T, W, to), bytes);
  assert.equal(await readAtHead(T, W, from), null);
  deleteWorkspacePath(T, W, to);
  await flushRevisions();
  assert.equal(await readAtHead(T, W, to), null);
  assert.ok(!fs.existsSync(path.join(workspaceDir(T, W), "skills/memory/log.md")));
});

test("reconcile, run and restore carry coverage even before the first attachment", async () => {
  setRevisionBackend(deps, ON);
  const dir = workspaceDir(T, W);
  const source = "tools/web/browse.mjs";
  const content = "const nul = '\0';\n";
  fs.mkdirSync(path.dirname(path.join(dir, source)), { recursive: true });
  fs.writeFileSync(path.join(dir, source), content);
  const repair = (await reconcileWorkspace(T, W))!.revision!;
  const output = "agents/writer/outputs/report.csv";
  const after = Buffer.from("report", "utf16le");
  fs.mkdirSync(path.dirname(path.join(dir, output)), { recursive: true });
  fs.writeFileSync(path.join(dir, output), after);
  recordStepOutputs(T, W, [{ path: output, base: null, after }], { runId: "run-coverage" });
  await flushRevisions();
  const [run] = await listRevisionSummaries(T, W);
  assert.equal(run.by, "run:run-coverage");
  const added = "skills/print/later.png";
  writeWorkspaceFile(T, W, added, Buffer.from([0, 255]));
  await flushRevisions();
  const restored = (await restoreRevision(T, W, repair.id, { by: "test", opId: "restore-coverage" }))!.revision!;
  const { planDeploy } = await import("../src/deploy.ts");
  for (const rev of [repair, run, restored]) {
    const tree = (await restoreSnapshot(T, W, rev.id))!;
    assert.ok(tree.trackSkillAssets);
    assert.deepEqual(tree.files.find((f) => f.path === source), { path: source, content });
    assert.ok(!tree.files.some((f) => f.path === output));
    assert.ok(planDeploy(T, W, tree.files, { keepUntracked: true, trackSkillAssets: tree.trackSkillAssets }).removed.includes(added));
  }
});

for (const stateChange of [false, true]) {
  test(`a clean rescan restores attachment coverage with ${stateChange ? "only state changes" : "no file changes"}`, async () => {
    setRevisionBackend(deps, ON);
    const dir = workspaceDir(T, W);
    const skipped = path.join(dir, "skills/print/cafe\u0301.png");
    fs.mkdirSync(path.dirname(skipped), { recursive: true });
    fs.writeFileSync(skipped, Buffer.from([255, 0]));
    const initial = (await reconcileWorkspace(T, W))!.revision!;
    assert.equal((await restoreSnapshot(T, W, initial.id))?.trackSkillAssets, false);

    fs.unlinkSync(skipped);
    if (stateChange) {
      fs.mkdirSync(path.join(dir, "state"));
      fs.writeFileSync(path.join(dir, "state/cursor.json"), "{}");
    }
    const repair = await reconcileWorkspace(T, W);
    assert.equal(repair?.status, "committed");
    assert.equal((await restoreSnapshot(T, W, repair.revision!.id))?.trackSkillAssets, true);
    assert.equal(await reconcileWorkspace(T, W), null);

    writeWorkspaceFile(T, W, "skills/print/later.md", "later");
    await flushRevisions();
    const [later] = await listRevisionSummaries(T, W);
    assert.notEqual(later.id, repair.revision!.id);
    assert.equal((await restoreSnapshot(T, W, later.id))?.trackSkillAssets, true);
  });
}

for (const baseline of [true, false]) {
  test(`skipped non-NFC attachments survive restore after ${baseline ? "the journal baseline" : "reconciliation of a covered head"} and later edits`, async () => {
    setRevisionBackend(deps, ON);
    const dir = workspaceDir(T, W);
    const rel = "agents/writer/skills/print/cafe\u0301.png";
    const bytes = Buffer.from([255, 0]);
    if (!baseline) {
      const initial = (await reconcileWorkspace(T, W))!.revision!;
      assert.ok((await restoreSnapshot(T, W, initial.id))?.trackSkillAssets);
    }
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), bytes);
    if (baseline) {
      writeWorkspaceFile(T, W, "skills/print/first.md", "first");
      await flushRevisions();
    } else {
      assert.equal((await reconcileWorkspace(T, W))?.status, "committed");
      assert.equal(await reconcileWorkspace(T, W), null);
    }
    writeWorkspaceFile(T, W, "skills/print/later.md", "later");
    await flushRevisions();
    const { deployWorkspace } = await import("../src/deploy.ts");
    const revisions = await listRevisionSummaries(T, W);
    assert.ok(revisions.length >= 2);
    for (const rev of revisions.slice(0, 2)) {
      const tree = (await restoreSnapshot(T, W, rev.id))!;
      assert.equal(tree.trackSkillAssets, false);
      assert.ok(!tree.files.some((f) => f.path === rel));
      const result = deployWorkspace(T, W, tree.files, { keepUntracked: true, trackSkillAssets: tree.trackSkillAssets });
      assert.ok(result.applied, JSON.stringify(result.issues));
      assert.deepEqual(fs.readFileSync(path.join(dir, rel)), bytes);
    }
    await flushRevisions();
  });
}
