// The records a workspace accumulates, behind a seam (FOL-126, phase 2).
//
// Runs, the run index, the trigger log and the storage file index used to be
// files on the data volume. On a hosted install they are rows in Postgres —
// but core has no database, and its callers are synchronous (readRun is called
// from dozens of places). So this is a small SYNCHRONOUS port: the platform
// registers an implementation (foldrun-platform src/records-pg.ts, which asks
// Postgres through a thread so the caller can keep its shape) and every
// function here falls back to the files when none is registered. A laptop, the
// CLI and a self-hosted install with no database never register one, so none
// of them changes by a byte.
//
// What is NOT here: run outputs and captured calls (bytes, phase 5), the
// ledger (platform, its own table), secrets (phase 6), workspace files
// (phase 3, revisions).

import { platform } from "./platform.ts";
import type { RunRecord, RunSummary } from "./store.ts";
import type { TriggerEvent } from "./trigger-log.ts";
import type { FileRecord } from "./storage.ts";

/** The read half of the port without blocking the event loop (FOL-126 phase
 *  3b): the hot reads — one run, a workspace's run list, its live runs — asked
 *  of the database directly. Optional: a port without it is read through its
 *  synchronous twin, so a caller can always ask the async form. The rest of
 *  the port (writes, the trigger log, the full storage list, counts, moves) is
 *  still synchronous: see the phase 3b report for the list. */
export interface RecordsPortAsync {
  /** Only records under the requested Files API folders. Null selects the filesystem index. */
  fileRecordsForIds?(tenant: string, workspace: string, ids: string[], signal: AbortSignal): Promise<FileRecord[] | null>;
  runGet(tenant: string, workspace: string, id: string): Promise<RunRecord | null>;
  runSummaries(tenant: string, workspace: string): Promise<RunSummary[]>;
  runLive(tenant: string, workspace: string): Promise<RunRecord[]>;
  /** The write half, for a caller that is async anyway (FOL-126 phase 4):
   *  the same upsert as the synchronous runPut, honouring the fence of the
   *  lock its async context holds, with the event loop free while it waits.
   *  Optional like the reads: a port without it is written through runPut. */
  runPut?(tenant: string, workspace: string, run: RunRecord, summary: RunSummary, live: boolean): Promise<boolean>;
  /** What a step was handed and started from, per run (FOL-126 phase 7, step
   *  state): small JSON, one row per (run, kind, ref). Optional like the rest;
   *  step-state.ts is the only caller. */
  stepGet?(tenant: string, workspace: string, runId: string, kind: string, ref: string): Promise<unknown | undefined>;
  stepPut?(tenant: string, workspace: string, runId: string, kind: string, ref: string, data: unknown): Promise<void>;
  /** Store `data` under the key only when nothing is there yet, and return
   *  what is stored after: `data` when this call won, else the earlier
   *  value. One winner across processes (a budget gate's one answer,
   *  FOL-669). Optional: without it the claim is a file. */
  /** A run with the stamp it was read at (microseconds of its last write),
   *  in one read — what runPutIf compares (FOL-669). */
  runGetStamped?(tenant: string, workspace: string, id: string): Promise<{ run: RunRecord; stamp: string } | null>;
  /** Opt in only when runPutIf atomically checks both stamp and version,
   *  refuses terminal reopens and advances the stored and caller versions
   *  on success, as runPut does. Older stamp-only ports use runPut. */
  versionedRunPutIf?: true;
  runPutIf?(tenant: string, workspace: string, run: RunRecord, summary: RunSummary, live: boolean, stamp: string): Promise<boolean>;
  stepClaim?(tenant: string, workspace: string, runId: string, kind: string, ref: string, data: unknown): Promise<unknown>;
  /** Every row of one kind for a run (test writes: one row per file). Optional. */
  stepList?(tenant: string, workspace: string, runId: string, kind: string): Promise<{ ref: string; data: unknown }[]>;
  /** `ref` null: every ref of the kind. */
  stepDrop?(tenant: string, workspace: string, runId: string, kind: string, ref: string | null): Promise<void>;
  /** The ids of the runs that have rows of this kind in the workspace. */
  stepRuns?(tenant: string, workspace: string, kind: string): Promise<string[]>;
}

/** Small per-workspace state that used to be files in the workspace's folder
 *  (FOL-126, the last files on the volume): webhook generations and the
 *  delivery log, eval results and their history, grades and grader cursors,
 *  the deployed commit. Two shapes: a DOCUMENT per
 *  (kind, key), and an append-only LOG per kind. Synchronous like the rest of
 *  the port; workspace-docs.ts is the only caller. */
export interface DocsPort {
  get(tenant: string, workspace: string, kind: string, key: string): unknown | undefined;
  put(tenant: string, workspace: string, kind: string, key: string, data: unknown): void;
  /** Shallow-merge `patch` into the document, making it when absent — one statement, so two parts of one call never lose each other. */
  merge(tenant: string, workspace: string, kind: string, key: string, patch: Record<string, unknown>): void;
  /** Move a counter forward atomically: `field` becomes the greater of its
   *  value + 1 and `atLeast`, `patch` is merged in, and the new value comes back. */
  raise(tenant: string, workspace: string, kind: string, key: string, field: string, atLeast: number, patch: Record<string, unknown>): number;
  /** Take the key unless a document younger than `staleMs` holds it. True for the one caller that took it. */
  claim(tenant: string, workspace: string, kind: string, key: string, data: unknown, staleMs: number): boolean;
  /** `key` null: every document of the kind. */
  drop(tenant: string, workspace: string, kind: string, key: string | null): void;
  /** Every document of the kind whose key starts with `prefix`. */
  dropPrefix(tenant: string, workspace: string, kind: string, prefix: string): void;
  list(tenant: string, workspace: string, kind: string): { key: string; data: unknown }[];
  /** Add one entry; `keep` > 0 drops all but the newest `keep`. */
  append(tenant: string, workspace: string, kind: string, data: unknown, keep: number): void;
  /** Newest first. */
  tail(tenant: string, workspace: string, kind: string, limit: number): { id: string; data: unknown }[];
  replace(tenant: string, workspace: string, kind: string, id: string, data: unknown): void;
  prune(tenant: string, workspace: string, kind: string, ids: string[]): void;
}

export interface RecordsPort {
  /** The small per-workspace state (see DocsPort). Optional: a port without
   *  it keeps that state in the workspace's folder. */
  docs?: DocsPort;
  /** The `records.docs_store` setting, read per call: while false, that state
   *  is WRITTEN to the folder as before. It is read from both, so switching
   *  either way mid-flight loses nothing already written. */
  docsOn?(): boolean;
  /** Async reads (see RecordsPortAsync). */
  async?: RecordsPortAsync;
  /** The `runs.step_state_store` setting, read per call: while false, step
   *  state is written to the run's folder as before (it is still READ from
   *  rows first, so switching off mid-run loses nothing). */
  stepStateOn?(): boolean;
  /** The `runs.calls_store` setting, read per call: while false, a captured
   *  call is written to the run's folder as before (captured-calls.ts). */
  callsStoreOn?(): boolean;
  // ---- runs: the whole record, and the row a list reads
  /** Covers both sync and async runPut. Older adapters wrote unconditionally
   *  and returned void, so checking the result alone is too late. */
  versionedRunPut: true;
  /** Compare recordVersion atomically, treating legacy records as version zero.
   *  Advance the caller's version only on success. Never reopen a terminal run.
   *  False means the caller lost the race and must discard its copy. */
  runPut(tenant: string, workspace: string, run: RunRecord, summary: RunSummary, live: boolean): boolean;
  runGet(tenant: string, workspace: string, id: string): RunRecord | null;
  /** True when a row was there. */
  /** `undone`: the run is taken back before it was ever queued (the queue's
   *  own rollback), so whatever was reserved for it is freed, not kept as a
   *  record of a run that existed (FOL-482 request ids). */
  runDelete(tenant: string, workspace: string, id: string, opts?: { undone?: boolean }): boolean;
  /** Every run's row, newest first. */
  runSummaries(tenant: string, workspace: string): RunSummary[];
  /** The live runs, whole, newest first. */
  runLive(tenant: string, workspace: string): RunRecord[];
  runCount(tenant: string, workspace: string): number;
  /** Every workspace's run count in one question (the workspace list asks it once, not once per workspace). */
  runCounts(tenant: string): Record<string, number>;
  /** Every run, whole, newest first. */
  runAll(tenant: string, workspace: string): RunRecord[];
  /** Up to `limit` of one flow's runs, whole, newest first. */
  runRecent(tenant: string, workspace: string, flow: string, limit: number, stableIdentity?: boolean): RunRecord[];
  /** Runs that started at or after `sinceMs`, whole, newest first. */
  runsSince(tenant: string, workspace: string, sinceMs: number): RunRecord[];
  /** FOL-162: a conversation's earlier turns — finished (completed or
   *  failed) runs whose summary's context key is `key`, with this test
   *  flag, that started before `before` and finished no later than it;
   *  whole, newest first, at most `limit`. Optional: without it
   *  conversation.ts filters the run summaries itself. */
  runsInContext?(tenant: string, workspace: string, key: string, before: string, test: boolean, limit: number): RunRecord[];
  /** A conversation's block in two questions, by time (conversation.ts says
   *  what a checkpoint covers). `cutoff` is the asking run's startedAt: only
   *  runs that started before it and finished no later than it count. Without
   *  it a block is built from runsInContext and no checkpoint is used. */
  conversationWindow?: {
    /** The newest checkpoint of the context (a run whose summary says
     *  `checkpoint`: completed, not stopped, its step completed with a
     *  summary), same test flag, started before the cutoff and finished no
     *  later than it — one indexed lookup. Whole record, or null. `skip`: ids
     *  not to give (a checkpoint whose record could not be loaded), so the
     *  next newest is. */
    checkpoint(tenant: string, workspace: string, key: string, cutoff: string, test: boolean, skip?: readonly string[]): RunRecord | null;
    /** The context's turns (completed or failed, not compaction runs) within
     *  the cutoff that finished AFTER `after` (any when null) and whose id is
     *  not in `exclude`, newest first, at most `limit` whole; `total` is how many match, counted by id, never
     *  by reading records. */
    turns(tenant: string, workspace: string, key: string, cutoff: string, test: boolean, after: string | null, exclude: readonly string[], limit: number): { runs: RunRecord[]; total: number };
  };
  /** FOL-236: a project's conversations, newest first (conversation.ts listSessions says what counts). */
  sessionsOf?(tenant: string, workspace: string, limit: number): Array<{ turns: number; turnsMore?: boolean; last: RunSummary }>;
  /** FOL-168: how many runs of this end customer are open (queued, running
   *  or parked at a gate) across every workspace of the account. Optional:
   *  without it customer.ts counts the run summaries itself. */
  openRunsOfCustomer?(tenant: string, customer: string): number;
  /** When the row last changed, in epoch MICROseconds, or null when there is
   *  none — what a poller compares instead of a file's mtime (two writes in one
   *  millisecond still differ), and what runUpdatedMs divides by 1000 for the
   *  age checks that want milliseconds. */
  runStamp(tenant: string, workspace: string, id: string): number | null;

  // ---- the trigger log: newest 500 per workspace kept
  triggerAppend(tenant: string, workspace: string, event: TriggerEvent): void;
  /** Newest first. */
  triggerRead(tenant: string, workspace: string, limit: number): TriggerEvent[];

  // ---- the storage/ file index
  fileList(tenant: string, workspace: string): FileRecord[];
  /** Set by ports that commit the optional receipt in the same transaction as the file. */
  filePutCommitsDoc?: true;
  /** Accepts an additional outbox document in the same transaction. */
  filePutCommitsEvent?: true;
  filePut(tenant: string, workspace: string, record: FileRecord, doc?: { kind: string; key: string; data: unknown }, event?: { kind: string; key: string; data: unknown }): void;
  moveFlowState?(tenant: string, workspace: string, moves: import("./flow-rename-state.ts").FlowMove[]): void;
  hasFlowCursor?(tenant: string, workspace: string, name: string): boolean;
  fileRename?(tenant: string, workspace: string, moves: { from: string; to: string }[]): void;
  fileDelete(tenant: string, workspace: string, path: string): boolean;

  // ---- a workspace as a whole
  /** Validate record routing before reserving a project for deletion or rename. */
  checkWorkspaceLifecycle?(tenant: string, from: string, to: string | null): void;
  /** Every record of the workspace is gone (it was deleted). Safe to repeat. */
  workspaceDrop(tenant: string, workspace: string): void;
  /** The workspace was renamed: its runs and trigger log follow. The file
   *  index does NOT — it moves with the bytes it names (fileMove), after they
   *  are copied, so a failed copy leaves index and bytes together. */
  workspaceMove(tenant: string, from: string, to: string, prepared?: boolean): void;
  /** The storage file index follows the workspace's new name. */
  fileMove(tenant: string, from: string, to: string, prepared?: boolean): void;

  /** True while this workspace's records are still FILES on this process: its
   *  boot import could not move them (records-import.ts), so every function
   *  answers from the files for it, and the next boot tries again. Optional:
   *  a port without it has no such workspaces. */
  onFiles?(tenant: string, workspace: string): boolean;

  /** A short named lock across processes, with stale-holder fencing: while
   *  `fn` runs, every write of this port made in its async context is refused
   *  if a newer holder took the lock over. */
  lock<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

/** The registered port, or null: files, as before. With a workspace, null also
 *  when that workspace is still on files (its import is pending). */
export function records(tenant?: string, workspace?: string): RecordsPort | null {
  const port = platform.records ?? null;
  if (port && tenant !== undefined && workspace !== undefined && port.onFiles?.(tenant, workspace)) return null;
  return port;
}

/** Prepare a separate snapshot so a refused or failed write never advances
 *  the caller. The comparison must happen under the file lock or in SQL. */
export function runWrite(run: RunRecord, lockedVersion?: number) {
  const copied = run.recordVersionId !== undefined && run.recordVersionId !== run.id;
  const expected = lockedVersion ?? (copied ? 0 : run.recordVersion ?? 0);
  const next = { ...run, recordVersionId: run.id, recordVersion: expected + 1 };
  return {
    expected, next,
    matches(current: RunRecord | null) {
      return (current?.recordVersion ?? 0) === expected &&
        (!current || !["completed", "failed", "stopped"].includes(current.status) || ["completed", "failed", "stopped"].includes(next.status));
    },
    finish(written: boolean) {
      if (written) {
        run.recordVersion = next.recordVersion;
        run.recordVersionId = next.recordVersionId;
      }
      return written;
    },
  };
}

export class StaleRunWrite extends Error {
  constructor(id: string) {
    super(`run ${id} changed before it could be saved`);
  }
}
