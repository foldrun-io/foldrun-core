// The journal directory is private to the platform. Nothing in the deploy
// payload can name it. A rename publishes the complete, fsynced intent.
import { applyFlowMoves, withFlowRenameLocks, withRenameFence, type FlowMove } from "./flow-moves.ts";
import { workspaceDir } from "./places.ts";
import fs from "node:fs";
import path from "node:path";
import { syncBundleFor, syncWorkspaceBundles } from "./okf.ts";
import { recordRevision, revisionFileChanged, type RevisionFile } from "./history.ts";
import { stageDeployEvent, type DeployNotice } from "./deploy-events.ts";
import { readPlain } from "./safe-open.ts";
import { dataRoot } from "./paths.ts";
import { createHash, randomUUID } from "node:crypto";

export class SourceWriteAborted extends Error {}

export interface DeployRevision { flowMoves?: FlowMove[]; database?: boolean; related?: {scope: string; files: RevisionFile[]}[]; notice?: DeployNotice; rollbackWrites?: boolean; reviewed?: (string | null)[]; /** What a file to remove held when that was decided, by its path in `remove`, and its path in `files`: one that holds something else by now stays, and no revision says it went. */ reviewedRemovals?: Record<string, { hash: string; file: string }>; tenant: string; scope: string; files: RevisionFile[]; move?: { from: string; to: string }; refreshBundles?: boolean; sourceEntries?: [string, string | null][]; bundleEdits?: { path: string; change: "Creation" | "Update"; at: string }[]; meta: { operationId: string; fromOrganizationGit?: boolean; by: string; id: string; commit: string | null; message?: string; restoredFrom?: string; forceRevision?: boolean } }
interface Intent { revision?: DeployRevision; createdDirectories?: string[]; preserve?: string[]; remove: string[]; prune: string[]; write: string[]; generation: string }
const legacyDir = (dir: string) => path.join(path.dirname(dir), ".deploy-" + path.basename(dir));
function intentDir(dir: string) {
  const parent = path.relative(dataRoot(), path.dirname(dir));
  const key = createHash("sha256").update(parent).digest("hex");
  return path.join(dataRoot(), ".deploy-journals", key, ".deploy-" + path.basename(dir));
}
export const deployPending = (dir: string) => fs.existsSync(intentDir(dir)) || fs.existsSync(legacyDir(dir));
function sync(dir: string) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function inside(dir: string, rel: string) {
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep).some(s => !s || s === "." || s === "..")) throw new Error("Invalid deploy intent");
  let parent = dir;
  for (const part of rel.split(path.sep).slice(0, -1)) {
    parent = path.join(parent, part);
    const st = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw new Error("Deploy path has a non-directory parent");
  }
  return path.join(dir, rel);
}

/** Read before and after capturing run inputs. A changed generation or a
 * published intent means the capture overlapped a swap and must be retried. */
export function deployGeneration(dir: string) {
  if (deployPending(dir)) throw new Error("Project deploy in progress. Retry shortly.");
  const stamp = intentDir(dir) + ".generation";
  try { return fs.readFileSync(fs.existsSync(stamp) ? stamp : legacyDir(dir) + ".generation", "utf8"); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return ""; throw err; }
}

function retireJournal(journal: string, intent: Intent) {
  const done = journal + ".done-" + intent.generation;
  fs.renameSync(journal, done);
  sync(path.dirname(journal));
  fs.rmSync(done, { recursive: true, force: true });
}

// Package merges only install files. Preserve old inodes until every rename
// succeeds, so a refused write can undo just the installed prefix.
function undoWrites(dir: string, journal: string, intent: Intent) {
  for (const [index, rel] of intent.write.entries()) {
    if (fs.existsSync(path.join(journal, String(index)))) continue;
    const file = inside(dir, rel);
    const backup = path.join(journal, "before-" + index);
    if (intent.revision?.reviewed) {
      const installed = fs.statSync(path.join(journal, "installed-" + index));
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!current || current.dev !== installed.dev || current.ino !== installed.ino) continue;
      const after = intent.revision.files[index];
      if (!readPlain(file).equals(Buffer.from(after.after!, after.enc))) continue;
    }
    if (fs.existsSync(backup)) fs.renameSync(backup, file);
    else if (fs.existsSync(path.join(journal, "new-" + index))) fs.rmSync(file, { force: true });
    if (fs.existsSync(path.dirname(file))) sync(path.dirname(file));
  }
  for (const rel of intent.createdDirectories ?? []) {
    const folder = inside(dir, rel);
    try { fs.rmdirSync(folder); sync(path.dirname(folder)); }
    catch (err) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
  }
  retireJournal(journal, intent);
}

/** Caller holds the source lock. Every operation can be resumed after the
 * process dies, including a directory becoming a file or a file a directory. */
export function recoverDeploy(dir: string) {
  const journal = intentDir(dir);
  const legacy = legacyDir(dir);
  if (fs.existsSync(legacy) || fs.existsSync(legacy + ".generation")) {
    fs.mkdirSync(path.dirname(journal), { recursive: true, mode: 0o700 });
    if (fs.existsSync(legacy + ".generation")) fs.renameSync(legacy + ".generation", journal + ".generation");
    if (fs.existsSync(legacy)) fs.renameSync(legacy, journal);
    sync(path.dirname(journal));
    sync(path.dirname(legacy));
  }
  if (!fs.existsSync(journal)) return;
  const intent: Intent = JSON.parse(fs.readFileSync(path.join(journal, "intent"), "utf8"));
  const apply = () => applyIntent(dir, journal, intent);
  if (intent.revision?.flowMoves?.length) withRenameFence(intent.revision.tenant, intent.revision.scope, apply); else apply();
}

function applyIntent(dir: string, journal: string, intent: Intent) {
  if (fs.mkdirSync(dir, { recursive: true })) sync(path.dirname(dir));
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Project must be a directory");
  const dirty = new Set<string>([dir]);
  if (intent.revision?.move) {
    const from = inside(dir, intent.revision.move.from);
    const to = inside(dir, intent.revision.move.to);
    if (fs.lstatSync(from, { throwIfNoEntry: false })) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
    } else if (!fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error("Missing source rename");
    dirty.add(path.dirname(from));
    for (let parent = path.dirname(to); parent !== path.dirname(dir); parent = path.dirname(parent)) dirty.add(parent);
  }
  if (!fs.existsSync(path.join(journal, "removed"))) {
    for (const rel of intent.remove) {
      const file = inside(dir, rel);
      const was = intent.revision?.reviewedRemovals?.[rel];
      const st = was && fs.lstatSync(file, { throwIfNoEntry: false });
      if (was && st && (!st.isFile() || createHash("sha256").update(readPlain(file)).digest("hex") !== was.hash)) continue;
      fs.rmSync(file, { force: true });
      dirty.add(path.dirname(file));
    }
    for (const rel of intent.prune) {
      const folder = inside(dir, rel);
      try { fs.rmdirSync(folder); dirty.add(path.dirname(folder)); }
      catch (err) { if (!["ENOTEMPTY", "ENOENT", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err; }
    }
    for (const folder of dirty) if (fs.existsSync(folder)) sync(folder);
    fs.writeFileSync(path.join(journal, "removed"), "", { flush: true });
    sync(journal);
  }
  const rollback = path.join(journal, "rollback");
  if (fs.existsSync(rollback)) {
    undoWrites(dir, journal, intent);
    return;
  }
  try {
    for (const [index, rel] of intent.write.entries()) {
      const file = inside(dir, rel);
      const staged = path.join(journal, String(index));
      if (fs.existsSync(staged)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const expected = intent.revision?.reviewed?.[index];
        if (expected === null) {
          // Exclusive creation, including a restart after link but before unlink.
          const existing = fs.lstatSync(file, { throwIfNoEntry: false });
          const pending = fs.statSync(staged);
          if (!existing || existing.dev !== pending.dev || existing.ino !== pending.ino) fs.linkSync(staged, file);
          fs.unlinkSync(staged);
        } else {
          if (expected !== undefined && (!fs.lstatSync(file).isFile() || createHash("sha256").update(readPlain(file)).digest("hex") !== expected)) {
            throw new Error(rel + " changed since review");
          }
          fs.renameSync(staged, file);
        }
      }
      for (let folder = path.dirname(file); folder !== path.dirname(dir); folder = path.dirname(folder)) dirty.add(folder);
    }
  } catch (cause) {
    if (!intent.revision?.rollbackWrites) throw cause;
    fs.writeFileSync(rollback, "", { flush: true });
    sync(journal);
    undoWrites(dir, journal, intent);
    throw new SourceWriteAborted("Package writes rolled back", { cause });
  }
  for (const rel of intent.preserve ?? []) {
    const file = inside(dir, rel);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !st.isFile()) {
      if (st.isDirectory()) throw new Error("Preserved file became a directory");
      fs.unlinkSync(file);
      dirty.add(path.dirname(file));
    }
  }
  for (const folder of dirty) if (fs.existsSync(folder)) sync(folder);
  if (intent.revision) {
    const { tenant, scope, meta, sourceEntries } = intent.revision;
    const stayed = new Set(Object.entries(intent.revision.reviewedRemovals ?? {}).filter(([rel]) => fs.lstatSync(inside(dir, rel), { throwIfNoEntry: false })).map(([, r]) => r.file));
    const files = intent.revision.files.filter((f) => !stayed.has(f.path));
    if (intent.revision.flowMoves?.length)
      applyFlowMoves(tenant, scope, intent.revision.flowMoves, !!intent.revision.database);
    if (intent.revision.refreshBundles) syncWorkspaceBundles(dir, { preserveMemory: true });
    for (const edit of intent.revision.bundleEdits ?? []) syncBundleFor(inside(dir, edit.path), edit.change, new Date(edit.at));
    if (intent.revision.notice) {
      const unchanged = !meta.forceRevision && !files.some(revisionFileChanged);
      stageDeployEvent(tenant, scope, meta.operationId, intent.revision.notice, unchanged);
    }
    for (const related of intent.revision.related ?? []) {
      recordRevision(tenant, related.scope, related.files, {...meta, operationId: meta.operationId + "-" + related.scope});
    }
    recordRevision(tenant, scope, files, { ...meta, sourceEntries: sourceEntries && new Map(sourceEntries) });
  }
  const stamp = path.join(journal, "stamp");
  fs.writeFileSync(stamp, intent.generation, { flush: true });
  fs.renameSync(stamp, journal + ".generation");
  retireJournal(journal, intent);
}

// The scheduler reads the pointer under its lock before taking a snapshot.
// Publish it before the project intent so even a crash before notification
// invalidates catalogues on all workers sharing the source volume.
const schedulerStamp = () => path.join(dataRoot(), ".deploy-journals", "flow-change");
export function pendingFlowRename(dir: string): boolean {
  try {
    const intent: Intent = JSON.parse(fs.readFileSync(path.join(intentDir(dir), "intent"), "utf8"));
    return !!intent.revision?.flowMoves?.length;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

function schedulerChange() {
  let raw: string;
  try { raw = fs.readFileSync(schedulerStamp(), "utf8"); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
  const [tenant, workspace] = JSON.parse(raw) as [string, string, string];
  return {raw, tenant, workspace, dir: workspaceDir(tenant, workspace)};
}

export async function recoverSchedulerChange(): Promise<string> {
  const change = schedulerChange();
  if (!change) return "";
  if (pendingFlowRename(change.dir)) {
    await withFlowRenameLocks(change.tenant, change.workspace, async () => recoverDeploy(change.dir));
  }
  return change.raw;
}

export function replaceSource(dir: string, remove: string[], prune: string[], files: Map<string, { bytes: Buffer; executable: boolean; mode?: number }>, revision?: DeployRevision, preserve?: string[]) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const journal = intentDir(dir);
  fs.mkdirSync(path.dirname(journal), { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(journal + ".stage-");
  let published = false;
  try {
    const intent: Intent = { remove, prune, preserve, write: [...files.keys()], generation: revision?.flowMoves?.length ? revision.meta.operationId : randomUUID(), revision };
    for (const [index, entry] of [...files.values()].entries()) {
      const mode = entry.mode ?? (entry.executable ? 0o755 : 0o644);
      const fd = fs.openSync(path.join(temp, String(index)), "wx", mode);
      try { fs.writeFileSync(fd, entry.bytes); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    if (revision?.rollbackWrites) {
      const absent = new Set<string>();
      for (const [index, rel] of intent.write.entries()) {
        const file = inside(dir, rel);
        if (revision.reviewed) fs.linkSync(path.join(temp, String(index)), path.join(temp, "installed-" + index));
        if (fs.existsSync(file)) fs.linkSync(file, path.join(temp, "before-" + index));
        else {
          fs.writeFileSync(path.join(temp, "new-" + index), "");
          for (let parent = path.dirname(file); parent !== dir && !fs.existsSync(parent); parent = path.dirname(parent)) {
            absent.add(path.relative(dir, parent));
          }
        }
      }
      intent.createdDirectories = [...absent].sort((a, b) => b.length - a.length);
    }
    fs.writeFileSync(path.join(temp, "intent"), JSON.stringify(intent), { flush: true });
    sync(temp);
    if (revision?.flowMoves?.length) {
      const previous = schedulerChange();
      if (previous && pendingFlowRename(previous.dir)) recoverDeploy(previous.dir);
      const stamp = schedulerStamp();
      const stage = path.join(temp, "flow-change");
      fs.writeFileSync(stage, JSON.stringify([revision.tenant, revision.scope, intent.generation]), {flush: true});
      fs.renameSync(stage, stamp);
      sync(path.dirname(stamp));
    }
    fs.renameSync(temp, journal);
    published = true;
    sync(path.dirname(journal));
    recoverDeploy(dir);
  } catch (cause) {
    if (!published && revision?.rollbackWrites) throw new SourceWriteAborted("Package staging failed", { cause });
    throw cause;
  } finally {
    if (!published) fs.rmSync(temp, { recursive: true, force: true });
  }
}
