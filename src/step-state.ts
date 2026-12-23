// What a step was handed and started from, kept beside its run (FOL-126 phase 7).
//
// Small records, all platform-owned and never staged into a sandbox:
//   handed-in  the hash of every file a driver put in the pod (copy-back diff)
//   base       the revisions the stage-in started from (RunBase)
//   secrets    hashes of credentials used across attempts
//   storage    the latest materialized hashes and drive token. Only the
//              matching local marker allows recovery before materialization.
//
// With a database and `runs.step_state_store` on they are rows (records port,
// table run_step_state), deleted with the run, the workspace and the account.
// Otherwise they are files under runs/<id>/, as before. Reads look at rows
// first whatever the switch says, then at the file, so turning it off — or on —
// mid-run loses nothing; a write with the switch off removes the key's row
// first, so the file written is the one read. A row that cannot be read is an error, not "none":
// "none" means "start again from scratch", and that is not what a database
// that is down means.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { records } from "./records.ts";

export type StepStateKind = "handed-in" | "base" | "storage" | "test-writes" | "secrets";

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const okIds = (runId: string, ref: string) => SAFE.test(runId) && (ref === "" || SAFE.test(ref));

/** The rows' port for this run, or null: it is files (no database, the workspace
 *  not moved yet, no tenant known). */
function port(tenant: string | undefined, workspace: string) {
  if (!tenant) return null;
  const p = records(tenant, workspace);
  return p?.async?.stepGet ? p : null;
}

/** Stored as a row? False: the caller writes the file. */
export async function putStepState(tenant: string | undefined, workspace: string, runId: string, kind: StepStateKind, ref: string, data: unknown): Promise<boolean> {
  const p = port(tenant, workspace);
  if (!p || !tenant || !p.async?.stepPut || !okIds(runId, ref)) return false;
  if (!safeOn(p)) {
    // Switched off with a row already there: reads look at rows first, so
    // the old row would shadow the file the caller is about to write (a
    // resumed run's storage baseline is rewritten each time — review, 12 Nov
    // 2026). The row goes; a failure here is an error, not a quiet stale read.
    await p.async.stepDrop?.(tenant, workspace, runId, kind, ref);
    return false;
  }
  await p.async.stepPut(tenant, workspace, runId, kind, ref, data);
  return true;
}
const safeOn = (p: { stepStateOn?(): boolean }): boolean => {
  try {
    return p.stepStateOn?.() === true;
  } catch {
    return false;
  }
};

/** The row, or undefined (look at the file). */
export async function getStepState(tenant: string | undefined, workspace: string, runId: string, kind: StepStateKind, ref: string): Promise<unknown | undefined> {
  const p = port(tenant, workspace);
  if (!p || !tenant || !p.async?.stepGet || !okIds(runId, ref)) return undefined;
  return p.async.stepGet(tenant, workspace, runId, kind, ref);
}

/** Forget rows (a step's copy-out is done). Files are the caller's. */
export async function dropStepState(tenant: string | undefined, workspace: string, runId: string, kind: StepStateKind, ref: string | null): Promise<void> {
  const p = port(tenant, workspace);
  if (!p || !tenant || !p.async?.stepDrop || !okIds(runId, ref ?? "")) return;
  await p.async.stepDrop(tenant, workspace, runId, kind, ref);
}

// ------------------------------------------------------------ storage baseline

const baselineFile = (workspaceRoot: string, runId: string): string => path.join(workspaceRoot, "runs", runId, "storage-baseline.json");

const driveMarker = (root: string, runId: string) => path.join(root, "runs", runId, "storage-drive");

export function clearStorageRecovery(root: string, runId: string): void {
  fs.rmSync(driveMarker(root, runId), { force: true });
}

/** The runs with files in storage/ on this disk that may not be saved yet. */
export function storageRunsHere(root: string): string[] {
  let ids: string[];
  try {
    ids = fs.readdirSync(path.join(root, "runs"));
  } catch {
    return [];
  }
  return ids.filter((id) => fs.existsSync(driveMarker(root, id)));
}

/** What a run's drive was handed: stored versions, and other runs' unsaved
 *  edits it found on disk (storage.ts, MaterializeOptions). */
export interface DriveFiles {
  hashes: Record<string, string>;
  kept?: Record<string, string>;
}

export async function readStorageBaseline(workspaceRoot: string, tenant: string | undefined, workspace: string, runId: string, mode: "harvest" | "recovery" = "harvest"): Promise<Record<string, string> | undefined> {
  return (await readDriveFiles(workspaceRoot, tenant, workspace, runId, mode))?.hashes;
}

const isMap = (v: unknown): v is Record<string, string> => !!v && typeof v === "object" && !Array.isArray(v);

/** Legacy hash maps still protect conditional writes, but prove no disk ownership. */
export async function readDriveFiles(workspaceRoot: string, tenant: string | undefined, workspace: string, runId: string, mode: "harvest" | "recovery" = "harvest"): Promise<DriveFiles | undefined> {
  let data = await getStepState(tenant, workspace, runId, "storage", "");
  if (data == null) {
    try {
      data = JSON.parse(fs.readFileSync(baselineFile(workspaceRoot, runId), "utf8"));
    } catch {
      return undefined;
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  if ("hashes" in data && data.hashes && typeof data.hashes === "object" && !Array.isArray(data.hashes)) {
    if (mode === "recovery") {
      if (!("token" in data) || typeof data.token !== "string" || !data.token) return undefined;
      try {
        if (fs.readFileSync(driveMarker(workspaceRoot, runId), "utf8") !== data.token) return undefined;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        return undefined;
      }
    }
    return { hashes: data.hashes as Record<string, string>, ...("kept" in data && isMap(data.kept) ? { kept: data.kept } : {}) };
  }
  return mode === "recovery" ? undefined : { hashes: data as Record<string, string> };
}

export async function writeStorageBaseline(workspaceRoot: string, tenant: string | undefined, workspace: string, runId: string, hashes: Record<string, string>, kept: Record<string, string> = {}): Promise<void> {
  const baseline = { token: randomUUID(), hashes, ...(Object.keys(kept).length ? { kept } : {}) };
  const file = baselineFile(workspaceRoot, runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!await putStepState(tenant, workspace, runId, "storage", "", baseline)) {
    fs.writeFileSync(file, JSON.stringify(baseline));
  }
  // Never replicate this marker through the records port.
  fs.writeFileSync(driveMarker(workspaceRoot, runId), baseline.token);
}

// Keep these out of the run record served to viewers. An empty list proves
// a secretless attempt, while missing history cannot clear a protective mark.
const secretFile = (root: string, id: string) => path.join(root, "runs", id, "secret-hashes.json");

export async function readSecretHashes(root: string, tenant: string, workspace: string, id: string): Promise<string[] | undefined> {
  let data = await getStepState(tenant, workspace, id, "secrets", "");
  if (data === undefined) {
    try {
      data = JSON.parse(fs.readFileSync(secretFile(root, id), "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }
  if (!Array.isArray(data) || !data.every(h => typeof h === "string")) throw new Error("Invalid run secret hashes");
  return data;
}

export async function writeSecretHashes(root: string, tenant: string, workspace: string, id: string, hashes: string[]) {
  if (await putStepState(tenant, workspace, id, "secrets", "", hashes)) return;
  const file = secretFile(root, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(hashes));
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
