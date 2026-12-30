// Run outputs in the blob store (FOL-126, phase 5).
//
// What a run's agents leave in outputs/ used to be copied, when the run
// finished, to runs/<id>/outputs/<agent>/ on the shared volume (runner.ts,
// archive()). Now, where a backend is registered and the operator has turned
// `runs.outputs_store` on, each agent's outputs are PUBLISHED instead:
//
//   files ──► BlobStore (content-addressed, create-only; pinned while uploading)
//         ──► one manifest per run + agent ({ v:1, kind:"run-output", files })
//         ──► one RunOutputStore record (the commit) + a permanent pin on the manifest
//
// It follows the publish protocol of publish.ts (pin → upload → manifest →
// commit) but NOT its head: a workspace head is a mutable compare-and-set
// pointer, and a run's outputs are immutable and belong to one run. So the
// commit is an idempotent upsert keyed by (tenant, workspace, run, agent), and
// the pin (holder kind "run", id outputs:<run>:<agent>:<manifest>) is what
// keeps the sweeper's hands off while the run exists. Deleting the run, its
// workspace or its account drops the record and the pin; the sweeper then
// collects the objects.
//
// Limits are a setting, not a surprise: a file over `runs.output_file_mb`, or
// outputs past `runs.output_run_mb` for the whole run, are REFUSED — not
// published, and not kept on the volume either (the volume goes away at
// cutover). Each is written on the run (RunRecord.outputsRefused) and in the
// step's trail, and shown on the run page.
//
// TEMPORARY (remove at the EFS cutover, FOL-126 phase 9): when publishing
// fails with an error (the store is down, the database refuses), the outputs
// are copied to the volume as before and the failure is logged
// (`run_outputs.fallback`). A laptop or an install with no backend always
// uses the volume: it is a local disk there, not the thing being retired.
// Not on a pod whose data root is its own disk (localDisk(), an emptyDir): the
// volume goes with the pod, so there a failed publish fails the archive
// (`run_outputs.publish_failed`) instead of keeping nothing.
//
// Reads (`listRunOutputs`, `openRunOutput`) ask the records first and the
// volume second, per agent, so a run archived either way stays readable
// whatever the setting is now.

import fs from "node:fs";
import { Readable } from "node:stream";
import path from "node:path";
import crypto from "node:crypto";
import { dataRoot } from "./paths.ts";
import { processState } from "./process-state.ts";
import { BlobNotFound, fileSource, hashRange, type BlobStore } from "./blob-store.ts";
import { plainStream, readPlain, statPlain, UnsafeFileError } from "./safe-open.ts";
import { PUBLISH_PIN_TTL_MS, noPins, type BlobPins, type PinHolder } from "./blob-pins.ts";
import {
  MAX_MANIFEST_FILES,
  MODE_EXEC,
  MODE_FILE,
  assertManifest,
  assertManifestPath,
  manifestPathProblem,
  blobObjectKey,
  canonicalManifest,
  manifestId,
  manifestObjectKey,
  sha256Hex,
  type Manifest,
  type ManifestId,
} from "./manifest.ts";
import { BlobMissing, loadManifest, type Deps } from "./publish.ts";
import { opsError } from "./ops-log.ts";
import { localDisk } from "./mirror-base.ts";
import { refusalText } from "./run-output-refusal.ts";
export { refusalText };
import { isAgentName } from "./places.ts";
import { listRunOutputsOnVolume, runOutputArchiveDir, registerRunRemovedHook, runOutputPathOnVolume, type RefusedOutput, type RunOutputFile } from "./store.ts";

// ----------------------------------------------------------- the record store

/** What the commit writes down: which manifest is this agent's outputs of this run. */
export interface RunOutputRecord {
  tenant: string;
  workspace: string;
  runId: string;
  agent: string;
  manifest: ManifestId;
  files: number;
  bytes: number;
  at: string;
}

export interface RunOutputStore {
  readonly kind: "local" | "database";
  /** Upsert by (tenant, workspace, run, agent). Returns the record it replaced. */
  put(rec: RunOutputRecord): Promise<RunOutputRecord | null>;
  list(tenant: string, workspace: string, runId: string): Promise<RunOutputRecord[]>;
  /** Remove records and return them (the caller releases their pins):
   *  one run, one workspace, or (no workspace) the whole account. */
  drop(scope: { tenant: string; workspace?: string; runId?: string; agent?: string }): Promise<RunOutputRecord[]>;
  /** A workspace was renamed: its records follow. What `to` held is replaced. */
  move(tenant: string, from: string, to: string, prepared?: boolean): Promise<void>;
  /** The bytes this workspace's runs keep in the store, for the usage statement
   *  (synchronous like the rest of that code). Unset: counted as 0. */
  bytes?(tenant: string, workspace: string): number;
}

/** An account, project or run id as the store's folders take it. Never an
 *  agent's name: that is agentName below (FOL-552). */
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,120}$/;
function safeName(v: string, what: string): string {
  if (!SAFE.test(v)) throw new Error(`illegal ${what}: ${v}`);
  return v;
}

/** An agent's name, by the one rule every agent folder is held to (store.ts
 *  isAgentName): `_reviewer`, `code_reviewer`, `my agent` are agents and keep
 *  their outputs. A path (`..`, `a/b`, a NUL, empty) is refused. FOL-552: the
 *  store refused any name outside SAFE, so on a pod-local worker such an
 *  agent's outputs, a snapshot run's patch included, were lost. */
function agentName(v: unknown): string {
  if (!isAgentName(v)) throw new Error(`illegal agent: ${JSON.stringify(v)}`);
  return v;
}

/** The file one agent's record is kept in, in the local store: a hash of the
 *  name, whatever the name is, so what a file system does to a name (its
 *  length, case folding, Unicode normalisation, a leading dot) can neither
 *  refuse it nor make two agents one file. The record inside names the agent;
 *  a record is found by what it says, never by its file's name (a store
 *  written before FOL-552 named it `<agent>.json`, and on a case-folding disk
 *  `writer.json` IS `Writer.json`). */
export function runOutputRecordFile(agent: string): string {
  return `~${crypto.createHash("sha256").update(agentName(agent), "utf8").digest("hex")}.json`;
}

/*
 * A snapshot step's outputs (FOL-496) are archived by the sandbox itself, for
 * its own run, under the agent's name (what the CLI reads,
 * `?agent=<name>&path=snapshot.patch`) — never through the project's shared
 * agents/<agent>/outputs/: parallel cloud jobs of one agent shared that
 * folder, and each run archived another run's patch. A snapshot run is one
 * step (runner.ts), so one name is one step.
 */

/** Where the volume keeps one run's outputs of one agent, when the store is
 *  off. The agent is checked as its folder is (isAgentName), as the store
 *  checks it. */
export function runOutputsVolumeDir(workspaceRoot: string, runId: string, agent: string): string {
  return path.join(workspaceRoot, "runs", safeName(runId, "run"), "outputs", agentName(agent));
}

/** Write a file whole or not at all. */
function writeWhole(file: string, body: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Files under <data>/.run-outputs/<tenant>/<workspace>/<run>/<hash>.json.
 *  For an install that has a blob store but no database (and for the tests):
 *  the database one is platform's run-outputs-pg.ts. */
export function localRunOutputStore(root: string = path.join(dataRoot(), ".run-outputs")): RunOutputStore {
  const dir = (t: string, w: string, r: string) => path.join(root, safeName(t, "tenant"), safeName(w, "workspace"), safeName(r, "run"));
  /** Each record with the file (as the folder names it) it was read from.
   *  A file that cannot be READ throws (a clear that saw nothing must not pass
   *  for done); one that is not JSON is a torn write, not a record. */
  const filesIn = (d: string): { file: string; rec: RunOutputRecord }[] => {
    let names: string[];
    try {
      names = fs.readdirSync(d);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: { file: string; rec: RunOutputRecord }[] = [];
    for (const f of names) {
      if (!f.endsWith(".json")) continue;
      let body: string;
      try {
        body = fs.readFileSync(path.join(d, f), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // dropped since the listing
        throw err;
      }
      try {
        out.push({ file: path.join(d, f), rec: JSON.parse(body) as RunOutputRecord });
      } catch {
        // a torn write is not a record
      }
    }
    return out;
  };
  /** One record per agent: where a write stopped between its new file and
   *  removing the legacy one, the new file (runOutputRecordFile) is the record. */
  const readDir = (d: string): RunOutputRecord[] => {
    const by = new Map<string, { file: string; rec: RunOutputRecord }>();
    for (const x of filesIn(d)) {
      const had = by.get(x.rec.agent);
      if (!had || (isAgentName(x.rec.agent) && path.basename(x.file) === runOutputRecordFile(x.rec.agent))) by.set(x.rec.agent, x);
    }
    return [...by.values()].map((x) => x.rec);
  };
  const runsIn = (base: string): string[] => (fs.existsSync(base) ? fs.readdirSync(base).map((r) => path.join(base, r)) : []);
  const allIn = (base: string): RunOutputRecord[] => runsIn(base).flatMap(readDir);
  /** Every record FILE, duplicates included: what a drop removes, it answers
   *  (each holds a pin to let go of, even a legacy twin — Codex). */
  const physicalIn = (base: string): RunOutputRecord[] => runsIn(base).flatMap((r) => filesIn(r).map((x) => x.rec));
  return {
    kind: "local",
    async put(rec) {
      const d = dir(rec.tenant, rec.workspace, rec.runId);
      fs.mkdirSync(d, { recursive: true });
      const file = path.join(d, runOutputRecordFile(rec.agent));
      const mine = filesIn(d).filter((x) => x.rec.agent === rec.agent);
      const prev = mine.find((x) => x.file === file)?.rec ?? mine[0]?.rec ?? null;
      writeWhole(file, JSON.stringify(rec));
      // The record this one replaces under its pre-FOL-552 name (`<agent>.json`,
      // which never folds to a `~<hash>` name) goes: the caller releases its
      // pin. A legacy twin left by a write that stopped part way is NOT the one
      // replaced: it stays, so a drop still answers it and lets its pin go.
      for (const x of mine) if (x.file !== file && x.rec === prev) fs.rmSync(x.file, { force: true });
      return prev;
    },
    async list(t, w, r) {
      return readDir(dir(t, w, r));
    },
    async drop({ tenant, workspace, runId, agent }) {
      safeName(tenant, "tenant");
      if (agent !== undefined) {
        // One agent's record of one run: the files that say they are its own,
        // and only those (a name the disk folds to another agent's is not).
        if (!workspace || !runId) throw new Error("dropping one agent's outputs needs its project and run");
        agentName(agent);
        const mine = filesIn(dir(tenant, workspace, runId)).filter((x) => x.rec.agent === agent);
        for (const x of mine) fs.rmSync(x.file, { force: true });
        return mine.map((x) => x.rec);
      }
      if (workspace && runId) {
        const d = dir(tenant, workspace, runId);
        const had = filesIn(d).map((x) => x.rec);
        fs.rmSync(d, { recursive: true, force: true });
        return had;
      }
      const base = workspace ? path.join(root, tenant, safeName(workspace, "workspace")) : path.join(root, tenant);
      const had = workspace ? physicalIn(base) : runsIn(base).flatMap(physicalIn);
      fs.rmSync(base, { recursive: true, force: true });
      return had;
    },
    bytes(t, w) {
      const base = path.join(root, safeName(t, "tenant"), safeName(w, "workspace"));
      return allIn(base).reduce((n, r) => n + r.bytes, 0);
    },
    async move(t, from, to, prepared) {
      const a = path.join(root, safeName(t, "tenant"), safeName(from, "workspace"));
      const b = path.join(root, t, safeName(to, "workspace"));
      if (!fs.existsSync(a)) {
        if (!prepared) fs.rmSync(b, { recursive: true, force: true });
        return;
      }
      // Each record is rewritten whole, in the file it was read from, BEFORE
      // the folder moves: a write that fails is thrown with every record
      // still under `from`, so the caller's retry finds them there (a record
      // saying `to` early is harmless: nothing reads its workspace field).
      for (const r of runsIn(a)) {
        if (!fs.statSync(r).isDirectory()) continue;
        for (const x of filesIn(r)) writeWhole(x.file, JSON.stringify({ ...x.rec, workspace: to }));
      }
      fs.rmSync(b, { recursive: true, force: true });
      fs.renameSync(a, b);
    },
  };
}

// ----------------------------------------------------------------- the backend

export interface RunOutputsBackend {
  blobs: BlobStore;
  /** Unset: no sweeper to agree with (noPins). */
  pins?: BlobPins;
  store: RunOutputStore;
  /** The `runs.outputs_store` setting, read on every call. */
  enabled: () => boolean;
  /** Per file (`runs.output_file_mb`) and per run (`runs.output_run_mb`), in bytes. */
  fileMaxBytes: () => number;
  runMaxBytes: () => number;
}

/** One per process (process-state.ts): the store the boot registered, and the
 *  clean-ups in flight, whichever copy of this module started them. */
const OUT = processState("run-outputs", () => ({ backend: null as RunOutputsBackend | null, background: new Set<Promise<unknown>>() }));

/** Where run outputs are published, or null (every run archives to the volume). */
export function setRunOutputsBackend(b: RunOutputsBackend | null): void {
  OUT.backend = b;
  registerRunRemovedHook(b ? runDeleted : null);
}
export const runOutputsBackend = (): RunOutputsBackend | null => OUT.backend;
function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
/** Publishing is on: a backend is registered and the operator has said so. */
export const runOutputsOn = (): boolean => !!OUT.backend && safeCall(OUT.backend.enabled, false);

const pinsOf = (b: RunOutputsBackend): BlobPins => b.pins ?? noPins;

/** The permanent pin on one record's manifest. The manifest id is part of the
 *  holder, so a re-archive (a resumed run) can pin the new manifest before it
 *  releases the old one. */
export function outputsHolder(runId: string, agent: string, manifest: ManifestId): PinHolder {
  return { kind: "run", id: `outputs:${runId}:${agent}:${manifest.slice(0, 16)}` };
}
const releaseRecords = async (b: RunOutputsBackend, recs: readonly RunOutputRecord[]): Promise<void> => {
  for (const r of recs) await pinsOf(b).release(r.tenant, outputsHolder(r.runId, r.agent, r.manifest));
};

// ------------------------------------------------------------------ publishing

/** How many files are in flight at once, and so at most this many buffered. */
const UPLOAD_CONCURRENCY = 4;
/** Up to this size a file is read whole (4 lanes at most, so at most 4 x this in
 *  memory); past it, it is hashed and uploaded from disk in chunks. */
export const SMALL_OUTPUT_FILE_BYTES = 8 * 1024 * 1024;
/** No output is kept past this, whatever `runs.output_file_mb` says (0 = no
 *  setting, which is what the backfill uses): the streamed path bounds memory,
 *  not time or storage, and a file this big is not an output an agent should
 *  leave. Refused as "file-cap", so it is named, never silent. */
export const HARD_OUTPUT_FILE_BYTES = 32 * 1024 * 1024 * 1024;
const MAX_REFUSALS_ON_RECORD = 100;

interface Candidate {
  rel: string;
  abs: string;
  size: number;
  mode: number;
  /** The inode the walk saw: the read must find the same one (safe-open.ts). */
  dev: number;
  ino: number;
}

function walk(root: string): Candidate[] {
  const out: Candidate[] = [];
  // The folder itself a link (an agent folder pointed elsewhere): its
  // contents are not this run's outputs, and the per-file root check would
  // take the link's target for the root. Nothing is kept from it.
  if (fs.lstatSync(root).isSymbolicLink()) return out;
  const rec = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) rec(abs, r);
      else if (e.isFile()) {
        const st = fs.lstatSync(abs);
        out.push({ rel: r, abs, size: st.size, mode: st.mode & 0o111 ? MODE_EXEC : MODE_FILE, dev: st.dev, ino: st.ino });
      }
      // symlinks, sockets and the like are not outputs (the volume copy skipped them too)
    }
  };
  rec(root, "");
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

export interface PublishedOutputs {
  record: RunOutputRecord | null;
  refused: RefusedOutput[];
}

/**
 * Publish one agent's outputs of one run. Returns the record (null: nothing
 * was kept — no files, or every one refused) and what was refused. Throws when
 * the store or the database fails; the caller decides what that means
 * (archiveRunOutputs: the temporary volume fallback). Idempotent: the same
 * files again are the same manifest and the same record.
 */
export async function publishRunOutputs(
  b: RunOutputsBackend,
  tenant: string,
  workspace: string,
  runId: string,
  agent: string,
  dir: string,
): Promise<PublishedOutputs> {
  agentName(agent);
  const fileMax = b.fileMaxBytes();
  const fileCap = fileMax > 0 ? Math.min(fileMax, HARD_OUTPUT_FILE_BYTES) : HARD_OUTPUT_FILE_BYTES;
  const runMax = b.runMaxBytes();
  const refused: RefusedOutput[] = [];
  // What the run's other agents already hold counts against the run's cap.
  const others = (await b.store.list(tenant, workspace, runId)).filter((r) => r.agent !== agent);
  let used = others.reduce((n, r) => n + r.bytes, 0);

  const kept: Candidate[] = [];
  const lower = new Map<string, string>();
  for (const c of walk(dir)) {
    const refuse = (reason: RefusedOutput["reason"], limit?: number, why?: string) => refused.push({ agent, path: c.rel, bytes: c.size, reason, ...(limit !== undefined ? { limit } : {}), ...(why ? { why } : {}) });
    try {
      assertManifestPath(c.rel, "run-output");
    } catch {
      refuse("name", undefined, manifestPathProblem(c.rel) ?? "a name the store refuses");
      continue;
    }
    const folded = c.rel.toLowerCase();
    if (lower.has(folded)) {
      refuse("name", undefined, "differs from another file of this agent only by upper and lower case");
      continue;
    }
    if (kept.length >= MAX_MANIFEST_FILES) {
      refuse("count", MAX_MANIFEST_FILES);
      continue;
    }
    if (c.size > fileCap) {
      refuse("file-cap", fileCap);
      continue;
    }
    if (runMax > 0 && used + c.size > runMax) {
      refuse("run-cap", runMax);
      continue;
    }
    lower.set(folded, c.rel);
    used += c.size;
    kept.push(c);
  }
  if (!kept.length) return { record: null, refused };

  const pins = pinsOf(b);
  const publishHolder: PinHolder = { kind: "publish", id: `outputs:${runId}:${agent}` };
  // No prototype: an output may be named anything legal, `__proto__` too
  // (review, 12 Nov 2026: a plain object dropped it silently).
  const files: Manifest["files"] = Object.create(null);
  let pinnedRun: PinHolder | null = null;
  let id: ManifestId | null = null;
  try {
    // Pin BEFORE the objects exist: a sweeper that looks now sees the pin.
    // A file can only be named by its bytes, so each is hashed first, then
    // uploaded. A small one is read whole (as always); a bigger one is hashed
    // and uploaded from disk in chunks, so at most UPLOAD_CONCURRENCY small
    // buffers (and some 1 MiB chunks) are live, whatever the file's size.
    let next = 0;
    const lane = async () => {
      for (;;) {
        const i = next++;
        if (i >= kept.length) return;
        const c = kept[i];
        let sha: string;
        let size: number;
        // The walk looked with lstat; the read opens the path without following
        // a link and must find the inode the walk saw (a file the agent swapped
        // for a link to a secret, or a FIFO, since is refused, not read). The
        // outputs folder is the root: a folder swapped for a link out is too.
        const want = { dev: c.dev, ino: c.ino, root: dir };
        try {
          if (c.size <= SMALL_OUTPUT_FILE_BYTES) {
            // A file that grew past twice the small size since the walk is not read whole.
            const body = readPlain(c.abs, { ...want, maxBytes: 2 * SMALL_OUTPUT_FILE_BYTES });
            // Grew since it was measured (an agent still writing): same rule, same cap.
            if (body.length > fileCap) {
              refused.push({ agent, path: c.rel, bytes: body.length, reason: "file-cap", limit: fileCap });
              continue;
            }
            sha = sha256Hex(body);
            size = body.length;
            // Pin each blob before its put; a repeat extends the lease.
            await pins.pinBlobs(tenant, [sha], publishHolder, { ttlMs: PUBLISH_PIN_TTL_MS });
            await b.blobs.putIfAbsent(blobObjectKey(tenant, sha), body);
          } else {
            const source = fileSource(c.abs, want);
            if (source.size > fileCap) {
              refused.push({ agent, path: c.rel, bytes: source.size, reason: "file-cap", limit: fileCap });
              continue;
            }
            // A file that changes under the read throws BlobSourceError (and the
            // store checks the hash it is given): the publish fails, never stores
            // bytes under a name they do not have.
            sha = (await hashRange(source, 0, source.size)).sha256;
            size = source.size;
            await pins.pinBlobs(tenant, [sha], publishHolder, { ttlMs: PUBLISH_PIN_TTL_MS });
            await b.blobs.putSourceIfAbsent(blobObjectKey(tenant, sha), source, { sha256: sha });
          }
          files[c.rel] = { sha, size, mode: c.mode };
        } catch (err) {
          if (!(err instanceof UnsafeFileError)) throw err;
          refused.push({ agent, path: c.rel, bytes: c.size, reason: "unsafe" });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, kept.length) }, lane));

    if (!Object.keys(files).length) return { record: null, refused };
    const manifest: Manifest = { v: 1, kind: "run-output", files };
    assertManifest(manifest);
    id = manifestId(manifest);
    await pins.pinManifests(tenant, [id], publishHolder, { ttlMs: PUBLISH_PIN_TTL_MS });
    await b.blobs.putIfAbsent(manifestObjectKey(tenant, id), Buffer.from(canonicalManifest(manifest)));
    // The permanent pin lands before the commit: whatever happens next, a
    // record never names a manifest nothing holds.
    pinnedRun = outputsHolder(runId, agent, id);
    await pins.pinManifests(tenant, [id], pinnedRun);

    const record: RunOutputRecord = {
      tenant,
      workspace,
      runId,
      agent,
      manifest: id,
      files: Object.keys(files).length,
      bytes: Object.values(files).reduce((n, f) => n + f.size, 0),
      at: new Date().toISOString(),
    };
    const prev = await b.store.put(record);
    if (prev && prev.manifest !== id) await pins.release(tenant, outputsHolder(runId, agent, prev.manifest));
    return { record, refused };
  } catch (err) {
    // The pin was taken for a commit that did not happen: let go, unless the
    // record that stands names this very manifest (a repeat that failed late).
    if (pinnedRun && id) {
      try {
        const cur = (await b.store.list(tenant, workspace, runId)).find((r) => r.agent === agent);
        if (!cur || cur.manifest !== id) await pins.release(tenant, pinnedRun);
      } catch {
        // an unknown state keeps the pin: leaking an object is safe, losing one is not
      }
    }
    throw err;
  } finally {
    await pins.release(tenant, publishHolder).catch(() => {});
  }
}

/** The caller's note on the run: what was refused, on the record, in the
 *  step's trail. Mutates `run` (the caller saves it). An `info` line: it is
 *  written after the step ended, and the step's last error is read as why it failed.
 *  "(… refused)" is what a quiet terminal (koder in the cloud) still prints of info lines. */
export function noteRefused(
  run: { outputsRefused?: RefusedOutput[]; outputsRefusedCount?: number; steps: { status: string; events: { t: string; type: string; text: string }[] }[] },
  refused: readonly RefusedOutput[],
  /** How many there were, when `refused` names only the first of them. */
  total: number = refused.length,
): void {
  if (!refused.length) return;
  const have = run.outputsRefused ?? [];
  const seen = new Set(have.map((r) => `${r.agent}\u0000${r.path}`));
  const fresh = refused.filter((r) => !seen.has(`${r.agent}\u0000${r.path}`));
  if (!fresh.length) return;
  run.outputsRefused = [...have, ...fresh].slice(0, MAX_REFUSALS_ON_RECORD);
  run.outputsRefusedCount = (run.outputsRefusedCount ?? have.length) + fresh.length + Math.max(0, total - refused.length);
  const last = run.steps.findLast((s) => s.status !== "pending") ?? run.steps[0];
  for (const r of fresh.slice(0, 20)) {
    last?.events.push({ t: new Date().toISOString(), type: "info", text: `outputs: ${refusalText(r)} (${r.reason} refused)` });
  }
  const more = fresh.length - 20 + Math.max(0, total - refused.length);
  if (more > 0) last?.events.push({ t: new Date().toISOString(), type: "info", text: `outputs: ${more} more files were not kept (${more} refused)` });
}

/**
 * runner.ts archive() for one agent: publish when it is on, else (or when it
 * fails) say "volume" and the caller copies the folder as before.
 */
export async function archiveRunOutputs(
  tenant: string,
  workspace: string,
  runId: string,
  agent: string,
  dir: string,
): Promise<{ where: "store"; refused: RefusedOutput[] } | { where: "volume" }> {
  const b = OUT.backend;
  if (!b || !runOutputsOn()) return { where: "volume" };
  try {
    const r = await publishRunOutputs(b, tenant, workspace, runId, agent, dir);
    return { where: "store", refused: r.refused };
  } catch (err) {
    // On a pod's own disk the volume copy would be lost with the pod: fail.
    if (localDisk()) {
      opsError("run_outputs.publish_failed", err, { tenant, workspace, run: runId, agent });
      throw err;
    }
    // TEMPORARY (EFS cutover, FOL-126 phase 9): an error publishing is not a
    // reason to lose the run's outputs while the volume still exists. Remove
    // this branch with the volume; then a failed publish fails the archive.
    opsError("run_outputs.fallback", err, { tenant, workspace, run: runId, agent });
    return { where: "volume" };
  }
}

// --------------------------------------------------------------------- reading

/** loadManifest reads blobs only; there is no revision store behind a run's outputs. */
const readDeps = (b: RunOutputsBackend): Deps => ({ blobs: b.blobs, revisions: undefined as unknown as Deps["revisions"] });

async function recordsOf(tenant: string, workspace: string, runId: string): Promise<RunOutputRecord[]> {
  if (!OUT.backend) return [];
  try {
    return await OUT.backend.store.list(tenant, workspace, runId);
  } catch (err) {
    opsError("run_outputs.list_failed", err, { tenant, workspace, run: runId });
    throw err;
  }
}

/** What a run archived, from the store and from the volume (an agent the store
 *  has wins). Sorted by agent, then path. */
export async function listRunOutputs(tenant: string, workspace: string, runId: string): Promise<RunOutputFile[]> {
  const recs = await recordsOf(tenant, workspace, runId);
  const out: RunOutputFile[] = [];
  for (const r of recs) {
    const m = await loadManifest(readDeps(OUT.backend!), tenant, r.manifest);
    for (const [p, e] of Object.entries(m.files)) out.push({ agent: r.agent, path: p, bytes: e.size });
  }
  const mine = new Set(recs.map((r) => r.agent));
  for (const f of listRunOutputsOnVolume(tenant, workspace, runId)) if (!mine.has(f.agent)) out.push(f);
  return out.sort((a, b) => a.agent.localeCompare(b.agent) || a.path.localeCompare(b.path));
}

/** What the STORE holds for a run, with each file's hash — the volume is not
 *  asked (the backfill's verify compares these to the folder's bytes). */
export async function storedRunOutputs(tenant: string, workspace: string, runId: string): Promise<{ agent: string; path: string; sha: string; size: number }[]> {
  const out: { agent: string; path: string; sha: string; size: number }[] = [];
  if (!OUT.backend) return out;
  for (const r of await recordsOf(tenant, workspace, runId)) {
    const m = await loadManifest(readDeps(OUT.backend), tenant, r.manifest);
    for (const [p, e] of Object.entries(m.files)) out.push({ agent: r.agent, path: p, sha: e.sha, size: e.size });
  }
  return out;
}

/** The blob is in the store at the size the manifest says (a head, no bytes read). */
export async function storedBlobIntact(tenant: string, sha: string, size: number): Promise<boolean> {
  if (!OUT.backend) return false;
  const h = await OUT.backend.blobs.head(blobObjectKey(tenant, sha));
  return !!h && h.size === size;
}

export interface OpenedOutput {
  size: number;
  /** The bytes, or one inclusive range of them. */
  read(range?: { start: number; end: number }): ReadableStream<Uint8Array>;
}

/** One archived output, or null when the name escapes the archive or names
 *  nothing — the API serves only what this returns. */
export async function openRunOutput(tenant: string, workspace: string, runId: string, agent: string, rel: string): Promise<OpenedOutput | null> {
  if (!isAgentName(agent) || !rel) return null;
  const rec = (await recordsOf(tenant, workspace, runId)).find((r) => r.agent === agent);
  if (rec && OUT.backend) {
    const m = await loadManifest(readDeps(OUT.backend), tenant, rec.manifest);
    // Own names only: `constructor` or `toString` is not an output, and the
    // inherited function was read as one (a 500 where this answers 404).
    const name = rel.normalize("NFC");
    const e = Object.hasOwn(m.files, name) ? m.files[name] : undefined;
    if (!e) return null;
    const key = blobObjectKey(tenant, e.sha);
    const blobs = OUT.backend.blobs;
    // A blob that is gone is an explicit failure (never an empty file); heading
    // here makes it one error before any byte is sent.
    if (!(await blobs.head(key))) throw new BlobMissing(`${agent}/${rel}`, e.sha);
    return {
      size: e.size,
      // Pull-driven: a chunk is fetched only when the reader asks for one,
      // and a cancelled download stops the blob read (review, 12 Nov 2026:
      // the eager loop buffered whole files for slow or gone clients).
      read: (range) => {
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        return new ReadableStream<Uint8Array>({
          async pull(c) {
            try {
              reader ??= (await blobs.get(key, range ? { range } : undefined)).getReader();
              const { done, value } = await reader.read();
              if (done) c.close();
              else c.enqueue(value);
            } catch (err) {
              c.error(err instanceof BlobNotFound ? new BlobMissing(`${agent}/${rel}`, e.sha) : err);
            }
          },
          async cancel(reason) {
            await reader?.cancel(reason).catch(() => {});
          },
        });
      },
    };
  }
  const file = runOutputPathOnVolume(tenant, workspace, runId, agent, rel);
  if (!file) return null;
  // Opened without following a link: the path was checked by
  // runOutputPathOnVolume, and a swap since (link, FIFO) is refused (SYMRACE).
  const seen = statPlain(file);
  return {
    size: seen.size,
    // Node's own bridge keeps the file stream paused until the reader pulls.
    read: (range) => Readable.toWeb(plainStream(file, { dev: seen.dev, ino: seen.ino, ...(range ? { start: range.start, end: range.end } : {}) })) as ReadableStream<Uint8Array>,
  };
}

/** The whole file as bytes (a small one: a test, a preview). */
export async function readRunOutput(tenant: string, workspace: string, runId: string, agent: string, rel: string): Promise<Buffer | null> {
  const o = await openRunOutput(tenant, workspace, runId, agent, rel);
  if (!o) return null;
  const chunks: Buffer[] = [];
  const reader = o.read().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// ------------------------------------------------------------------- lifecycle

/** A run is deleted: its records and their pins go. Throws when the store
 *  cannot be reached (deleteRun's caller retries in the background). */
export async function dropRunOutputs(tenant: string, workspace: string, runId: string): Promise<void> {
  const b = OUT.backend;
  if (!b) return;
  await releaseRecords(b, await b.store.drop({ tenant, workspace, runId }));
}

/** One agent's (or key's) outputs of one run go — a snapshot step's fresh
 *  attempt starts from none (FOL-496), so an earlier attempt's patch is never
 *  what the run returns. The volume copy goes too. */
export async function dropRunAgentOutputs(tenant: string, workspace: string, workspaceRoot: string, runId: string, agent: string): Promise<void> {
  runOutputsVolumeDir(workspaceRoot, runId, agent); // refuses what is not an agent's name
  // Only the folder that is exactly this agent's (runOutputArchiveDir): on a
  // case-folding disk `writer` must not take `Writer`'s, and no link is followed.
  const kept = runOutputArchiveDir(workspaceRoot, runId, agent);
  if (kept) fs.rmSync(kept, { recursive: true, force: true });
  const b = OUT.backend;
  if (!b) return;
  await releaseRecords(b, await b.store.drop({ tenant, workspace, runId, agent }));
}

/** A workspace is deleted: every run's records of it. */
export async function dropWorkspaceOutputs(tenant: string, workspace: string): Promise<void> {
  const b = OUT.backend;
  if (!b) return;
  await releaseRecords(b, await b.store.drop({ tenant, workspace }));
}

/** An account is deleted. Its pins are released by dropTenantRevisions (all pins
 *  of the account); the records go here. */
export async function dropTenantOutputs(tenant: string): Promise<void> {
  await OUT.backend?.store.drop({ tenant });
}

/** A workspace was renamed: the records follow (the pins are not keyed by
 *  it). What the new name held belonged to a workspace that no longer
 *  exists: those records go first, and their pins with them (the database
 *  store does both in its move too; the file store did not — review, 12 Nov
 *  2026). */
export async function moveWorkspaceOutputs(tenant: string, from: string, to: string, prepared = false): Promise<void> {
  const b = OUT.backend;
  if (!b) return;
  if (!prepared) await releaseRecords(b, await b.store.drop({ tenant, workspace: to }));
  await b.store.move(tenant, from, to, prepared);
}

/** What a workspace's runs hold in the store, in bytes: counted with the run
 *  history on the usage statement, where the volume's `runs/` folder was. A
 *  store that cannot say, or cannot be reached, counts 0 (a statement must not fail). */
export function runOutputBytes(tenant: string, workspace: string): number {
  try {
    return OUT.backend?.store.bytes?.(tenant, workspace) ?? 0;
  } catch (err) {
    opsError("run_outputs.bytes_failed", err, { tenant, workspace }, "warn");
    return 0;
  }
}

const background = OUT.background;
/** Wait for the retries a sync caller started (tests, process end). */
export async function settleRunOutputs(): Promise<void> {
  while (background.size) await Promise.allSettled([...background]);
}

/** deleteRun cannot wait: do it now, and on a failure try again 1, 2, 4, 8 s
 *  later, then say so (`run_outputs.drop_failed`; the blobs stay until a human looks). */
export function runDeleted(tenant: string, workspace: string, runId: string): void {
  if (!OUT.backend) return;
  const b = OUT.backend;
  // The records dropped are kept across the retries: a release that fails
  // after the drop must not leave the next try with nothing to release
  // (review, 12 Nov 2026).
  let dropped: RunOutputRecord[] | null = null;
  const p = (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        dropped ??= await b.store.drop({ tenant, workspace, runId });
        return await releaseRecords(b, dropped);
      } catch (err) {
        if (attempt >= 4) return opsError("run_outputs.drop_failed", err, { tenant, workspace, run: runId });
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  })();
  const q = p.finally(() => background.delete(q));
  background.add(q);
}
