// FOL-517: the account shelf (account AGENTS.md + library/) goes from an old
// data folder into object storage, and an agent on a fresh pod is given it.
// Object storage first: the importer writes only to the store (blobs + heads);
// the pod starts with an empty disk and gets the files by syncing from the
// heads, as every pod does since the shared volume was retired (15 Nov 2026).
// Nothing is copied onto the pod by hand: that was the cutover's workaround.
//
//   node --test tests/data-import-loading.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { fsBlobStore, bounded } from "../src/blob-store.ts";
import { localRevisionStore } from "../src/revision-store.ts";
import { runImport, scanSource } from "../src/data-import.ts";
import { setRevisionBackend, resetJournalForTests, syncTenantFromHeads } from "../src/workspace-revisions.ts";
import { setMirrorGate } from "../src/mirror-base.ts";
import { accountDir, workspaceDir } from "../src/store.ts";
import { sharedInstructions, agentClock } from "../src/runner.ts";
import type { Deps } from "../src/publish.ts";
import { buildSource } from "./data-import-fixture.ts";

const ON = { journal: () => true, read: () => true };
let store: string;
let pod: string;
let src: string;
let deps: Deps;

beforeEach(() => {
  store = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-load-store-"));
  pod = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-load-pod-"));
  src = buildSource();
  deps = { blobs: bounded(fsBlobStore(path.join(store, "objects")), { backoffMs: 1 }), revisions: localRevisionStore(path.join(store, "revs")) };
});
afterEach(() => {
  setRevisionBackend(null);
  setMirrorGate(null);
  resetJournalForTests();
  for (const d of [store, pod, src]) fs.rmSync(d, { recursive: true, force: true });
  delete process.env.FOLDRUN_DATA;
});

/** A new pod: an empty data root, a copy of the heads, nothing else. */
async function freshPod(): Promise<string> {
  process.env.FOLDRUN_DATA = pod;
  assert.deepEqual(fs.readdirSync(pod), [], "the pod starts empty");
  setRevisionBackend(deps, ON);
  setMirrorGate(() => true);
  const r = await syncTenantFromHeads("acme");
  assert.equal(r.failed, 0);
  return path.join(workspaceDir("acme", "desk"), "agents", "writer");
}

test("an imported account AGENTS.md reaches an agent on a fresh pod, from the store alone", async () => {
  const report = await runImport(await scanSource({ source: src, tenants: ["acme"] }), { deps });
  assert.ok(report.results.some((r) => r.workspace === "@library" && r.status === "imported"), "the shelf was imported");

  const agentDir = await freshPod();
  // On the pod's disk, brought by the sync from the heads:
  assert.ok(fs.existsSync(path.join(accountDir("acme"), "AGENTS.md")), "the account AGENTS.md is on the pod");
  assert.ok(fs.existsSync(path.join(accountDir("acme"), "library", "agents", "helper", "AGENTS.md")), "so is the library");
  assert.ok(!fs.existsSync(path.join(accountDir("acme"), "secrets.json")), "and nothing the shelf does not own");

  // What the agent is given: the account's prose in its shared context, and its settings.
  const shared = sharedInstructions(agentDir, "acme") ?? "";
  assert.match(shared, /## Everyone in this organization\n\nAcme house rule: answer in plain English\./);
  assert.equal(agentClock(agentDir, "acme", {}).timezone, "Australia/Sydney", "the account's frontmatter is read too");
});

test("control: without the shelf in the store, the same fresh pod gives the agent no account context", async () => {
  // Only the workspace, as the importer did before FOL-517.
  await runImport(await scanSource({ source: src, workspaces: ["acme/desk"] }), { deps });
  assert.equal(await deps.revisions.head({ tenant: "acme", workspace: "@library" }), null);

  const agentDir = await freshPod();
  assert.ok(fs.existsSync(path.join(workspaceDir("acme", "desk"), "agents", "writer", "AGENTS.md")), "the workspace itself did sync");
  assert.ok(!fs.existsSync(path.join(accountDir("acme"), "AGENTS.md")));
  assert.doesNotMatch(sharedInstructions(agentDir, "acme") ?? "", /Everyone in this organization/);
});

test("a rerun of the import is a no-op for the shelf, and an edit to it reaches the pod", async () => {
  await runImport(await scanSource({ source: src, tenants: ["acme"] }), { deps });
  const again = await runImport(await scanSource({ source: src, tenants: ["acme"] }), { deps });
  assert.equal(again.results.find((r) => r.workspace === "@library")!.status, "unchanged");

  fs.writeFileSync(path.join(src, "acme", "AGENTS.md"), "Acme house rule, revised.\n");
  const third = await runImport(await scanSource({ source: src, tenants: ["acme"] }), { deps });
  assert.equal(third.results.find((r) => r.workspace === "@library")!.status, "imported");

  const agentDir = await freshPod();
  assert.match(sharedInstructions(agentDir, "acme") ?? "", /Acme house rule, revised\./);
});

// ---- Codex review of FOL-517

test("account-level conflict copies and a legacy project.md are part of the shelf", async () => {
  fs.writeFileSync(path.join(src, "acme", "AGENTS.conflict-0123456789ab.md"), "a kept conflict copy\n");
  fs.writeFileSync(path.join(src, "beta", "project.md"), "Beta's pre-rename context.\n"); // beta has no AGENTS.md at all
  const scan = await scanSource({ source: src });
  const shelfOf = (t: string) => scan.tenants.find((x) => x.tenant === t)!.workspaces.find((w) => w.workspace === "@library");
  assert.deepEqual(shelfOf("acme")!.files.map((f) => f.path).sort(), ["AGENTS.conflict-0123456789ab.md", "AGENTS.md", "library/agents/helper/AGENTS.md"]);
  assert.deepEqual(shelfOf("beta")!.files.map((f) => f.path), ["project.md"]);
  assert.ok(!scan.tenants.find((x) => x.tenant === "acme")!.unmapped.some((u) => u.path.startsWith("AGENTS")));
});

test("a shelf-named entry of the wrong type is reported, never silently passed over", async () => {
  const gamma = path.join(src, "gamma");
  fs.mkdirSync(path.join(gamma, "AGENTS.md"));
  fs.writeFileSync(path.join(gamma, "library"), "a file, not a folder\n");
  const scan = await scanSource({ source: src, tenants: ["gamma"] });
  const shelf = scan.tenants[0].workspaces.find((w) => w.workspace === "@library")!;
  assert.deepEqual(shelf.files, []);
  assert.deepEqual(shelf.unmapped.map((u) => u.path).sort(), ["AGENTS.md", "library"]);
});

test("--mirror never deletes under a library/ the scan could not look inside (it became a link)", async () => {
  await runImport(await scanSource({ source: src, tenants: ["acme"] }), { deps });
  const lib = path.join(src, "acme", "library");
  fs.rmSync(lib, { recursive: true });
  fs.symlinkSync("/etc", lib);
  const scan = await scanSource({ source: src, tenants: ["acme"] });
  assert.ok(scan.tenants[0].workspaces.find((w) => w.workspace === "@library")!.unmapped.some((u) => u.path === "library" && /symbolic link/.test(u.reason)));
  await runImport(scan, { deps, mirror: true, force: true });
  const { headsOf, manifestsAt } = await import("../src/publish.ts");
  const files = (await manifestsAt(deps, "acme", await headsOf(deps, { tenant: "acme", workspace: "@library" }))).authored.files;
  assert.ok(files["library/agents/helper/AGENTS.md"], "the stored library is still there");
  const { verifyImport } = await import("../src/data-import.ts");
  const v = await verifyImport(scan, { deps });
  assert.equal(v.workspaces.find((w) => w.workspace === "@library")!.pass, false, "and verify says the folder and the store differ");
});

test("when the shelf's heads are gone, the pod removes every root file it held, project.md included", async () => {
  fs.writeFileSync(path.join(src, "acme", "project.md"), "Old context.\n");
  await runImport(await scanSource({ source: src, tenants: ["acme"] }), { deps });
  const agentDir = await freshPod();
  assert.ok(fs.existsSync(path.join(accountDir("acme"), "project.md")));
  await deps.revisions.drop({ tenant: "acme", workspace: "@library" });
  const { syncFromHeads } = await import("../src/workspace-revisions.ts");
  assert.equal(await syncFromHeads("acme", "@library"), "removed");
  for (const n of ["AGENTS.md", "project.md", "library"]) assert.ok(!fs.existsSync(path.join(accountDir("acme"), n)), `${n} is gone`);
  assert.ok(fs.existsSync(path.join(workspaceDir("acme", "desk"), "AGENTS.md")), "the workspaces under the account are untouched");
  assert.doesNotMatch(sharedInstructions(agentDir, "acme") ?? "", /Everyone in this organization/);
});

test("a child the scan cannot stat is reported unreadable, and --mirror keeps what is stored under it", { skip: process.getuid?.() === 0 ? "root can read anything" : false }, async () => {
  await runImport(await scanSource({ source: src, tenants: ["acme"] }), { deps });
  const agents = path.join(src, "acme", "library", "agents");
  fs.chmodSync(agents, 0o444); // lists, cannot be searched: lstat of a child fails with EACCES
  try {
    const scan = await scanSource({ source: src, tenants: ["acme"] });
    const shelf = scan.tenants[0].workspaces.find((w) => w.workspace === "@library")!;
    assert.ok(shelf.unmapped.some((u) => u.path === "library/agents/helper" && /unreadable \(EACCES\)/.test(u.reason)), JSON.stringify(shelf.unmapped));
    await runImport(scan, { deps, mirror: true, force: true });
    const { headsOf, manifestsAt } = await import("../src/publish.ts");
    const files = (await manifestsAt(deps, "acme", await headsOf(deps, { tenant: "acme", workspace: "@library" }))).authored.files;
    assert.ok(files["library/agents/helper/AGENTS.md"], "not deleted");
  } finally {
    fs.chmodSync(agents, 0o755);
  }
});

test("a folder on the pod named like a root file does not stall the shelf's removal", async () => {
  await runImport(await scanSource({ source: src, tenants: ["acme"] }), { deps });
  await freshPod();
  fs.mkdirSync(path.join(accountDir("acme"), "project.md"));
  await deps.revisions.drop({ tenant: "acme", workspace: "@library" });
  const { syncFromHeads } = await import("../src/workspace-revisions.ts");
  assert.equal(await syncFromHeads("acme", "@library"), "removed");
  assert.ok(!fs.existsSync(path.join(accountDir("acme"), "AGENTS.md")));
  assert.ok(!fs.existsSync(path.join(accountDir("acme"), "library")));
});
