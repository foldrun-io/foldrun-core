// The sibling directory is private to the platform. Nothing in the deploy
// payload can name it. A rename publishes the complete, fsynced intent.
import fs from "node:fs";
import path from "node:path";
import { syncWorkspaceBundles } from "./okf.ts";
import { syncBundleFor } from "./store.ts";
import { recordRevision, type RevisionFile } from "./history.ts";
import { randomUUID } from "node:crypto";

export interface DeployRevision { tenant: string; scope: string; files: RevisionFile[]; move?: { from: string; to: string }; refreshBundles?: boolean; sourceEntries?: [string, string | null][]; bundleEdits?: { path: string; change: "Creation" | "Update"; at: string }[]; meta: { operationId: string; fromOrganizationGit?: boolean; by: string; id: string; commit: string | null; message?: string; restoredFrom?: string; forceRevision?: boolean } }
interface Intent { revision?: DeployRevision; remove: string[]; prune: string[]; write: string[]; generation: string }
const intentDir = (dir: string) => path.join(path.dirname(dir), ".deploy-" + path.basename(dir));
export const deployPending = (dir: string) => fs.existsSync(intentDir(dir));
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
  if (fs.existsSync(intentDir(dir))) throw new Error("Project deploy in progress. Retry shortly.");
  try { return fs.readFileSync(intentDir(dir) + ".generation", "utf8"); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return ""; throw err; }
}

/** Caller holds the source lock. Every operation can be resumed after the
 * process dies, including a directory becoming a file or a file a directory. */
export function recoverDeploy(dir: string) {
  const journal = intentDir(dir);
  if (!fs.existsSync(journal)) return;
  const intent: Intent = JSON.parse(fs.readFileSync(path.join(journal, "intent"), "utf8"));
  fs.mkdirSync(dir, { recursive: true });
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
    dirty.add(path.dirname(to));
  }
  if (!fs.existsSync(path.join(journal, "removed"))) {
    for (const rel of intent.remove) {
      const file = inside(dir, rel);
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
  for (const [index, rel] of intent.write.entries()) {
    const file = inside(dir, rel);
    const staged = path.join(journal, String(index));
    if (fs.existsSync(staged)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.renameSync(staged, file);
    }
    for (let folder = path.dirname(file); folder !== path.dirname(dir); folder = path.dirname(folder)) dirty.add(folder);
  }
  for (const folder of dirty) if (fs.existsSync(folder)) sync(folder);
  if (intent.revision) {
    const { tenant, scope, files, meta, sourceEntries } = intent.revision;
    if (intent.revision.refreshBundles) syncWorkspaceBundles(dir, { preserveMemory: true });
    for (const edit of intent.revision.bundleEdits ?? []) syncBundleFor(inside(dir, edit.path), edit.change, new Date(edit.at));
    recordRevision(tenant, scope, files, { ...meta, sourceEntries: sourceEntries && new Map(sourceEntries) });
  }
  const stamp = path.join(journal, "stamp");
  fs.writeFileSync(stamp, intent.generation, { flush: true });
  fs.renameSync(stamp, journal + ".generation");
  const done = journal + ".done-" + intent.generation;
  fs.renameSync(journal, done);
  sync(path.dirname(dir));
  fs.rmSync(done, { recursive: true, force: true });
}

export function replaceSource(dir: string, remove: string[], prune: string[], files: Map<string, { bytes: Buffer; executable: boolean; mode?: number }>, revision?: DeployRevision) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const journal = intentDir(dir);
  const temp = fs.mkdtempSync(journal + ".stage-");
  let published = false;
  try {
    const intent: Intent = { remove, prune, write: [...files.keys()], generation: randomUUID(), revision };
    for (const [index, entry] of [...files.values()].entries()) {
      const mode = entry.mode ?? (entry.executable ? 0o755 : 0o644);
      const fd = fs.openSync(path.join(temp, String(index)), "wx", mode);
      try { fs.writeFileSync(fd, entry.bytes); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    fs.writeFileSync(path.join(temp, "intent"), JSON.stringify(intent), { flush: true });
    sync(temp);
    fs.renameSync(temp, journal);
    published = true;
    sync(path.dirname(dir));
    recoverDeploy(dir);
  } finally {
    if (!published) fs.rmSync(temp, { recursive: true, force: true });
  }
}
