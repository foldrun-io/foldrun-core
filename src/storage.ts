// Files: the bytes a workspace holds that are not its source.
//
// Everything else in a workspace is markdown you diff and commit — agents,
// flows, skills, memory. This is the other half: a price list somebody
// uploaded, a PDF an agent produced, a CSV it scraped. Opaque bytes, often
// large, with no frontmatter and nothing to review in a pull request.
//
// Keeping the two apart is the whole design. `saveWorkspace` already refuses
// anything outside WORKSPACE_DIRS, so a deploy cannot carry a 40MB PNG into
// the source tree; and `storage/` is not in WORKSPACE_DIRS, so the file tree,
// the graph and the git export never see one. A workspace stays reviewable.
//
//   Agents never learn a storage API. A run gets `storage/` materialised into
//   its workspace copy and writes there with plain Read/Write/Bash; what it
//   leaves behind is harvested back into the store afterwards, stamped with
//   the run that made it. The model's mental model is a folder, because the
//   rest of this runtime's is too.
//
// Two drivers behind one interface:
//
//   fs   the default. Blobs under data/<tenant>/storage/<workspace>/blobs/.
//        No account, no credentials, no network — the CLI on a laptop gets
//        the same feature the hosted platform has.
//
//   s3   any S3-compatible endpoint; Cloudflare R2 is what the hosted
//        platform runs. Chosen over a self-hosted store for one blunt
//        reason: run pods are denied RFC1918 egress by NetworkPolicy, so an
//        in-cluster MinIO/Garage would need a hole punched in the one rule
//        that makes the sandbox true, while a public S3 endpoint is already
//        reachable and needs no credentials inside the pod — a presigned URL
//        is a URL. R2 specifically because agents and people both download,
//        and R2 does not bill egress.
//
// The index is always local, whichever driver holds the bytes. It is small,
// it is what the dashboard lists, and it is already inside the backup that
// covers data/ — paying an S3 round trip to render a table would be a worse
// version of a file read.
//
// Config (s3 driver):
//
//   FOLDRUN_STORAGE_DRIVER        fs | s3          default fs
//   FOLDRUN_S3_ENDPOINT         https://<account>.r2.cloudflarestorage.com
//   FOLDRUN_S3_BUCKET           bucket name
//   FOLDRUN_S3_REGION           default auto (R2's region)
//   FOLDRUN_S3_ACCESS_KEY_ID    static keys (R2); leave both unset under an
//   FOLDRUN_S3_SECRET_ACCESS_KEY  AWS role — the pod's credentials are used
//   FOLDRUN_S3_PATH_STYLE       default true — R2 speaks path style; false on S3
//   FOLDRUN_STORAGE_MAX_MB        per object, default 512
//   FOLDRUN_STORAGE_QUOTA_MB      per workspace, default 5120

import { processState } from "./process-state.ts";
import { opsError } from "./ops-log.ts";
import fs from "node:fs";
import { BlobNotFound, BlobStoreError } from "./blob-types.ts";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dataRoot, singleWorkspace } from "./paths.ts";
import { assertSafeName, workspaceDir, STORAGE_DIR, adoptLegacyFilesDir } from "./places.ts";
import { records } from "./records.ts";
import { copySha, copyTemp, dropCopy, listCopies, noteCopy } from "./storage-copies.ts";
import { copySteady, hashFile, hashFileSync, knownFileSha, warmFileSha, warmFileShas } from "./file-sha.ts";

/** The directory a run sees, and the one this module mirrors into it.
 *  Declared in store.ts, where saveWorkspace also needs it; re-exported so
 *  callers of this module do not need to know that. */
export { STORAGE_DIR };

export interface FileRecord {
  /** Path under storage/, forward-slashed. The primary key: it is also exactly
   *  what the agent typed, which is why the record is keyed by it and not by
   *  a generated id nobody could reach from inside a run. */
  path: string;
  /** Content hash. Blobs are stored under it, so re-uploading the same bytes
   *  under a second name costs nothing and a rename moves no data. */
  sha: string;
  size: number;
  mime: string;
  updatedAt: string;
  /** Provenance: `user:<email>` or `run:<runId>:<agent>`. The reason the
   *  dashboard can answer "which run produced this?" without a join table. */
  by: string;
  /** Set when the run that saved these bytes found one of its secrets in
   *  them (FOL-808): why, naming the secret and never its value, as
   *  "it holds the secret NAME". Such a file is not served by any share link
   *  and only an editor or above may read it; its bytes stay as written. A
   *  person's upload or a clean rewrite saves a record without it. */
  secret?: string;
}

interface UploadTicket {
  path: string;
  sha: string;
  size?: number;
  expiresAt: number;
  sequence?: number;
  consumed?: boolean;
}

type UploadTickets = Record<string, UploadTicket>;

interface UploadEvent { id: string; path: string; by: string; arrivedAt: number; delivered: string[]; attempts?: number; nextAttempt?: number; stopped?: { at: string; reason: string } }
const UPLOAD_EVENTS = "storage-upload-events";
interface Index {
  events?: Record<string, UploadEvent>;
  uploads?: UploadTickets;
  version: 1;
  files: FileRecord[];
}

/** A file and a folder can not share a name: `reports` and `reports/q1.csv`
 *  were both accepted, and the next run's mirror then failed on the second
 *  (EEXIST/ENOTDIR) — every run of the workspace, until someone deleted one. */
function conflictingPath(files: Pick<FileRecord, "path">[], norm: string) {
  return files.find(f => norm.startsWith(f.path + "/") || f.path.startsWith(norm + "/"))?.path;
}
function assertNoNameClash(files: Pick<FileRecord, "path">[], norm: string): void {
  const clash = conflictingPath(files, norm);
  if (!clash) return;
  const reason = norm.startsWith(clash + "/") ? "is already stored as a file" : "is stored under that name as a folder";
  throw new Error(`${norm}: "${clash}" ${reason} — a file and a folder can not share a name`);
}

// ---------- limits ----------

const maxBytes = () => Number(process.env.FOLDRUN_STORAGE_MAX_MB ?? 512) * 1024 * 1024;
const quotaBytes = () => Number(process.env.FOLDRUN_STORAGE_QUOTA_MB ?? 5120) * 1024 * 1024;

/** The bytes a set of records occupies: distinct blobs, not records — two
 *  names for identical bytes are one object. A size that is not a positive
 *  number counts as nothing: indexes written before 30 Oct 2026 hold sizes a
 *  browser claimed, and a negative one used to lower the total. */
function bytesOf(files: Pick<FileRecord, "sha" | "size">[]): number {
  const seen = new Map<string, number>();
  for (const f of files) seen.set(f.sha, Number.isFinite(f.size) && f.size > 0 ? f.size : 0);
  return [...seen.values()].reduce((a, b) => a + b, 0);
}

/**
 * Refuse a workspace that is not there, as a 404 (30 Oct 2026).
 *
 * The store is keyed by workspace *name* and used to be created for any safe
 * name on first write, so an editor got a fresh quota for every name they
 * invented — stores no workspace list shows and no delete reaches. Every
 * write here, and the routes that read, ask this first.
 */
export function requireWorkspace(tenant: string, workspace: string): void {
  if (!fs.existsSync(workspaceDir(tenant, workspace))) {
    throw Object.assign(new Error(`project ${workspace} not found`), { status: 404 });
  }
}

const publication = processState("file-publication", () => ({
  check: undefined as ((tenant: string, workspace: string) => void) | undefined,
}));
export function setFilePublicationGuard(check: (tenant: string, workspace: string) => void) {
  publication.check = check;
}

// ---------- paths ----------

/**
 * Hosted only. On a laptop `storage/` is just a folder in the user's own
 * project — they can see it, open it, and put a PDF in it with Finder — and
 * an index plus a second hardlinked copy under data/ would be bookkeeping
 * for a problem nobody has. The store exists to give many tenants a shared
 * bucket and a provenance trail; one person with one directory has neither
 * question to answer.
 *
 * Everything public here checks this first and does nothing, so the CLI runs
 * the same driveRun the platform does and simply skips the mirror.
 */
export function fileStoreEnabled(): boolean {
  return singleWorkspace() === null;
}

function storeDir(tenant: string, workspace: string) {
  if (!fileStoreEnabled()) {
    throw new Error("the file store is not used in single-project mode — storage/ is a plain folder");
  }
  assertSafeName(tenant, "tenant");
  assertSafeName(workspace, "workspace");
  // Upgrade an install that predates the rename, the first time the store is
  // resolved. data/<tenant>/files/ becomes data/<tenant>/storage/.
  adoptLegacyFilesDir(path.join(dataRoot(), tenant));
  return path.join(dataRoot(), tenant, STORAGE_DIR, workspace);
}

function indexPath(tenant: string, workspace: string) {
  return path.join(storeDir(tenant, workspace), "index.json");
}

/** The object key. Tenant-first so a bucket policy can be written per tenant,
 *  and content-addressed so objects are immutable — no cache invalidation,
 *  no partially-overwritten object, and a repeated upload is a no-op. */
export function blobKey(tenant: string, workspace: string, sha: string) {
  return `t/${tenant}/w/${workspace}/blobs/${sha}`;
}

/**
 * Reject anything that isn't a plain relative path under storage/.
 *
 * This runs on names that came from an upload form *and* on paths harvested
 * out of a container, so it is the boundary for both directions. `..` is the
 * obvious one; a leading slash and a Windows drive letter are the two that
 * path.normalize alone will happily keep.
 */
export function assertFilePath(rel: string): string {
  const norm = rel.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!norm || norm.length > 400) throw new Error(`illegal file path: ${rel}`);
  if (path.isAbsolute(norm) || /^[a-zA-Z]:/.test(norm)) throw new Error(`illegal file path: ${rel}`);
  if (norm.split("/").some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`illegal file path: ${rel}`);
  }
  // Control characters survive a normalize and break every header they touch.
  if (/[\u0000-\u001f\u007f]/.test(norm)) throw new Error(`illegal file path: ${rel}`);
  // The mirror writes this path onto a disk, where one name holds 255 bytes:
  // a longer one stored fine and then failed the mirror of every run.
  if (norm.split("/").some((s) => Buffer.byteLength(s) > 255)) throw new Error(`illegal file path (a name is over 255 bytes): ${rel.slice(0, 80)}`);
  return norm;
}

// ---------- foldrun's own records: a run's held inputs (FOL-163) ----------
//
// A run with `inputs` reads the files as they were when it was made, not as
// they are when its step starts: an overwrite or a delete in between changes
// nothing it reads. Each input is held by a record of foldrun's own under
// `.foldrun/run-inputs/<runId>/<path>`, naming the same blob — zero copies,
// and the collector (collectLocked) keeps a blob while any record names it,
// so nothing new had to learn about holds. Those records are never listed,
// mirrored into a sandbox or harvested, and no person's write, upload or
// delete may name the prefix; they go when the run's record does.

const RESERVED = ".foldrun";
export const RUN_INPUTS_PREFIX = `${RESERVED}/run-inputs/`;

/** A path under foldrun's own prefix. */
export function isReservedPath(rel: string): boolean {
  return rel === RESERVED || rel.startsWith(`${RESERVED}/`);
}

/** Refuse foldrun's own prefix on a person's or a run's write. */
export function assertNotReserved(norm: string): string {
  if (isReservedPath(norm)) throw new Error(`${norm}: storage/${RESERVED}/ is foldrun's own — choose another path`);
  return norm;
}

/** One input as the run holds it: the storage path it was given and the
 *  blob it named then. */
export interface RunInputFile {
  path: string;
  sha: string;
  size: number;
  mime: string;
  /** The source file's secret mark (FOL-808), carried to the held copy. */
  secret?: string;
}

/** An input path that names no stored file (or a reserved one). */
export class MissingInput extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`no stored file ${path}`);
    this.path = path;
  }
}

const heldPath = (runId: string, rel: string) => `${RUN_INPUTS_PREFIX}${runId}/${rel}`;

/**
 * Resolve `paths` (storage-relative, as GET …/storage lists them) to the
 * blob each names now. Throws MissingInput for a path with no record.
 * Returns them in the order given, duplicates dropped. Holds nothing:
 * holdRunInputs does, once the run exists.
 */
export function resolveRunInputs(tenant: string, workspace: string, paths: string[]): RunInputFile[] {
  const now = Date.now();
  const files = readIndex(tenant, workspace).files.filter((f) => !isExpiredApiFile(f.path, now));
  const out: RunInputFile[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    let norm: string;
    try {
      norm = assertFilePath(p);
    } catch {
      throw new MissingInput(p);
    }
    if (isReservedPath(norm)) throw new MissingInput(norm);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const rec = files.find((f) => f.path === norm);
    if (!rec) throw new MissingInput(norm);
    out.push({ path: norm, sha: rec.sha, size: rec.size, mime: rec.mime, ...(rec.secret ? { secret: rec.secret } : {}) });
  }
  return out;
}

/**
 * Hold `inputs` for `runId`, under the workspace's lock: from here no
 * overwrite or delete can take the bytes the run will read. Each blob must
 * still be named by some record — the file itself, or another run's hold (a
 * re-run reads what its source read). Throws MissingInput for one that is
 * gone; nothing is held then.
 */
export async function holdRunInputs(tenant: string, workspace: string, runId: string, inputs: RunInputFile[]): Promise<void> {
  assertSafeName(runId, "run id");
  await withFileStoreLock(tenant, workspace, async () => {
    const shas = new Set(readIndex(tenant, workspace).files.map((f) => f.sha));
    for (const i of inputs) if (!shas.has(i.sha)) throw new MissingInput(i.path);
    holdLocked(tenant, workspace, runId, inputs);
  });
}

function holdLocked(tenant: string, workspace: string, runId: string, inputs: RunInputFile[]) {
  const now = new Date().toISOString();
  for (const i of inputs) {
    // Re-read each time: the file store rewrites the whole index per put.
    indexPut(tenant, workspace, readIndex(tenant, workspace, true), { path: heldPath(runId, i.path), sha: i.sha, size: i.size, mime: i.mime, updatedAt: now, by: `run:${runId}:inputs`, ...(i.secret ? { secret: i.secret } : {}) });
  }
}

/**
 * Hold bytes that are not a stored file as one of `runId`'s inputs — a
 * webhook's whole request (`delivery: file`). The blob is written and named
 * only by the run's own hold, so it is never listed and goes when the run's
 * record does (releaseRunInputs). Like every hold it is counted in the
 * project's used bytes while it lasts.
 * Called before the run is queued; enqueueFlowRun's own hold of the same
 * input then finds the blob named and rewrites the record as it was.
 */
export async function holdRunInputBytes(tenant: string, workspace: string, runId: string, rel: string, body: Buffer): Promise<RunInputFile> {
  assertSafeName(runId, "run id");
  const norm = assertNotReserved(assertFilePath(rel));
  if (!fileStoreEnabled()) throw new Error("this install keeps no project files, so it cannot hand a run a file");
  if (body.length > maxBytes()) throw new Error(`${norm} is ${Math.round(body.length / 1e6)}MB — the limit is ${maxBytes() / 1e6}MB`);
  const input: RunInputFile = { path: norm, sha: sha256(body), size: body.length, mime: mimeFor(norm) };
  const driver = driverFor(tenant, workspace);
  const key = blobKey(tenant, workspace, input.sha);
  await driver.put(key, body, input.mime);
  await withFileStoreLock(tenant, workspace, async () => {
    // As putFileQuietly: a collect between the put and the lock may have
    // taken the blob, unnamed then — put it back before a record names it.
    if (!(await driver.has(key))) await driver.put(key, body, input.mime);
    holdLocked(tenant, workspace, runId, [input]);
  });
  return input;
}

// ---------- storage/public/ versions a link serves (FOL-782) ----------
//
// A storage/public/ link serves the version the secret check passed and no
// other (owner, 15 Dec 2026: "checked versions"; "files should live on object
// storage"). That version is a blob held by a record of foldrun's own, named
// by its sha, so it cannot change under the link and is never collected while
// a link may serve it. Not listed, counted in the project's used bytes.

export const PUBLIC_VERSIONS_PREFIX = `${RESERVED}/public-versions/`;
const publicVersionPath = (sha: string) => `${PUBLIC_VERSIONS_PREFIX}${sha}`;

/** Keep these bytes as a published version; their sha256. */
export async function holdPublicVersion(tenant: string, workspace: string, body: Buffer | FileBody, mime: string): Promise<string> {
  if (!fileStoreEnabled()) throw new Error("this install keeps no project files, so it cannot keep a published version");
  if (body.length > maxBytes()) throw new Error(`the file is ${Math.round(body.length / 1e6)}MB — the limit is ${maxBytes() / 1e6}MB`);
  const sha = Buffer.isBuffer(body) ? sha256(body) : body.sha256;
  const driver = driverFor(tenant, workspace);
  const key = blobKey(tenant, workspace, sha);
  await withFileStoreLock(tenant, workspace, async () => {
    // The quota first, then the put, both under the lock: refused bytes are
    // never stored, and no collect can take the blob before it is named.
    const index = readIndex(tenant, workspace, true);
    // Counted in the project's files like any other: bytes not stored yet
    // may not take it past its quota (the same blob twice is counted once).
    if (!index.files.some((f) => f.sha === sha) && usedBytes(tenant, workspace) + body.length > quotaBytes()) {
      throw new Error(`project file quota exceeded (${quotaBytes() / 1e6}MB)`);
    }
    if (!(await driver.has(key))) await driver.put(key, body, mime);
    if (!index.files.some((f) => f.path === publicVersionPath(sha))) {
      indexPut(tenant, workspace, index, { path: publicVersionPath(sha), sha, size: body.length, mime, updatedAt: new Date().toISOString(), by: "foldrun:public" });
    }
  });
  return sha;
}

/** Let a published version go; its blob is collected if nothing else names it. */
export async function releasePublicVersion(tenant: string, workspace: string, sha: string): Promise<void> {
  if (!fileStoreEnabled()) return;
  await withFileStoreLock(tenant, workspace, async () => {
    const index = readIndex(tenant, workspace, true);
    if (!index.files.some((f) => f.path === publicVersionPath(sha))) return;
    indexRemove(tenant, workspace, index, publicVersionPath(sha));
    await collectLocked(tenant, workspace, sha);
  });
}

/** A published version, whole, as a stream with its length, or its length
 *  alone — null when it is not held (never a stored file of that name). */
export async function readPublicVersion(tenant: string, workspace: string, sha: string): Promise<Buffer | null> {
  if (!fileStoreEnabled() || !readIndex(tenant, workspace).files.some((f) => f.path === publicVersionPath(sha))) return null;
  return driverFor(tenant, workspace).get(blobKey(tenant, workspace, sha)).catch(() => null);
}
/** A published version's length, from the store's metadata (no read). */
export async function publicVersionSize(tenant: string, workspace: string, sha: string): Promise<number | null> {
  if (!fileStoreEnabled() || !readIndex(tenant, workspace).files.some((f) => f.path === publicVersionPath(sha))) return null;
  return driverFor(tenant, workspace).size(blobKey(tenant, workspace, sha)).catch(() => null);
}
export async function openPublicVersion(tenant: string, workspace: string, sha: string): Promise<{ size: number; body: ReadableStream<Uint8Array> } | null> {
  if (!fileStoreEnabled() || !readIndex(tenant, workspace).files.some((f) => f.path === publicVersionPath(sha))) return null;
  const driver = driverFor(tenant, workspace);
  const key = blobKey(tenant, workspace, sha);
  const size = await driver.size(key).catch(() => null);
  if (size === null) return null;
  return { size, body: await driver.open(key) };
}

/** Let go of a run's held inputs; a blob nothing else names is collected. */
export async function releaseRunInputs(tenant: string, workspace: string, runId: string): Promise<number> {
  if (!fileStoreEnabled()) return 0;
  const prefix = `${RUN_INPUTS_PREFIX}${runId}/`;
  return withFileStoreLock(tenant, workspace, async () => {
    const held = readIndex(tenant, workspace, true).files.filter((f) => f.path.startsWith(prefix));
    for (const f of held) indexRemove(tenant, workspace, readIndex(tenant, workspace, true), f.path);
    for (const sha of new Set(held.map((f) => f.sha))) await collectLocked(tenant, workspace, sha);
    return held.length;
  });
}

/** Let go of the holds of runs that no longer exist — what a crash between
 *  a run's delete and its release left. `alive` says whether a run is there.
 *  Returns how many runs' holds went. */
export async function sweepHeldInputs(tenant: string, workspace: string, alive: (runId: string) => boolean): Promise<number> {
  if (!fileStoreEnabled()) return 0;
  const runs = new Set(
    readIndex(tenant, workspace)
      .files.filter((f) => f.path.startsWith(RUN_INPUTS_PREFIX))
      .map((f) => f.path.slice(RUN_INPUTS_PREFIX.length).split("/")[0]!)
      .filter(Boolean),
  );
  let gone = 0;
  for (const runId of runs) {
    if (alive(runId)) continue;
    if ((await releaseRunInputs(tenant, workspace, runId)) > 0) gone++;
  }
  await drainUploadEvents(tenant, workspace);
  await sweepCanonicalBlobs(tenant, workspace);
  return gone;
}

// The daily maintenance pass also reclaims a canonical PUT whose writer
// stopped before publishing its index entry. Include private holds when
// checking references, and fail closed on an unreadable index.
async function sweepCanonicalBlobs(tenant: string, workspace: string) {
  const driver = driverFor(tenant, workspace);
  const { fsBlobStore, s3BlobStore } = await import("./blob-store.ts");
  const bucket = driver.kind === "s3";
  const store = bucket ? s3BlobStore(s3Config()!) : fsBlobStore(storeDir(tenant, workspace));
  const prefix = bucket ? blobKey(tenant, workspace, "") : "blobs/";
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const live = new Set(readIndex(tenant, workspace, true).files.map(f => f.sha));
  for await (const object of store.list!(prefix)) {
    const sha = object.key.slice(prefix.length);
    const modified = object.modifiedAt?.getTime();
    if (!object.key.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(sha) || live.has(sha) || !modified || modified > cutoff) continue;
    await withFileStoreLock(tenant, workspace, async () => {
      if (readIndex(tenant, workspace, true).files.some(f => f.sha === sha)) return;
      const current = await store.head(object.key);
      const at = current?.modifiedAt?.getTime();
      if (at && at <= cutoff) await driver.remove(blobKey(tenant, workspace, sha));
    });
  }
}

/**
 * Write a run's held inputs into `intoDir` (made fresh: whatever was there
 * is removed first, so a folder of the same name never mixes in), each at
 * its storage path. Reads the blob each input named when the run was made,
 * never the path again. Throws when one is gone.
 */
export async function stageRunInputs(tenant: string, workspace: string, runId: string, inputs: RunInputFile[], intoDir: string): Promise<{ files: number; bytes: number }> {
  fs.rmSync(intoDir, { recursive: true, force: true });
  fs.mkdirSync(intoDir, { recursive: true });
  const held = new Set(readIndex(tenant, workspace).files.filter((f) => f.path.startsWith(`${RUN_INPUTS_PREFIX}${runId}/`)).map((f) => f.sha));
  const driver = driverFor(tenant, workspace);
  let bytes = 0;
  for (const i of inputs) {
    const norm = assertFilePath(i.path);
    if (!held.has(i.sha)) throw new MissingInput(norm);
    const body = await driver.get(blobKey(tenant, workspace, i.sha));
    if (sha256(body) !== i.sha) throw new Error(`input ${norm}: the stored bytes do not match what the run was given`);
    const abs = path.join(intoDir, norm);
    if (!abs.startsWith(intoDir + path.sep)) throw new MissingInput(norm);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, { flag: "wx" });
    bytes += body.length;
  }
  return { files: inputs.length, bytes };
}

// ---------- mime ----------

const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".csv": "text/csv",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".html": "text/html",
  ".xml": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".wav": "audio/wav",
};

export function mimeFor(rel: string): string {
  return MIME[path.extname(rel).toLowerCase()] ?? "application/octet-stream";
}

/** The type a file is kept under: its extension's, and only when the
 *  extension says nothing, the type the upload declared (a plain
 *  type/subtype, lower-cased, never HTML, XML or script). A known extension is
 *  never relabelled by a sender. */
function typeOf(rel: string, declared?: string): string {
  const byName = mimeFor(rel);
  if (byName !== "application/octet-stream" || !declared) return byName;
  const t = declared.split(";")[0].trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/.test(t)) return byName;
  // Nothing a browser would run or render as a page: HTML, XML (an SVG is
  // +xml) and script. Office types are zip packages and pass.
  if (t === "text/html" || t === "application/xhtml+xml" || t === "text/xml" || t === "application/xml" || t.endsWith("+xml") || t.includes("javascript") || t.includes("ecmascript")) return byName;
  return t;
}

// ---------- the index ----------

export function readIndex(tenant: string, workspace: string, strict = false): Index {
  if (!fileStoreEnabled()) return { version: 1, files: [] };
  const port = records(tenant, workspace);
  if (port) return { version: 1, files: port.fileList(tenant, workspace) };
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath(tenant, workspace), "utf8")) as Index;
    if (!Array.isArray(raw?.files)) throw new Error("invalid project file index");
    return { version: 1, files: raw.files, ...(raw.events && { events: raw.events }), ...(raw.uploads && { uploads: raw.uploads }) };
  } catch (err) {
    if (strict && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { version: 1, files: [] };
  }
}

/** Strict read for attachment resolution. Only a missing index represents an empty project. */
export async function readFileIndex(tenant: string, workspace: string, signal: AbortSignal): Promise<FileRecord[]> {
  if (!fileStoreEnabled()) return [];
  try {
    const raw = JSON.parse(await fs.promises.readFile(indexPath(tenant, workspace), { encoding: "utf8", signal }));
    if (!Array.isArray(raw?.files)) throw new Error("invalid project file index");
    return raw.files;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Write-and-rename. A half-written index is a workspace that has lost every
 *  file it owns, which is not a state worth risking to save a syscall. */
function writeIndex(tenant: string, workspace: string, index: Index) {
  // Callers may have read an unreadable index as empty: writing that back would
  // turn it into a valid index with every file deleted.
  readIndex(tenant, workspace, true);
  const file = indexPath(tenant, workspace);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), { flush: true });
  fs.renameSync(tmp, file);
  const fd = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Save one record, where `index` is the index it was read from (the file
 *  store rewrites the whole file; the database upserts one row, which is why
 *  two writers of different paths never touch each other). */
function indexPut(tenant: string, workspace: string, index: Index, record: FileRecord, uploads?: UploadTickets, event?: UploadEvent) {
  const port = records(tenant, workspace);
  if (port) {
    const doc = uploads && { kind: STORAGE_UPLOADS_DOC, key: workspace, data: uploads };
    const eventDoc = event && { kind: UPLOAD_EVENTS, key: event.id, data: event };
    // Older hosted ports accept one document alongside a file. Use that slot
    // for ordinary uploads; signed registrations also need the ticket there.
    port.filePut(tenant, workspace, record, doc ?? eventDoc, port.filePutCommitsEvent && doc ? eventDoc : undefined);
    if (eventDoc && !port.filePutCommitsEvent && (doc || !port.filePutCommitsDoc)) {
      port.docs?.put(tenant, workspace, eventDoc.kind, eventDoc.key, eventDoc.data);
    }
    // Main's three-argument port saves just the file. Keep its verified stage
    // available for retry until the receipt has also been saved under the lock.
    if (uploads && !port.filePutCommitsDoc) saveTickets(tenant, workspace, index, uploads);
    return;
  }
  if (event) (index.events ??= {})[event.id] = event;
  writeIndex(tenant, workspace, { ...index, ...(uploads && { uploads }), files: [...index.files.filter((f) => f.path !== record.path), record] });
}

function indexRemove(tenant: string, workspace: string, index: Index, rel: string) {
  const port = records(tenant, workspace);
  if (port) {
    port.fileDelete(tenant, workspace, rel);
    return;
  }
  writeIndex(tenant, workspace, { ...index, files: index.files.filter((f) => f.path !== rel) });
}

/**
 * A Files API object past the expiry its id carries (api-files.ts: the id
 * `file_<rand>_x<unix seconds, base36>` is the folder). Expired is gone at
 * every door, not only `/v1/files`: the Storage page, a download, a preview,
 * a share link and a run's copy no longer find it (Codex review). Its
 * bytes stay counted until they are deleted (the sweep, plan F2).
 */
/** Under `api-files/`, the Files API's own folder. */
export function isApiFilesPath(rel: string): boolean {
  return rel === "api-files" || rel.startsWith("api-files/");
}

/** `api-files/` is the Files API's own (api-files.ts): written by an upload
 *  alone, so a file's id names the bytes uploaded under it and nothing
 *  else, as Anthropic's do. Another writer (the Storage page, a run's
 *  copy-back, a signed upload) is refused, and may still delete. */
export function assertNotApiFiles(rel: string): string {
  if (isApiFilesPath(rel)) {
    throw Object.assign(new Error(`${rel} is under api-files/, which only the Files API (/v1/files) writes: put the file elsewhere`), { status: 409 });
  }
  return rel;
}

export function isExpiredApiFile(rel: string, now = Date.now()): boolean {
  const m = /^api-files\/file_[a-z2-7]{24}_x([0-9a-z]{1,11})\/[^/]+$/.exec(rel);
  if (!m) return false;
  const at = parseInt(m[1], 36);
  return Number.isSafeInteger(at) && at <= 8_640_000_000 && at * 1000 <= now;
}

/** The project's Files API objects past their expiry, still in the index
 *  until something deletes them (api-files.ts sweepExpiredApiFiles). */
export function expiredApiFiles(tenant: string, workspace: string, now = Date.now()): FileRecord[] {
  return readIndex(tenant, workspace).files.filter((f) => isExpiredApiFile(f.path, now));
}

export function listStorage(tenant: string, workspace: string, options?: { strict?: boolean }): FileRecord[] {
  // foldrun's own records (a run's held inputs) are not the workspace's files,
  // and an expired Files API object is no file at all.
  const now = Date.now();
  return readIndex(tenant, workspace, options?.strict).files.filter((f) => !isReservedPath(f.path) && !isExpiredApiFile(f.path, now)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getFile(tenant: string, workspace: string, rel: string): FileRecord | null {
  const norm = assertFilePath(rel);
  if (isExpiredApiFile(norm)) return null;
  return readIndex(tenant, workspace).files.find((f) => f.path === norm) ?? null;
}

export function usedBytes(tenant: string, workspace: string): number {
  // Distinct blobs, not records: two names for identical bytes occupy one
  // object, and billing the tenant twice for it would be a lie.
  return bytesOf(readIndex(tenant, workspace).files);
}

// ---------- the driver interface ----------

/** A body too large to hold: a file of the caller's own that nobody writes
 *  while it is being saved (steadyBody). */
export interface FileBody {
  file: string;
  length: number;
  sha256: string;
}

export interface Driver {
  kind: "fs" | "s3";
  put(key: string, body: Buffer | FileBody, mime: string): Promise<void>;
  get(key: string, signal?: AbortSignal): Promise<Buffer>;
  has(key: string): Promise<boolean>;
  /** The object's real length, or null when there is none — what the store
   *  holds, never what a browser said it sent (30 Oct 2026). */
  size(key: string): Promise<number | null>;
  /** The bytes as a stream, optionally one inclusive byte range — so a route
   *  hands a file on without holding all of it in memory. */
  open(key: string, range?: { start: number; end: number }): Promise<ReadableStream<Uint8Array>>;
  /** Server-side copy. Supply a MIME type to replace client-set metadata
   *  (including Content-Encoding) when taking an upload snapshot. */
  copy?(from: string, to: string, mime?: string, sourceETag?: string): Promise<void>;
  /** S3 identity for conditional snapshots and canonical integrity checks. */
  head?(key: string): Promise<{ size: number; etag: string; version: string | null } | null>;
  remove(key: string): Promise<void>;
  removePrefix?(prefix: string): Promise<void>;
  /** A URL a browser can GET directly, or null when the driver has no such
   *  thing (fs) and the route must stream the bytes itself. */
  /** `inlineType`: show it rather than save it — only ever a type from
   *  previewType(), which cannot run script. Anything else is attachment. */
  presignGet(key: string, filename: string, mime: string, ttlSec?: number, inlineType?: string): Promise<string | null>;
  /** A URL a browser can PUT directly to, so upload bytes never transit the
   *  dashboard process. Null on fs, where the route takes the body. */
  /** `size`: sign the length in, so the store refuses a PUT of any other
   *  length (30 Oct 2026) — the per-file limit then holds at the bucket. */
  presignPut(key: string, mime: string, ttlSec?: number, size?: number): Promise<string | null>;
}

// ---------- fs driver ----------

/** Where the fs driver keeps a blob. Exported because the run mirror
 *  hardlinks straight to it rather than reading and rewriting the bytes. */
export function blobPath(tenant: string, workspace: string, sha: string) {
  return path.join(storeDir(tenant, workspace), "blobs", sha);
}

function fsDriver(tenant: string, workspace: string): Driver {
  const blobs = path.join(storeDir(tenant, workspace), "blobs");
  const at = (key: string) => path.join(blobs, key.split("/").pop()!);
  return {
    kind: "fs",
    async put(key, body) {
      fs.mkdirSync(blobs, { recursive: true });
      const target = at(key);
      // Content-addressed: identical bytes are already there. Skipping the
      // write also keeps mtime stable, which the hardlink mirror relies on.
      if (fs.existsSync(target)) return;
      // A name of its own: two runs saving the same bytes write at once.
      const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        if (Buffer.isBuffer(body)) fs.writeFileSync(tmp, body);
        else {
          await fs.promises.copyFile(body.file, tmp, fs.constants.COPYFILE_FICLONE);
          // The copy takes the file's own permissions; a stored blob has ours.
          fs.chmodSync(tmp, 0o644);
        }
        fs.renameSync(tmp, target);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },
    async get(key, signal) {
      return fs.promises.readFile(at(key), { signal });
    },
    async has(key) {
      return fs.existsSync(at(key));
    },
    async size(key) {
      try {
        const st = fs.statSync(at(key));
        return st.isFile() ? st.size : null;
      } catch {
        return null;
      }
    },
    async open(key, range) {
      const stream = fs.createReadStream(at(key), range ? { start: range.start, end: range.end } : {});
      return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
    },
    async remove(key) {
      fs.rmSync(at(key), { force: true });
    },
    async presignGet() {
      return null;
    },
    async presignPut() {
      return null;
    },
  };
}

// ---------- s3 driver ----------

export interface S3Config {
  endpoint: string;
  bucket: string;
  region: string;
  /** Static keys (R2, or a self-host with an IAM user). Absent: the pod's
   *  role, read from the container credential endpoint — see credentials(). */
  accessKeyId?: string;
  secretAccessKey?: string;
  pathStyle: boolean;
}

/** What signs a request: a key pair, and a session token when the pair is
 *  temporary (a role's). The token rides in every signed request. */
interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** `https://s3.ap-southeast-2.amazonaws.com` → `ap-southeast-2`. Null for
 *  anything else (R2, MinIO), whose region is whatever the env says. */
export function regionOfEndpoint(endpoint: string): string | null {
  const m = /^s3[.-]([a-z]{2}-[a-z]+-\d)\.amazonaws\.com$/.exec(new URL(endpoint).host);
  return m ? m[1] : null;
}

/** True when this process runs under an AWS role handed out through the
 *  container credential endpoint — EKS Pod Identity, ECS, or an IRSA-style
 *  shim. The endpoint is the pod's, and the token file is mounted beside it. */
function containerCredentialsAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.AWS_CONTAINER_CREDENTIALS_FULL_URI || env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI);
}

export function s3Config(env: NodeJS.ProcessEnv = process.env): S3Config | null {
  const endpoint = env.FOLDRUN_S3_ENDPOINT;
  const bucket = env.FOLDRUN_S3_BUCKET;
  const accessKeyId = env.FOLDRUN_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.FOLDRUN_S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket) return null;
  const staticKeys = Boolean(accessKeyId && secretAccessKey);
  // No key and no role is a half-set environment: fall back to fs rather
  // than fail at the first upload (driverFor says why).
  if (!staticKeys && !containerCredentialsAvailable(env)) return null;
  return {
    endpoint: endpoint.replace(/\/+$/, ""),
    bucket,
    // R2 has one region and calls it `auto`. An AWS endpoint names its own;
    // anything else says so in the env.
    region: env.FOLDRUN_S3_REGION ?? regionOfEndpoint(endpoint) ?? "auto",
    ...(staticKeys ? { accessKeyId, secretAccessKey } : {}),
    pathStyle: env.FOLDRUN_S3_PATH_STYLE !== "false",
  };
}

/**
 * The origin the browser reaches the object store at — where a presigned PUT
 * (an upload) and a presigned GET (a video, audio or PDF preview) go — so the
 * dashboard's Content-Security-Policy can name it and nothing wider. Null
 * unless S3 is the driver in force (the same test driverFor makes), or when
 * the address is not a plain http(s) host. It is built by the same function
 * as the signed URLs (bucketHost), so the two cannot drift: path-style gives
 * the endpoint's origin, virtual-hosted gives `https://<bucket>.<host>`.
 * Reads only the environment; it fetches no credentials.
 */
export function storeOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.FOLDRUN_STORAGE_DRIVER !== "s3") return null;
  try {
    const cfg = s3Config(env);
    if (!cfg) return null;
    const u = new URL(bucketHost(cfg).origin);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname || u.hostname.includes("*") || u.origin === "null") return null;
    return u.origin;
  } catch {
    return null; // an endpoint that is not a URL: no source, never a broken one
  }
}

// ---------- credentials ----------
//
// Static keys are used as given. Without them, the process is running under
// an AWS role: EKS Pod Identity (and ECS) publish the role's credentials on a
// link-local HTTP endpoint named by AWS_CONTAINER_CREDENTIALS_FULL_URI, with
// a bearer token read from AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE. They are
// temporary — the reply says when — so they are cached and fetched again a
// few minutes before they run out. This is the SDK's default chain, written
// small: foldrun signs by hand and does not carry the SDK for this.

let cached: (Credentials & { expiresAt: number }) | null = null;
const REFRESH_EARLY_MS = 5 * 60_000;

async function credentials(cfg: S3Config, signal?: AbortSignal): Promise<Credentials> {
  if (cfg.accessKeyId && cfg.secretAccessKey) return { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey };
  if (cached && Date.now() < cached.expiresAt - REFRESH_EARLY_MS) return cached;
  const full = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  const relative = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  const url = full ?? (relative ? `http://169.254.170.2${relative}` : null);
  if (!url) throw new Error("s3: no static key and no container credential endpoint");
  const headers: Record<string, string> = {};
  const tokenFile = process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
  const token = tokenFile ? fs.readFileSync(tokenFile, "utf8").trim() : process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
  if (token) headers.authorization = token;
  const timeout = AbortSignal.timeout(5_000);
  const res = await fetch(url, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!res.ok) throw new Error(`s3: the container credential endpoint answered ${res.status}`);
  const body = (await res.json()) as { AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string };
  if (!body.AccessKeyId || !body.SecretAccessKey) throw new Error("s3: the container credential endpoint returned no key");
  cached = {
    accessKeyId: body.AccessKeyId,
    secretAccessKey: body.SecretAccessKey,
    ...(body.Token ? { sessionToken: body.Token } : {}),
    // No expiry in the reply: treat it as good for an hour, then ask again.
    expiresAt: body.Expiration ? Date.parse(body.Expiration) : Date.now() + 60 * 60_000,
  };
  return cached;
}

/** For tests: forget cached role credentials. */
export function forgetS3Credentials(): void {
  cached = null;
}

// Narrower than crypto.BinaryLike on purpose. BinaryLike also covers views
// over a SharedArrayBuffer, which .update() has never accepted and which
// @types/node 26 finally says so about — the old typings let this compile by
// being vaguer than the runtime. Every caller here passes a string or a
// Buffer, so this is the honest signature, not a workaround.
type Hashable = string | Uint8Array;
const sha256 = (b: Hashable) => crypto.createHash("sha256").update(b).digest("hex");
const hmac = (key: Hashable, data: string) =>
  crypto.createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986. encodeURIComponent leaves !'()* alone and SigV4 does not. */
function uriEncode(s: string, keepSlash = false) {
  const out = encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return keepSlash ? out.replaceAll("%2F", "/") : out;
}

function stamps(now: Date) {
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

function signingKey(cfg: S3Config, creds: Credentials, dateStamp: string) {
  const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, cfg.region);
  const kService = hmac(kRegion, "s3");
  return hmac(kService, "aws4_request");
}

/** Where a key lives, split into the host and the canonical path SigV4 signs. */
function target(cfg: S3Config, key: string) {
  const encoded = uriEncode(key, true);
  const { host, origin } = bucketHost(cfg);
  return { host, origin, canonicalUri: cfg.pathStyle ? `/${cfg.bucket}/${encoded}` : `/${encoded}` };
}

/** The host a request for this bucket goes to: the endpoint's own
 *  (path-style), or `<bucket>.<endpoint host>` (virtual-hosted). Shared by
 *  target() and storeOrigin(). */
function bucketHost(cfg: S3Config): { host: string; origin: string } {
  const url = new URL(cfg.endpoint);
  if (cfg.pathStyle) return { host: url.host, origin: url.origin };
  const host = `${cfg.bucket}.${url.host}`;
  return { host, origin: `${url.protocol}//${host}` };
}

/**
 * A presigned URL — SigV4 in the query string, so the browser (or a run pod)
 * needs no credentials and no SDK, just the link.
 *
 * `extraQuery` carries the response-header overrides. That is where the one
 * security property that matters here comes from: every download is signed
 * with `response-content-disposition: attachment`, so an HTML file an agent
 * wrote can never render as a page on any origin. Without it, "the agent
 * produced a report.html" and "stored XSS" are the same event.
 */
function presign(
  cfg: S3Config,
  creds: Credentials,
  method: "GET" | "PUT",
  key: string,
  ttlSec: number,
  extraQuery: Record<string, string> = {},
  now = new Date(),
  extraHeaders: Record<string, string> = {},
): string {
  const { host, origin, canonicalUri } = target(cfg, key);
  const { amzDate, dateStamp } = stamps(now);
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  // Headers the request must carry exactly as signed. `content-length` on an
  // upload is the one that matters: the store then refuses a body of any
  // other length, so a presigned PUT cannot be used to park 5 GB under a key
  // that was asked for as 2 MB (30 Oct 2026).
  const headers: Record<string, string> = { host, ...Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v])) };
  const signed = Object.keys(headers).sort();

  const query: Record<string, string> = {
    ...extraQuery,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${creds.accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(ttlSec),
    "X-Amz-SignedHeaders": signed.join(";"),
    // A role's credentials are only valid with their token, and the token
    // is part of what is signed.
    ...(creds.sessionToken ? { "X-Amz-Security-Token": creds.sessionToken } : {}),
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k])}`)
    .join("&");

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    signed.map((h) => `${h}:${headers[h].trim()}\n`).join(""),
    signed.join(";"),
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256(canonicalRequest),
  ].join("\n");

  const signature = hmac(signingKey(cfg, creds, dateStamp), stringToSign).toString("hex");
  return `${origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** A body that is not held in memory: read as it is sent. `length` and
 *  `sha256` (hex of the whole body) are needed up front: S3 wants a
 *  Content-Length (it refuses chunked uploads) and the hash is signed. */
export interface S3StreamBody {
  stream: AsyncIterable<Uint8Array>;
  length: number;
  sha256: string;
}

export interface S3RequestOptions {
  /** Sub-resource and list parameters (`uploads`, `uploadId`, `partNumber`,
   *  `prefix`...). Signed in canonical order. An empty value is `name=`. */
  query?: Record<string, string>;
}

/** The header-signed form, for the calls the platform itself makes. */
export async function s3Request(
  cfg: S3Config,
  method: "GET" | "PUT" | "POST" | "DELETE" | "HEAD",
  key: string,
  body?: Buffer | S3StreamBody,
  mime?: string,
  extra: Record<string, string> = {},
  signal?: AbortSignal,
  opts: S3RequestOptions = {},
): Promise<Response> {
  const creds = await credentials(cfg, signal);
  const { host, origin, canonicalUri } = target(cfg, key);
  const { amzDate, dateStamp } = stamps(new Date());
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const streamed = body && !Buffer.isBuffer(body) ? (body as S3StreamBody) : null;
  const payloadHash = streamed ? streamed.sha256 : sha256((body as Buffer | undefined) ?? Buffer.alloc(0));
  const canonicalQuery = Object.keys(opts.query ?? {})
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(opts.query![k])}`)
    .join("&");

  const headers: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(creds.sessionToken ? { "x-amz-security-token": creds.sessionToken } : {}),
    ...(mime ? { "content-type": mime } : {}),
    // range on a streamed read, x-amz-copy-source on a copy. Lower-case,
    // because the canonical form is.
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v])),
  };
  const signed = Object.keys(headers).sort();
  const canonicalHeaders = signed.map((h) => `${h}:${headers[h].trim()}\n`).join("");
  const signedHeaders = signed.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const signature = hmac(signingKey(cfg, creds, dateStamp), stringToSign).toString("hex");

  const res = await fetch(`${origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`, {
    method,
    body: streamed
      ? (Readable.toWeb(Readable.from(streamed.stream, { objectMode: false })) as unknown as BodyInit)
      : ((body as Buffer | undefined) as BodyInit | undefined),
    ...(streamed ? { duplex: "half" } : {}),
    signal,
    headers: {
      ...headers,
      ...(streamed ? { "content-length": String(streamed.length) } : {}),
      Authorization:
        `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  } as RequestInit);
  return res;
}

function s3Driver(cfg: S3Config): Driver {
  const fail = async (res: Response, what: string) => {
    throw new Error(`s3 ${what} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  };
  return {
    kind: "s3",
    async put(key, body, mime) {
      const res = await s3Request(cfg, "PUT", key, Buffer.isBuffer(body) ? body : { length: body.length, sha256: body.sha256, stream: piecesOf(body.file) }, mime);
      if (!res.ok) await fail(res, "put");
    },
    async get(key, signal) {
      const res = await s3Request(cfg, "GET", key, undefined, undefined, {}, signal);
      if (res.status === 404) {
        await res.body?.cancel();
        throw new BlobNotFound(key);
      }
      if (res.status === 403) {
        await res.body?.cancel();
        throw new BlobStoreError("s3 get failed: 403", 403);
      }
      if (!res.ok) await fail(res, "get");
      return Buffer.from(await res.arrayBuffer());
    },
    async has(key) {
      const res = await s3Request(cfg, "HEAD", key);
      return res.ok;
    },
    async size(key) {
      return (await this.head!(key))?.size ?? null;
    },
    async head(key) {
      const res = await s3Request(cfg, "HEAD", key);
      if (res.status === 404) return null;
      if (!res.ok) await fail(res, "head");
      const length = res.headers.get("content-length");
      const size = Number(length);
      const etag = res.headers.get("etag");
      if (!length || !Number.isSafeInteger(size) || size < 0 || !etag) throw new Error("incomplete S3 HEAD response");
      return { size, etag, version: res.headers.get("x-amz-version-id") };
    },
    async open(key, range) {
      const res = await s3Request(cfg, "GET", key, undefined, undefined, range ? { range: `bytes=${range.start}-${range.end}` } : {});
      if (!res.ok || !res.body) await fail(res, "get");
      return res.body as ReadableStream<Uint8Array>;
    },
    async copy(from, to, mime, sourceETag) {
      // CopyObject: the bytes move inside the store, never through here.
      const res = await s3Request(cfg, "PUT", to, undefined, mime, {
        "x-amz-copy-source": `/${cfg.bucket}/${uriEncode(from, true)}`,
        ...(sourceETag ? { "x-amz-copy-source-if-match": sourceETag } : {}),
        ...(mime ? { "x-amz-metadata-directive": "REPLACE" } : {}),
      });
      // S3 can answer 200 with an <Error> body when a copy fails part-way.
      const text = await res.text();
      if (!res.ok || /<Error\b/.test(text)) {
        const error = new Error(`s3 copy failed: ${res.status} ${text.slice(0, 300)}`);
        if (res.status === 412) throw uploadChanged();
        throw error;
      }
    },
    async removePrefix(prefix) {
      const { s3BlobStore } = await import("./s3-blob-store.ts");
      for await (const object of s3BlobStore(cfg).list!(prefix)) {
        await this.remove(object.key);
      }
    },
    async remove(key) {
      const res = await s3Request(cfg, "DELETE", key);
      // 404 on delete is the desired end state, not an error.
      if (!res.ok && res.status !== 404) await fail(res, "delete");
    },
    async presignGet(key, filename, mime, ttlSec = 300, inlineType) {
      // Attachment, unless the caller names a preview type — and then only a
      // type previewType() vouches for, with that type forced, so a stored
      // page can never come back as a page. See presign()'s note.
      const safe = inlineType && PREVIEW_TYPES_SET.has(inlineType) ? inlineType : null;
      return presign(cfg, await credentials(cfg), "GET", key, ttlSec, {
        "response-content-disposition": contentDisposition(safe ? "inline" : "attachment", filename),
        "response-content-type": safe ?? mime,
      });
    },
    async presignPut(key, _mime, ttlSec = 600, size) {
      return presign(cfg, await credentials(cfg), "PUT", key, ttlSec, {}, new Date(), size === undefined ? {} : { "content-length": String(size) });
    },
  };
}

/**
 * The Content-Disposition a presigned GET asks the store to send back. The
 * store echoes it as a header, and header values are bytes: a raw "報告.pdf"
 * comes back mangled or refused. RFC 6266: an ASCII `filename` for old
 * clients, the exact name percent-encoded as UTF-8 in `filename*`.
 */
export function contentDisposition(type: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/g, "_");
  const exact = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${exact}`;
}

/**
 * The driver in force. `fs` unless S3 is both selected and configured —
 * a half-set environment falls back rather than failing at the first upload,
 * because a dashboard that boots and stores locally beats one that 500s.
 */
export function driverFor(tenant: string, workspace: string): Driver {
  if (process.env.FOLDRUN_STORAGE_DRIVER === "s3") {
    const cfg = s3Config();
    if (cfg) return s3Driver(cfg);
  }
  return fsDriver(tenant, workspace);
}

// ---------- the per-workspace lock ----------
//
// The index is read, changed and written back by writers in DIFFERENT pods:
// the web pod (uploads, registerUpload, deleteFile) and the worker (a run's
// harvest) share the data volume. So an in-process mutex is not enough; the
// lock has to hold across processes. It is `lockFileExclusive`'s mechanism
// (`<file>.lock` opened O_EXCL — NFS 4.1 and EFS honour it) with three
// differences this module needs:
//
//   async     it waits with a timer, so a busy lock never blocks the event loop
//             (the sync one parks the thread with Atomics.wait);
//   fenced    the lock file holds a token and release only removes its own, so
//             a holder whose lock was taken over as stale cannot delete the new
//             holder's lock;
//   renewed   the holder touches the lock while it works, so the stale limit
//             only ever means "the holder died", not "the holder is slow".
//
// Core has no database, so a Postgres advisory lock is not available here;
// phase 2 replaces this index (and so this lock) with rows.
//
// The lock lives BESIDE the store directory, not in it, so a workspace delete
// or rename (which removes or moves that directory) cannot pull it out from
// under its own holder.

const LOCK_STALE_MS = 30_000;
const LOCK_RENEW_MS = 5_000;
const LOCK_WAIT_MS = 30_000;
const lockQueues = new Map<string, Promise<unknown>>();
const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function lockFile(tenant: string, workspace: string) {
  assertSafeName(tenant, "tenant");
  assertSafeName(workspace, "workspace");
  return path.join(dataRoot(), tenant, STORAGE_DIR, `.${workspace}.lock`);
}

/** Only one reaper may decide that a lock is stale. Recheck after taking
 * the reaper lock: a competing reaper may have removed the dead holder and
 * a writer may already own the original name. A reaper which itself dies
 * leaves a lock recoverable by exactly the same protocol. */
async function clearStale(file: string): Promise<void> {
  const release = await takeFileLock(file + ".reap");
  try {
    const current = fs.statSync(file, { throwIfNoEntry: false });
    if (current && Date.now() - current.mtimeMs > LOCK_STALE_MS) fs.unlinkSync(file);
  } finally { release(); }
}

async function takeFileLock(file: string): Promise<() => void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = `${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeSync(fd, token);
      fs.closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) {
          await clearStale(file);
          continue;
        }
      } catch {
        continue; // released between the open and the stat
      }
      if (Date.now() > deadline) throw Object.assign(new Error("the file store is busy — another change is being saved; try again"), { status: 503 });
      await nap(15 + Math.floor(Math.random() * 20));
    }
  }
  const renew = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch {
      // gone: release() notices
    }
  }, LOCK_RENEW_MS);
  renew.unref();
  return () => {
    clearInterval(renew);
    try {
      if (fs.readFileSync(file, "utf8") === token) fs.rmSync(file, { force: true });
    } catch {
      // already gone
    }
  };
}

/**
 * Run `fn` as the only writer of this workspace's file index, in this process
 * and every other one on the volume. Callers of the same workspace in this
 * process queue on a promise chain first, so they do not poll the file against
 * each other. Keep `fn` to index work and blob bookkeeping; bytes a caller
 * already holds are uploaded BEFORE taking the lock (a blob is immutable and
 * named by its hash, so that is safe) and then confirmed present inside it.
 */
export async function withFileStoreLock<T>(tenant: string, workspace: string, fn: () => Promise<T>): Promise<T> {
  if (!fileStoreEnabled()) return fn();
  const port = records(tenant, workspace);
  if (port) return port.lock(`storage:${tenant}/${workspace}`, fn);
  return withFileLock(lockFile(tenant, workspace), fn);
}

/** The same lock for any path: `file` is the lock file itself (its directory
 *  is created). Used by the local RevisionStore, which keeps its own state
 *  beside the data it guards. */
export async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = lockQueues.get(file) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const release = await takeFileLock(file);
    try {
      return await fn();
    } finally {
      release();
    }
  });
  lockQueues.set(file, run);
  try {
    return await run;
  } finally {
    if (lockQueues.get(file) === run) lockQueues.delete(file);
  }
}

// ---------- the store ----------

/**
 * Record bytes the platform already holds. Used by the upload route on the fs
 * driver and by the run harvest on both.
 */
/**
 * trigger: storage — tell the flows watching a prefix that files landed.
 * Called after an index write, never before: a flow that starts on a file
 * must find the file there. Dynamic import, because the queue imports the
 * runner, which imports this module.
 */
async function announceFiles(tenant: string, workspace: string, paths: string[], by: string): Promise<void> {
  try {
    const { fireStorageTriggers } = await import("./triggers.ts");
    await fireStorageTriggers(tenant, workspace, paths, by);
  } catch (err) {
    opsError("trigger.storage_failed", err, { tenant, workspace });
  }
}

function uploadEvent(path: string, by: string, id: string = crypto.randomUUID()): UploadEvent {
  return { id, path, by, arrivedAt: Date.now(), delivered: [] };
}

export function uploadEvents(tenant: string, workspace: string): UploadEvent[] {
  const docs = records(tenant, workspace)?.docs;
  return docs ? docs.list(tenant, workspace, UPLOAD_EVENTS).map(row => row.data as UploadEvent)
    : Object.values(readIndex(tenant, workspace, true).events ?? {});
}

export async function drainUploadEvents(tenant: string, workspace: string, id?: string) {
  const port = records(tenant, workspace);
  const due = (event: UploadEvent) => !event.stopped && (event.nextAttempt ?? 0) <= Date.now();
  for (const pending of uploadEvents(tenant, workspace)) {
    if ((id && pending.id !== id) || !due(pending)) continue;
    const deliver = async () => {
      const event = uploadEvents(tenant, workspace).find(e => e.id === pending.id);
      if (!event || !due(event)) return;
      const save = (done: boolean) => withFileStoreLock(tenant, workspace, async () => {
        if (port?.docs) {
          if (done) port.docs.drop(tenant, workspace, UPLOAD_EVENTS, event.id);
          else port.docs.put(tenant, workspace, UPLOAD_EVENTS, event.id, event);
        } else {
          const index = readIndex(tenant, workspace, true);
          if (!index.events?.[event.id]) return;
          if (done) delete index.events[event.id];
          else index.events[event.id] = event;
          writeIndex(tenant, workspace, index);
        }
      });
      const { fireStorageTriggers } = await import("./triggers.ts");
      try {
        await fireStorageTriggers(tenant, workspace, [event.path], event.by, {
          ...event, ack: async flow => { event.delivered.push(flow); await save(false); },
        });
      } catch (err) {
        event.attempts = (event.attempts ?? 0) + 1;
        if (event.attempts >= 5) event.stopped = { at: new Date().toISOString(), reason: err instanceof Error ? err.message : String(err) };
        else event.nextAttempt = Date.now() + 60_000 * 2 ** (event.attempts - 1);
        await save(false);
        throw err;
      }
      await save(true);
    };
    try {
      if (port) await port.lock("storage-event:" + pending.id, deliver);
      else await withFileLock(path.join(storeDir(tenant, workspace), ".delivery-locks", pending.id), deliver);
    } catch (err) { opsError("trigger.storage_failed", err, { tenant, workspace }); }
  }
}

/** The host's say on what an upload adds to the project's store, in bytes
 *  (distinct blobs, as the quota counts them): asked after the limits, under
 *  the store's lock before anything is named. A throw refuses the upload with
 *  that error (the hosted platform: storage past the plan once the top-ups
 *  cannot pay another day). One with a `status` under 500 is a refusal, and
 *  a registered object it refuses is removed; any other (the host could not
 *  answer) leaves the object for a retry. */
export type StorageAdmit = (addedBytes: number) => Promise<void>;

export async function putFile(
  tenant: string,
  workspace: string,
  rel: string,
  body: Buffer,
  by: string,
  opts: { admit?: StorageAdmit; mime?: string; filesApi?: boolean; createOnly?: boolean; expectedOwner?: fs.Stats } = {},
): Promise<FileRecord> {
  // A person's upload. A run's harvest writes through putFileQuietly, into a
  // workspace that was there when the run began.
  requireWorkspace(tenant, workspace);
  const event = by.startsWith("run:") ? undefined : uploadEvent(assertFilePath(rel), by);
  const record = await putFileQuietly(tenant, workspace, rel, body, by, { event, expectedOwner: opts.expectedOwner, createOnly: opts.createOnly, ...(opts.admit ? { admit: opts.admit } : {}), ...(opts.mime ? { mime: opts.mime } : {}), ...(opts.filesApi ? { filesApi: true } : {}) });
  // A run's copy-back announces once, for all its files, from harvestFiles.
  if (event) await drainUploadEvents(tenant, workspace, event.id);
  return record;
}

/** A save given up because another run here made it (putFileQuietly, `unless`). */
class NotNeeded extends Error {}

/** From this size a run's file is saved, and brought, a piece at a time. */
const PIECEWISE_BYTES = 8 * 1024 * 1024;

/** Opened when first read, closed when done or given up. */
async function* piecesOf(file: string): AsyncGenerator<Uint8Array> {
  yield* fs.createReadStream(file, { highWaterMark: 256 * 1024 }) as AsyncIterable<Buffer>;
}

const SAVE_COPY = "foldrun-save-";
let sweptSaveCopiesAt = -Infinity;

/** A folder for a private copy of a file while it is checked and kept. The
 *  caller removes it. Those a killed process left are removed here, at most
 *  once an hour: older than any save takes. */
export function saveCopyDir(): string {
  sweepSaveCopies();
  return fs.mkdtempSync(path.join(os.tmpdir(), SAVE_COPY));
}

function sweepSaveCopies(): void {
  const now = Date.now();
  if (now - sweptSaveCopiesAt < 3600_000) return;
  sweptSaveCopiesAt = now;
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      if (!/^foldrun-save-[A-Za-z0-9]{6}$/.test(name)) continue;
      const dir = path.join(os.tmpdir(), name);
      try {
        const st = fs.lstatSync(dir);
        if (st.isDirectory() && Date.now() - st.mtimeMs > 6 * 3600_000) fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* another process's, or gone already */ }
    }
  } catch { /* nothing to sweep */ }
}

/** The bytes of a file as they are now, to be checked and saved: read whole
 *  when small, else a copy of our own, since a run may write the file while it
 *  goes up. `use` gets them with their hash; the copy goes when it is done. */
async function withBody<T>(file: string, use: (body: Buffer | FileBody, sha: string) => Promise<T>): Promise<T> {
  if (fs.statSync(file).size < PIECEWISE_BYTES) {
    const bytes = fs.readFileSync(file);
    return use(bytes, sha256(bytes));
  }
  const dir = saveCopyDir();
  try {
    const copy = path.join(dir, "body");
    if (!(await copySteady(file, copy))) throw Object.assign(new Error(`ENOENT: no such file, open '${file}'`), { code: "ENOENT", path: file });
    const sha = await hashFile(copy);
    await warmFileSha(file); // it is compared again under the store's lock
    return await use({ file: copy, length: fs.statSync(copy).size, sha256: sha }, sha);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function putFileQuietly(
  tenant: string,
  workspace: string,
  rel: string,
  body: Buffer | FileBody,
  by: string,
  opts: { event?: UploadEvent; baseline?: string | null; secret?: string | null; admit?: StorageAdmit; mime?: string; filesApi?: boolean; createOnly?: boolean; expectedOwner?: fs.Stats;
    /** Called under the lock once the file is stored: a delete waits for it.
     *  False: these bytes were already stored under this name. */
    onStored?: (fresh: boolean) => void;
    /** Asked under the lock before anything is named: true gives the save up
     *  with NotNeeded. */
    unless?: () => boolean;
    /** Another stored version these bytes may be made from, beside `baseline`. */
    orFrom?: string } = {},
): Promise<FileRecord> {
  const dir = workspaceDir(tenant, workspace);
  // A long-running producer can pin the project before it starts work.
  const owner = opts.expectedOwner ?? fs.statSync(dir);
  if (opts.expectedOwner) checkOwner();
  const norm = assertNotReserved(assertFilePath(rel));
  if (!opts.filesApi) assertNotApiFiles(norm);
  const mime = typeOf(norm, opts.mime);
  if (body.length > maxBytes()) {
    throw new Error(`${norm} is ${Math.round(body.length / 1e6)}MB — the limit is ${maxBytes() / 1e6}MB`);
  }
  const sha = Buffer.isBuffer(body) ? sha256(body) : body.sha256;
  const driver = driverFor(tenant, workspace);
  const key = blobKey(tenant, workspace, sha);
  // A cheap look before the bytes move; the check inside the lock is the one
  // that counts, this one only saves uploading what will be refused.
  if (opts.baseline === undefined) {
    const seen = readIndex(tenant, workspace);
    assertNoNameClash(seen.files, norm);
    const before = seen.files.find((f) => f.path === norm);
    // What it adds counted by distinct blobs, as registerUpload does: bytes
    // another name still holds do not leave with a replaced file (Codex).
    // One snapshot for both numbers (Codex r5).
    const projected = bytesOf([...seen.files.filter((f) => f.path !== norm), { sha, size: body.length }]);
    const added = projected - bytesOf(seen.files);
    if (before?.sha !== sha && projected > quotaBytes() && added > 0) {
      throw new Error(`project file quota exceeded (${quotaBytes() / 1e6}MB)`);
    }
    // Before the bytes move too, so a refused upload usually costs no upload;
    // the check under the lock below is the one that counts. A refusal while
    // the index moved under it was judged on a stale delta: the locked check
    // decides instead (Codex r5).
    if (opts.admit && before?.sha !== sha && added > 0) {
      try {
        await opts.admit(added);
      } catch (err) {
        if (JSON.stringify(readIndex(tenant, workspace).files) === JSON.stringify(seen.files)) throw err;
      }
    }
  }
  function checkOwner() {
    requireWorkspace(tenant, workspace);
    publication.check?.(tenant, workspace);
    const live = fs.statSync(dir);
    if (owner.dev !== live.dev || owner.ino !== live.ino || owner.birthtimeMs !== live.birthtimeMs) {
      throw Object.assign(new Error("Project changed during upload"), { status: 409 });
    }
  }
  // A concurrent collection can unlink the canonical blob before publication.
  // If so, repeat the PUT outside the lock.
  for (let attempt = 0; attempt < 3; attempt++) {
    checkOwner();
    await driver.put(key, body, mime);
    const result = await withFileStoreLock(tenant, workspace, publish);
    if (result) return result;
  }
  throw new Error("The uploaded blob could not be confirmed in storage");

  async function publish(): Promise<FileRecord | undefined> {
    try { checkOwner(); }
    catch (err) {
      await collectLocked(tenant, workspace, sha);
      throw err;
    }
    if (opts.unless?.()) {
      await collectLocked(tenant, workspace, sha);
      throw new NotNeeded();
    }
    if (!await driver.has(key)) return;
    const index = readIndex(tenant, workspace, true);
    let target = norm;
    const current = index.files.find(f => f.path === norm);
    if (opts.createOnly && current) {
      await collectLocked(tenant, workspace, sha);
      throw Object.assign(new Error("File already exists"), {status:409});
    }
    if (opts.baseline !== undefined && current?.sha !== sha &&
        (((current?.sha ?? null) !== opts.baseline && (!current || current.sha !== opts.orFrom)) || conflictingPath(index.files, norm))) {
      // Derive a flat name so even a maximum-length original fits. Replays
      // reuse their copy, and a user who claimed the name keeps their bytes.
      const stem = "run-conflict-" + sha256(Buffer.from(JSON.stringify([by, norm, sha])));
      for (let suffix = 0; ; suffix++) {
        target = suffix ? stem + "-" + suffix : stem;
        const occupied = index.files.find(f => f.path === target || f.path.startsWith(target + "/"));
        if (!occupied || (occupied.path === target && occupied.by === by && occupied.sha === sha)) break;
      }
    }
    assertNoNameClash(index.files, target);
    const previous = index.files.find((f) => f.path === target);
    if (previous?.sha === sha) {
      // Same bytes, same name: nothing happened, unless this run has just
      // found a secret in them that the record does not say yet.
      if (!opts.secret || previous.secret) {
        if (opts.event) indexPut(tenant, workspace, index, previous, undefined, opts.event);
        opts.onStored?.(false);
        return previous;
      }
      const marked = { ...previous, secret: opts.secret };
      indexPut(tenant, workspace, index, marked);
      opts.onStored?.(false);
      return marked;
    }

    const next = [...index.files.filter((f) => f.path !== target), { sha, size: body.length }];
    const added = bytesOf(next) - bytesOf(index.files);
    const projected = usedBytes(tenant, workspace) + added;
    if (projected > quotaBytes() && added > 0) {
      // Nothing names the blob we just put unless another record already does.
      if (!index.files.some((f) => f.sha === sha)) await driver.remove(key).catch(() => {});
      throw new Error(`project file quota exceeded (${quotaBytes() / 1e6}MB)`);
    }
    // The host's say on what it adds now, under the lock: a concurrent
    // upload that landed since the look above is counted (Codex review).
    if (opts.admit && added > 0) {
      try {
        await opts.admit(added);
      } catch (err) {
        if (!index.files.some((f) => f.sha === sha)) await driver.remove(key).catch(() => {});
        throw err;
      }
    }
    const record: FileRecord = {
      path: target,
      sha,
      size: body.length,
      mime,
      updatedAt: new Date().toISOString(),
      by,
      ...(opts.secret ? { secret: opts.secret } : {}),
    };
    indexPut(tenant, workspace, index, record, undefined, opts.event);
    opts.onStored?.(true);
    if (previous) await collectLocked(tenant, workspace, previous.sha);
    return record;
  }
}

// Both the bucket lifecycle and the ticket registry bound abandoned uploads.
export const STORAGE_UPLOADS_DOC = "storage-uploads";
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

function stagingPrefix(tenant: string, workspace: string) {
  return `upload-staging/${tenant}/${workspace}/`;
}

function readTickets(tenant: string, workspace: string, index: Index): UploadTickets {
  const port = records(tenant, workspace);
  if (!port) return index.uploads ?? {};
  if (!port.docs) throw new Error("the records store cannot track signed uploads");
  return (port.docs.get(tenant, workspace, STORAGE_UPLOADS_DOC, workspace) as UploadTickets | undefined) ?? {};
}

function saveTickets(tenant: string, workspace: string, index: Index, uploads: UploadTickets) {
  const port = records(tenant, workspace);
  if (port) {
    if (!port.docs) throw new Error("the records store cannot track signed uploads");
    port.docs.put(tenant, workspace, STORAGE_UPLOADS_DOC, workspace, uploads);
  } else {
    writeIndex(tenant, workspace, { ...index, uploads });
  }
}

// Old clients return only the signed tuple. Sequence preserves issuance order
// even for two URLs issued in one millisecond and stored in a JSONB object.
function latestUploadId(uploads: UploadTickets, path: string, sha: string, size: number) {
  const now = Date.now();
  let latest: UploadTicket | undefined;
  let id: string | undefined;
  for (const [key, ticket] of Object.entries(uploads)) {
    if (ticket.path !== path || ticket.sha !== sha || ticket.size !== size || ticket.consumed || ticket.expiresAt <= now) continue;
    if (!latest || (ticket.sequence ?? 0) > (latest.sequence ?? 0) ||
        (ticket.sequence === latest.sequence && ticket.expiresAt >= latest.expiresAt)) {
      latest = ticket;
      id = key;
    }
  }
  return id;
}

function ticketFor(uploads: UploadTickets, id: string, norm: string, sha: string, size: number) {
  const ticket = uploads[id];
  if (!ticket || ticket.expiresAt <= Date.now() || ticket.path !== norm || ticket.sha !== sha ||
      (ticket.size !== undefined && ticket.size !== size)) {
    throw Object.assign(new Error("no matching upload id — request a new upload URL"), { status: 400 });
  }
  return ticket;
}

async function streamSha256(reader: ReadableStreamDefaultReader<Uint8Array>, expectedSize: number): Promise<string> {
  let size = 0;
  const hash = crypto.createHash("sha256");
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (size !== expectedSize) throw uploadChanged();
        return hash.digest("hex");
      }
      size += value.byteLength;
      if (size > expectedSize) {
        await reader.cancel();
        throw uploadChanged();
      }
      hash.update(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function uploadChanged() {
  return Object.assign(new Error("upload changed during verification — retry registration"), { status: 409 });
}

// Pin the inode across hashing and lock acquisition. The pathname may be
// removed, replaced, or edited through a hard link while we're waiting.
async function verifyLocalUpload(file: string) {
  const handle = await fs.promises.open(file, "r").catch((err) => {
    if (err.code === "ENOENT") throw new Error("no object at that key — the upload did not complete");
    throw err;
  });
  try {
    const before = await handle.stat({ bigint: true });
    const size = Number(before.size);
    const digest = size > maxBytes() ? null
      : await streamSha256(Readable.toWeb(handle.createReadStream({ autoClose: false })).getReader(), size);
    return {
      size,
      digest,
      close: () => handle.close(),
      confirm() {
        const now = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
        if (!now || before.dev !== now.dev || before.ino !== now.ino || before.size !== now.size ||
            before.mtimeNs !== now.mtimeNs || before.ctimeNs !== now.ctimeNs) throw uploadChanged();
      },
    };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/** HEAD avoids copying oversized objects. The conditional copy freezes exactly
 *  those bytes with server-controlled metadata, including Content-Encoding. */
async function snapshotUpload(driver: Driver, source: string, prefix: string, mime: string) {
  const object = await driver.head!(source);
  if (!object) throw Object.assign(new Error("no staged upload — PUT the file before registering it"), { status: 400 });
  if (object.size > maxBytes()) return { size: object.size, snapshot: null };
  const snapshot = `${prefix}snapshots/${crypto.randomUUID()}`;
  await driver.copy!(source, snapshot, mime, object.etag);
  return { size: object.size, snapshot };
}

// Another path can legitimately replace the shared blob with identical bytes.
// Verify its contents, then confirm that both the receipt and blob still match.
async function retryCommittedUpload(driver: Driver, tenant: string, workspace: string, norm: string, sha: string, size: number, id: string) {
  const key = blobKey(tenant, workspace, sha);
  const canonical = await driver.head!(key);
  if (!canonical || canonical.size !== size || canonical.size > maxBytes()) throw uploadChanged();
  const digest = await streamSha256((await driver.open(key)).getReader(), size);
  if (digest !== sha) throw uploadChanged();
  const record = await withFileStoreLock(tenant, workspace, async () => {
    requireWorkspace(tenant, workspace);
    publication.check?.(tenant, workspace);
    const index = readIndex(tenant, workspace);
    const ticket = ticketFor(readTickets(tenant, workspace, index), id, norm, sha, size);
    const previous = index.files.find(f => f.path === norm);
    const current = await driver.head!(key);
    if (!ticket.consumed || previous?.sha !== sha || previous.size !== size ||
        current?.size !== size || current.etag !== canonical.etag || current.version !== canonical.version) throw uploadChanged();
    await driver.remove(stagingPrefix(tenant, workspace) + id).catch(() => {});
    return previous;
  });
  await drainUploadEvents(tenant, workspace, id);
  return record;
}

/** Register a signed PUT by promoting its verified snapshot. Local registrations
 *  retain their legacy measured-size semantics. */
export async function registerUpload(
  tenant: string,
  workspace: string,
  rel: string,
  sha: string,
  claimed: number,
  by: string,
  opts: { admit?: StorageAdmit; uploadId?: string } = {},
): Promise<FileRecord> {
  const norm = assertNotApiFiles(assertNotReserved(assertFilePath(rel)));
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error("expected a sha256");
  requireWorkspace(tenant, workspace);
  const driver = driverFor(tenant, workspace);
  const key = blobKey(tenant, workspace, sha);
  const prefix = stagingPrefix(tenant, workspace);
  // Resolve the ticket and take its snapshot under the same workspace lock.
  const attempt = driver.kind === "s3" ? await withFileStoreLock(tenant, workspace, async () => {
    requireWorkspace(tenant, workspace);
    const uploads = readTickets(tenant, workspace, readIndex(tenant, workspace, true));
    const id = opts.uploadId === undefined ? latestUploadId(uploads, norm, sha, claimed) : opts.uploadId;
    if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
      throw Object.assign(new Error("expected an upload id — request a new upload URL"), { status: 409 });
    }
    const ticket = ticketFor(uploads, id, norm, sha, claimed);
    const stage = prefix + id;
    const upload = ticket.consumed ? null : await snapshotUpload(driver, stage, prefix, mimeFor(norm));
    return { id, stage, upload };
  }) : null;
  if (attempt && !attempt.upload) return retryCommittedUpload(driver, tenant, workspace, norm, sha, claimed, attempt.id);
  const stage = attempt?.stage;
  const local = attempt ? null : await verifyLocalUpload(blobPath(tenant, workspace, sha));
  const snapshot = attempt?.upload?.snapshot;
  const size = attempt?.upload?.size ?? local!.size;
  try {
    const digest = snapshot ? await streamSha256((await driver.open(snapshot)).getReader(), size) : local?.digest;
    const record = await withFileStoreLock(tenant, workspace, async () => {
      requireWorkspace(tenant, workspace);
      publication.check?.(tenant, workspace);
      const index = readIndex(tenant, workspace, true);
      assertNoNameClash(index.files, norm);
      const previous = index.files.find((f) => f.path === norm);
      const referenced = index.files.some((f) => f.sha === sha);
      local?.confirm();
      const uploads = attempt ? readTickets(tenant, workspace, index) : undefined;
      const ticket = attempt && uploads && ticketFor(uploads, attempt.id, norm, sha, claimed);
      if (ticket?.consumed) return null;
      const record: FileRecord = {
        path: norm,
        sha,
        size,
        mime: mimeFor(norm),
        updatedAt: new Date().toISOString(),
        by,
      };
      const files = [...index.files.filter((f) => f.path !== norm), record];
      // putFile's two limits, on the real length. A refused object is removed:
      // nothing names it, so it would sit in the bucket unreachable and billed —
      // unless a record already names these bytes, which are then not ours to drop.
      const removeRefused = async () => {
        if (stage) await driver.remove(stage).catch(() => {});
        if (local && !referenced) {
          local.confirm();
          await driver.remove(key).catch(() => {});
        }
      };
      const refuse = async (message: string): Promise<never> => {
        await removeRefused();
        throw Object.assign(new Error(message), { status: 400 });
      };
      if (size > maxBytes()) {
        await refuse(`${norm} is ${Math.round(size / 1e6)}MB — the limit is ${maxBytes() / 1e6}MB`);
      }
      if (bytesOf(files) > quotaBytes() && bytesOf(files) > bytesOf(index.files)) {
        await refuse(`project file quota exceeded (${quotaBytes() / 1e6}MB)`);
      }
      if (stage && size !== claimed) await refuse("uploaded bytes do not match the claimed size");
      if (digest !== sha) await refuse("uploaded bytes do not match the claimed sha256");
      // The host's say, on the length the store reported, after the limits:
      // refused, the object goes as any refused one does.
      if (opts.admit) {
        const added = bytesOf(files) - bytesOf(index.files);
        if (added > 0) {
          try {
            await opts.admit(added);
          } catch (err) {
            // A refusal removes it, as any refused object; a host that could
            // not answer leaves it, so the same registration can be retried.
            const status = (err as { status?: unknown })?.status;
            if (typeof status === "number" && status < 500) await removeRefused();
            throw err;
          }
        }
      }
      local?.confirm();
      if (snapshot) await driver.copy!(snapshot, key);
      if (ticket) ticket.consumed = true;
      indexPut(tenant, workspace, index, record, uploads, uploadEvent(norm, by, attempt?.id));
      if (previous && previous.sha !== sha) await collectLocked(tenant, workspace, previous.sha);
      if (stage) await driver.remove(stage).catch(() => {});
      return record;
    });
    // Keep a failed verification attached to this registration while the
    // finally block removes its snapshot.
    if (!record) return await retryCommittedUpload(driver, tenant, workspace, norm, sha, claimed, attempt!.id);
    await drainUploadEvents(tenant, workspace, attempt?.id);
    return record;
  } finally {
    await local?.close();
    if (snapshot) await driver.remove(snapshot).catch(() => {});
  }
}

export async function readFileBytes(
  tenant: string,
  workspace: string,
  rel: string,
): Promise<Buffer | null> {
  const record = getFile(tenant, workspace, rel);
  if (!record) return null;
  return driverFor(tenant, workspace).get(blobKey(tenant, workspace, record.sha));
}

/** A stored file's real length, from the store — a stat or a HEAD, never a
 *  read. Null when there is no such record or no object behind it. */
export async function storedSize(tenant: string, workspace: string, rel: string): Promise<number | null> {
  const record = getFile(tenant, workspace, rel);
  if (!record) return null;
  return driverFor(tenant, workspace).size(blobKey(tenant, workspace, record.sha));
}

/**
 * A stored file as a stream, with its real length — for a route that passes
 * the bytes on (a download, a public link) rather than reading them whole
 * into memory. Null when there is no such record or no object behind it.
 * `range` is inclusive and must lie inside the file (storedSize first, then
 * byteRange, when the caller honours a Range header).
 */
/** The bytes of exactly this record's version, by its hash: what a caller
 *  that checked the record (its mark, FOL-808) reads, so a newer version
 *  saved in between is never what it hands out. Null when the blob is gone. */
export async function readRecordBytes(tenant: string, workspace: string, record: FileRecord, signal?: AbortSignal): Promise<Buffer | null> {
  const driver = driverFor(tenant, workspace);
  const key = blobKey(tenant, workspace, record.sha);
  // Collected since the record was read (a replace or a delete): not found.
  try {
    return await driver.get(key, signal);
  } catch (err) {
    if (err instanceof BlobNotFound || (driver.kind === "fs" && (err as NodeJS.ErrnoException).code === "ENOENT")) return null;
    throw err;
  }
}

/** The stored length of exactly this record's version. */
export async function recordSize(tenant: string, workspace: string, record: FileRecord): Promise<number | null> {
  return driverFor(tenant, workspace).size(blobKey(tenant, workspace, record.sha));
}

/** openFile for exactly this record's version (see readRecordBytes). */
export async function openRecord(
  tenant: string,
  workspace: string,
  record: FileRecord,
  range?: { start: number; end: number } | null,
): Promise<{ size: number; body: ReadableStream<Uint8Array> } | null> {
  const driver = driverFor(tenant, workspace);
  const key = blobKey(tenant, workspace, record.sha);
  const size = await driver.size(key);
  if (size === null) return null;
  return { size, body: await driver.open(key, range ?? undefined) };
}

export async function openFile(
  tenant: string,
  workspace: string,
  rel: string,
  range?: { start: number; end: number } | null,
): Promise<{ record: FileRecord; size: number; body: ReadableStream<Uint8Array> } | null> {
  const record = getFile(tenant, workspace, rel);
  if (!record) return null;
  const driver = driverFor(tenant, workspace);
  const key = blobKey(tenant, workspace, record.sha);
  const size = await driver.size(key);
  if (size === null) return null;
  return { record, size, body: await driver.open(key, range ?? undefined) };
}

/** Rename index keys together, retaining blob identity and all access metadata. */
export async function renameStoragePath(tenant: string, workspace: string, source: string, destination: string, dryRun = false) {
  const checked = (rel: string) => {
    const norm = assertFilePath(rel);
    assertNotApiFiles(assertNotReserved(norm.toLowerCase()));
    return norm;
  };
  const from = checked(source);
  const to = checked(destination);
  const folded = to.toLowerCase();
  if (folded === from.toLowerCase() || folded.startsWith(from.toLowerCase() + "/")) {
    throw Object.assign(new Error("destination overlaps the source"), { status: 409 });
  }
  requireWorkspace(tenant, workspace);
  return withFileStoreLock(tenant, workspace, async () => {
    requireWorkspace(tenant, workspace);
    const index = readIndex(tenant, workspace, true);
    const moves = index.files.filter(f => f.path === from || f.path.startsWith(from + "/"))
      .map(f => ({ from: f.path, to: checked(to + f.path.slice(from.length)) }));
    if (!moves.length) throw Object.assign(new Error("no such storage path"), { status: 404 });
    if (index.files.some(f => {
      const key = f.path.toLowerCase();
      return key === folded || key.startsWith(folded + "/") || folded.startsWith(key + "/");
    })) throw Object.assign(new Error("destination already exists"), { status: 409 });
    // The plain storage/ tree is a cache read by runs and legacy shares. Drop
    // only old indexed files. If the process stops before the index commit,
    // the old index can materialize them again from the same immutable blobs.
    const mirrors: string[] = [];
    const projectDir = workspaceDir(tenant, workspace);
    for (const m of moves) {
      for (const rel of [m.from, m.to]) {
        let full = projectDir;
        for (const part of [STORAGE_DIR, ...rel.split("/")]) {
          full = path.join(full, part);
          const stat = fs.lstatSync(full, {throwIfNoEntry:false});
          if (!stat) break;
          if (stat.isSymbolicLink()) throw new Error("illegal file path: storage mirror contains a symbolic link");
          if (full === path.join(projectDir, STORAGE_DIR, rel)) {
            if (rel === m.to || !stat.isFile()) throw Object.assign(new Error("storage mirror path already exists"), {status:409});
            mirrors.push(full);
          } else if (!stat.isDirectory()) throw Object.assign(new Error("storage mirror parent is a file"), {status:409});
        }
      }
    }
    if (!dryRun) {
      const port = records(tenant, workspace);
      for (const mirror of mirrors) fs.unlinkSync(mirror);
      for (const m of moves) dropCopy(projectDir, m.from);
      if (port) {
        if (!port.fileRename) throw new Error("storage index does not support atomic rename");
        port.fileRename(tenant, workspace, moves);
      } else {
        const paths = new Map(moves.map(m => [m.from, m.to]));
        writeIndex(tenant, workspace, { ...index, files: index.files.map(f => ({ ...f, path: paths.get(f.path) ?? f.path })) });
      }
    }
    return { moves };
  });
}

export async function deleteFile(tenant: string, workspace: string, rel: string): Promise<boolean> {
  const norm = assertNotReserved(assertFilePath(rel));
  return withFileStoreLock(tenant, workspace, async () => {
    const index = readIndex(tenant, workspace, true);
    const record = index.files.find((f) => f.path === norm);
    if (!record) return false;
    indexRemove(tenant, workspace, index, norm);
    await collectLocked(tenant, workspace, record.sha);
    // The run mirror is a cache of the index, so it follows the index.
    // Other machines drop theirs before their next run (dropDeletedCopies).
    const project = workspaceDir(tenant, workspace);
    fs.rmSync(path.join(project, STORAGE_DIR, norm), { force: true });
    dropCopy(project, norm);
    return true;
  });
}

/** Drop a blob once the last record naming it is gone. The caller holds the
 *  workspace lock: the reference check and the delete are one step, and a put
 *  that is about to name this blob waits for the lock and then confirms the
 *  blob is present before it does (putFileQuietly), so neither can strand the
 *  other. */
async function collectLocked(tenant: string, workspace: string, sha: string) {
  try {
    // Strict: an index that could not be read names nothing, and the bytes
    // another file still needs would go.
    if (readIndex(tenant, workspace, true).files.some((f) => f.sha === sha)) return;
    await driverFor(tenant, workspace).remove(blobKey(tenant, workspace, sha));
  } catch {
    // A leaked blob costs storage; a delete that throws mid-request costs the
    // user their action. The index is already correct, so this is the safe
    // side to fail on.
  }
}

/** A link the browser can follow, or null when the route must stream it. */
export async function downloadUrl(
  tenant: string,
  workspace: string,
  record: FileRecord,
  opts: { inline?: boolean } = {},
): Promise<string | null> {
  const inlineType = opts.inline ? previewType(record.path) ?? undefined : undefined;
  // A Files API object that expires is streamed, never signed: a link signed
  // for five minutes must not outlive its expiry (Codex review).
  if (/^api-files\/file_[a-z2-7]{24}_x[0-9a-z]{1,11}\/[^/]+$/.test(record.path)) return null;
  return driverFor(tenant, workspace).presignGet(
    blobKey(tenant, workspace, record.sha),
    path.basename(record.path),
    record.mime,
    300,
    inlineType,
  );
}

/**
 * The types a stored file may be shown as, rather than saved: pictures,
 * video, audio and PDF, by extension. None of them runs script in a page —
 * SVG is left out for exactly that reason, and so is anything HTML-shaped.
 * Null means "download it".
 */
const PREVIEW_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".jfif": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif",
  ".bmp": "image/bmp", ".ico": "image/x-icon", ".cur": "image/x-icon", ".apng": "image/apng",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/mp4", ".mkv": "video/x-matroska",
  ".ogv": "video/ogg", ".3gp": "video/3gpp", ".3gpp": "video/3gpp", ".3g2": "video/3gpp2", ".mpg": "video/mpeg", ".mpeg": "video/mpeg", ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".m4r": "audio/mp4", ".m4b": "audio/mp4", ".aac": "audio/aac",
  ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg", ".flac": "audio/flac", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".weba": "audio/webm",
  ".pdf": "application/pdf", ".ai": "application/pdf",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
};
const PREVIEW_TYPES_SET = new Set(Object.values(PREVIEW_TYPES));
export function previewType(rel: string): string | null {
  return PREVIEW_TYPES[path.extname(rel).toLowerCase()] ?? null;
}

/** The signed URL for callers that register by path, sha and size. */
export async function uploadUrl(
  tenant: string,
  workspace: string,
  rel: string,
  sha: string,
  size?: number,
  opts: { admit?: StorageAdmit } = {},
): Promise<string | null> {
  return (await uploadTicket(tenant, workspace, rel, sha, size, opts))?.url ?? null;
}

/** The PUT URL and its registration id. On fs the client sends the bytes to putFile. */
export async function uploadTicket(
  tenant: string,
  workspace: string,
  rel: string,
  sha: string,
  size?: number,
  opts: { admit?: StorageAdmit } = {},
): Promise<{ url: string; uploadId: string } | null> {
  const norm = assertNotApiFiles(assertNotReserved(assertFilePath(rel)));
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error("expected a sha256");
  requireWorkspace(tenant, workspace);
  const driver = driverFor(tenant, workspace);
  return withFileStoreLock(tenant, workspace, async () => {
    requireWorkspace(tenant, workspace);
    publication.check?.(tenant, workspace);
    const index = readIndex(tenant, workspace, true);
    // The limits, before a byte moves, and the length signed into the URL so
    // the bucket refuses any other (30 Oct 2026). registerUpload checks the
    // real object again; this is what keeps an oversized one from ever landing
    // — an object that is PUT and never registered was otherwise unbounded.
    assertNoNameClash(index.files, norm);
    if (size !== undefined) {
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error("size must be the file's length in bytes, a whole number above 0");
      if (size > maxBytes()) throw new Error(`${norm} is ${Math.round(size / 1e6)}MB — the limit is ${maxBytes() / 1e6}MB`);
      const files = index.files;
      const next = [...files.filter((f) => f.path !== norm), { sha, size }];
      if (bytesOf(next) > quotaBytes() && bytesOf(next) > bytesOf(files)) {
        throw new Error(`project file quota exceeded (${quotaBytes() / 1e6}MB)`);
      }
      // The host's say, before a URL is signed; without a size, registerUpload
      // asks it on the measured length.
      const added = bytesOf(next) - bytesOf(files);
      if (opts.admit && added > 0) await opts.admit(added);
    }
    if (driver.kind === "fs") return null;
    const uploads = readTickets(tenant, workspace, index);
    const now = Date.now();
    let sequence = 1;
    for (const [id, ticket] of Object.entries(uploads)) {
      if (ticket.expiresAt <= now) delete uploads[id];
      else sequence = Math.max(sequence, (ticket.sequence ?? 0) + 1);
    }
    const uploadId = crypto.randomUUID();
    const url = await driver.presignPut(stagingPrefix(tenant, workspace) + uploadId, mimeFor(norm), undefined, size);
    if (!url) throw new Error("object store did not sign the upload");
    uploads[uploadId] = { path: norm, sha, size, sequence, expiresAt: now + UPLOAD_TTL_MS };
    saveTickets(tenant, workspace, index, uploads);
    return { url, uploadId };
  });
}

// ---------- a workspace deleted or renamed ----------

/** The store's directory for a name, without the workspace check —
 *  for the two calls below, which run when the folder is gone or moving. */
function storeDirOf(tenant: string, workspace: string): string | null {
  if (!fileStoreEnabled()) return null;
  return storeDir(tenant, workspace);
}

/**
 * Unpublish the file index, then drain the project-owned object prefixes (30 Oct 2026). Called when a workspace is deleted — the store is kept
 * by name beside the folder, so it used to outlive it: the files stayed
 * downloadable under the old name, public links kept serving them, and a new
 * workspace given the same name inherited them. Failed bucket deletions propagate so the project operation can retry.
 */
export async function purgeWorkspaceStorage(tenant: string, workspace: string): Promise<void> {
  if (!fileStoreEnabled()) return;
  return withFileStoreLock(tenant, workspace, () => purgeUnlocked(tenant, workspace));
}

async function purgeUnlocked(tenant: string, workspace: string): Promise<void> {
  const dir = storeDirOf(tenant, workspace);
  const port = records(tenant, workspace);
  if (!dir) return;
  const driver = driverFor(tenant, workspace);
  port?.docs?.drop(tenant, workspace, STORAGE_UPLOADS_DOC, null);
  if (port) for (const f of port.fileList(tenant, workspace)) port.fileDelete(tenant, workspace, f.path);
  fs.rmSync(indexPath(tenant, workspace), { force: true });
  if (driver.kind === "s3") {
    // These two prefixes belong exclusively to this project. The remaining
    // keys are the cleanup manifest, including blobs never added to the index.
    await driver.removePrefix!(stagingPrefix(tenant, workspace));
    await driver.removePrefix!(blobKey(tenant, workspace, ""));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Move a workspace's stored files to its new name (30 Oct 2026). A rename
 * used to move the folder only: the renamed workspace lost its files, and
 * the old name kept them for whoever took it next.
 *
 * On fs the blobs live under the store's directory, so moving the directory
 * is the whole move. On s3 an object's key carries the workspace name, so
 * every object is copied first; only once all copies landed does the index
 * move and the old objects go. A copy that fails leaves the store under the
 * old name, whole, and throws — the caller can put the folder back.
 *
 * Whatever a store under the new name held is dropped first: it belonged to a
 * workspace of that name that no longer exists, never to this one.
 */
export async function moveWorkspaceStorage(tenant: string, from: string, to: string, prepared = false): Promise<void> {
  if (!fileStoreEnabled() || from === to) return;
  // Both names, in a fixed order: an upload to the NEW name must not land in a
  // store this call is about to replace, and two crossing renames must not
  // each hold one lock and wait for the other.
  const [first, second] = [from, to].sort();
  return withFileStoreLock(tenant, first, () => withFileStoreLock(tenant, second, () => moveUnlocked(tenant, from, to, prepared)));
}

async function moveUnlocked(tenant: string, from: string, to: string, prepared: boolean): Promise<void> {
  const src = storeDirOf(tenant, from);
  const dest = storeDirOf(tenant, to);
  if (!src || !dest || src === dest) return;
  const port = records(tenant, from);
  // Whatever a store under the new name held belonged to a workspace of that
  // name that no longer exists. (The file index has not moved yet: it moves
  // below, after the bytes, so rows under `to` are that stale store's.)
  if (!prepared) await purgeUnlocked(tenant, to);
  const driver = driverFor(tenant, from);
  if (driver.kind === "s3") await driver.removePrefix!(stagingPrefix(tenant, from));
  port?.docs?.drop(tenant, from, STORAGE_UPLOADS_DOC, null);
  if (!fs.existsSync(/*turbopackIgnore: true*/ src) && !(port && port.fileList(tenant, from).length)) {
    // A retry after the index moved: the old objects may go. With no file under
    // either name the index may have been lost, so the objects are kept.
    if (prepared && driver.kind === "s3" && port?.fileList(tenant, to).length) await driver.removePrefix!(blobKey(tenant, from, ""));
    return;
  }
  const shas = driver.kind === "fs" ? [] : [...new Set(readIndex(tenant, from).files.map((f) => f.sha))];
  if (shas.length && !driver.copy) throw new Error(`the ${driver.kind} store cannot move files to a new project name`);
  for (const sha of shas) await driver.copy!(blobKey(tenant, from, sha), blobKey(tenant, to, sha));
  if (!port) {
    const index = readIndex(tenant, from);
    if (index.uploads) {
      delete index.uploads;
      writeIndex(tenant, from, index);
    }
  }
  if (fs.existsSync(/*turbopackIgnore: true*/ src)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
  }
  // The index follows the bytes, once they are all across.
  port?.fileMove(tenant, from, to, prepared);
  if (prepared && driver.kind === "s3") await driver.removePrefix!(blobKey(tenant, from, ""));
  else for (const sha of shas) await driver.remove(blobKey(tenant, from, sha)).catch(() => {});
}

// ---------- the run mirror ----------

/**
 * Put the workspace's files on disk under `<workspace>/storage/`, where a run
 * copies them into its container like any other directory.
 *
 * On the fs driver this is a copy of the blob, a clone where the filesystem
 * can make one (APFS, XFS, Btrfs). It was a hard link until 24 Dec 2026: a
 * program that wrote its file in place then changed the stored bytes, and
 * every other file with the same ones. On s3 it is a download, and the mirror
 * is a cache — a second run over the same files fetches nothing.
 *
 * A copy whose file was deleted or renamed on another machine goes first
 * (dropDeletedCopies), so a run is never handed it. Nothing else is pruned: a
 * file the index does not know and this machine never noted as a copy is work
 * not saved yet, another live run's included.
 *
 * `opts.unsaved` names the other runs that may have work here not saved yet:
 * an edit of theirs to a stored file is kept (keepUnsaved), not written over.
 */
export async function materializeFiles(tenant: string, workspace: string, baseline?: Record<string, string>, opts: MaterializeOptions = {}): Promise<string[]> {
  if (!fileStoreEnabled()) return [];
  const project = workspaceDir(tenant, workspace);
  adoptLegacyFilesDir(project);
  const root = path.join(project, STORAGE_DIR);
  const driver = driverFor(tenant, workspace);
  const brought: string[] = [];
  // The Files API's objects are not a run's files (F1): a copy here could
  // outlive the file's expiry or delete, and serve a share's fallback. Any
  // copy an older build made goes, on every machine that stages a run.
  fs.rmSync(path.join(root, "api-files"), { recursive: true, force: true });

  // Strict: an index that cannot be read must not look like one whose every
  // file was deleted. Pruned in the same tick as the read, and before anything
  // is placed: a stale file may sit where a folder now goes. The notes are
  // listed first, so a file another process saves in between is in the index.
  // The large files compared below are hashed before either is read, a piece at
  // a time. No wait may come between the notes, the index and what is done by
  // them: another run's work landing meanwhile would be taken for a stale copy,
  // or an older version handed out after a newer one was saved.
  await warmFileShas(new Set([...listCopies(project), ...readIndex(tenant, workspace, true).files].map((f) => path.join(root, f.path))));
  const copies = listCopies(project);
  const files = readIndex(tenant, workspace, true).files;
  // No index file at all is a lost store, not deletes (those leave an index).
  if (records(tenant, workspace) || fs.existsSync(indexPath(tenant, workspace))) dropDeletedCopies(project, copies, new Set(files.map((f) => f.path)));

  /** Bring one file, or leave a live run's edit of it where it is. */
  const bring = async (record: FileRecord): Promise<KeptEdit | null> => {
    const target = path.join(root, record.path);
    // Same size is not proof — a date bumped by a day is the same length
    // as the date before it. Confirm by hash, as the harvest does, before
    // trusting the mirror: a stale copy here rides into the pod, and the
    // harvest then writes it back over the upload that should have won.
    if (holds(target, record)) {
      noteCopy(project, record.path, record.sha);
      // A hard link to the blob, as older releases made them.
      if (driver.kind === "fs" && fs.statSync(target).nlink > 1) placeWhole(project, target, (tmp) => fs.copyFileSync(target, tmp, fs.constants.COPYFILE_FICLONE));
      return null;
    }
    const key = blobKey(tenant, workspace, record.sha);
    const large = driver.kind !== "fs" && record.size >= PIECEWISE_BYTES;
    const bytes = driver.kind === "fs" || large ? null : await driver.get(key);
    // A large one comes to a file beside storage/, never whole in memory.
    const came = large ? copyTemp(project) : null;
    try {
      if (came) await pipeline(Readable.fromWeb((await driver.open(key)) as never), fs.createWriteStream(came));
      const kept = await keepUnsaved(tenant, workspace, record, opts);
      if (kept) return kept;
      // From here nothing is awaited: what keepUnsaved saw is what is replaced.
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const blob = blobPath(tenant, workspace, record.sha);
      if (!bytes && !came) fs.accessSync(blob); // gone: fail before the older copy goes
      // The older copy goes first: under the new note it would pass for work.
      // The note goes down before the bytes: a copy without its note would pass
      // for a run's work once it is deleted.
      fs.rmSync(target, { force: true });
      noteCopy(project, record.path, record.sha);
      if (came) placeCame(came, target);
      else placeWhole(project, target, (tmp) => (bytes ? fs.writeFileSync(tmp, bytes) : fs.copyFileSync(blob, tmp, fs.constants.COPYFILE_FICLONE)));
      brought.push(record.path);
      return null;
    } finally {
      if (came) fs.rmSync(came, { force: true });
    }
  };

  for (const listed of files) {
    // A run's held inputs are staged into its own step, never mirrored; nor
    // are the Files API's objects (removed whole above).
    if (isReservedPath(listed.path) || isApiFilesPath(listed.path)) continue;
    let record: FileRecord | undefined = listed;
    for (let attempt = 0; record; attempt++) {
      try {
        const edit = await bring(record);
        const from = edit ? edit.madeFrom : record.sha;
        if (baseline && from) baseline[record.path] = from;
        // The run's own edit is its own to save.
        if (opts.kept && edit && !edit.own) opts.kept[record.path] = edit.sha;
        break;
      } catch (err) {
        // Deleted or replaced since the index was read, and its bytes with it:
        // go by the index as it is now. Anything else is a store that failed.
        const now = readIndex(tenant, workspace, true).files.find((f) => f.path === listed.path);
        if (now?.sha === record.sha || attempt >= 4) throw err;
        if (!now) {
          const sha = copySha(project, listed.path);
          if (sha) dropDeletedCopies(project, [{ path: listed.path, sha }], new Set());
        }
        record = now;
      }
    }
  }
  fs.mkdirSync(root, { recursive: true });
  return brought;
}

/** A run whose files in storage/ on this machine are not saved yet, and what
 *  it was handed. */
export interface UnsavedRun {
  id: string;
  /** path → the stored version it was handed, or its edit was made from. */
  handed: Record<string, string>;
  /** path → another run's unsaved edit it found there (MaterializeOptions.kept). */
  kept?: Record<string, string>;
  /** The run now starting: picked up again, and its own save failed. */
  self?: boolean;
}

/** An unsaved edit left on disk: its sha, and the stored version it was made
 *  from (null: none that is known). */
interface KeptEdit {
  sha: string;
  madeFrom: string | null;
  own: boolean;
}

export interface MaterializeOptions {
  /** Asked only when a file here is neither the stored one nor a noted copy. */
  unsaved?: () => Promise<UnsavedRun[]>;
  /** Filled with path → sha of each other run's edit left in place: what this
   *  run finds there, and does not save unless it changes (HarvestOptions.kept).
   *  `baseline` has the stored version the edit was made from. */
  kept?: Record<string, string>;
  /** A live run's edit was saved beside a newer stored version of the file. */
  onKept?: (kept: { path: string; as: string; runId: string }) => void;
}

function shaOnDisk(file: string): string | null {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? knownFileSha(file) ?? hashFileSync(file) : null;
}

/** Is this file the stored one? One that cannot be read (its mode) is not
 *  known to be. */
function holds(file: string, record: FileRecord): boolean {
  try {
    return fs.statSync(file).size === record.size && shaOnDisk(file) === record.sha;
  } catch {
    return false;
  }
}

/** What is at a path, for telling one edit from another: its sha, or its stamp
 *  when it cannot be read. */
function editOnDisk(file: string): string | null {
  try {
    return shaOnDisk(file);
  } catch {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    return st ? `unread:${st.ino}:${st.size}:${st.mtimeMs}` : null;
  }
}

/** What is on disk where `record` goes may be another live run's unsaved edit.
 *  Made to the version still stored, it stays where it is and is returned.
 *  Where the store has moved on it is saved beside it, under the name that
 *  run's own save would give it. null: the file may be replaced. */
async function keepUnsaved(tenant: string, workspace: string, record: FileRecord, opts: MaterializeOptions): Promise<KeptEdit | null> {
  if (!opts.unsaved) return null;
  const project = workspaceDir(tenant, workspace);
  const target = path.join(project, STORAGE_DIR, record.path);
  for (;;) {
    const here = editOnDisk(target);
    const note = copySha(project, record.path);
    if (!here || here === record.sha || here === note) return null;
    // A run that did not find it there may have written it. Of several, the
    // one handed the version it was made from: the last one brought here, or
    // the stored one, since an older run's edit was set aside when that came.
    const may = (await opts.unsaved()).filter((r) => r.handed[record.path] !== here && r.kept?.[record.path] !== here);
    if (editOnDisk(target) !== here) continue; // written again meanwhile
    // An edit a run found there and built on counts too, once it is stored.
    const from = note ?? record.sha;
    const owner = may.find((r) => r.handed[record.path] === from || r.kept?.[record.path] === from) ?? may[0];
    if (!owner) return null;
    const madeFrom = note ?? (owner.kept?.[record.path] === record.sha ? record.sha : owner.handed[record.path] ?? null);
    const edit: KeptEdit = { sha: here, madeFrom, own: owner.self === true };
    if (madeFrom === record.sha) return edit;
    let fresh = false;
    try {
      const by = `run:${owner.id}`;
      // This process may not hold that run's secrets, so nothing says it is clean.
      const saved = await withBody(target, async (body, sha) => sha !== here ? "changed" as const : putFileQuietly(tenant, workspace, record.path, body, by, {
        baseline: madeFrom,
        secret: "the run’s secrets could not be checked when this file was saved",
        onStored: (isNew) => { fresh = isNew; },
        unless: () => copySha(project, record.path) === here, // its own run just did
      }).catch((err) => {
        if (err instanceof NotNeeded) return null;
        throw err;
      }));
      if (saved === "changed") continue; // written again meanwhile
      if (saved) opts.onKept?.({ path: record.path, as: saved.path, runId: owner.id });
      if (saved && fresh) await announceFiles(tenant, workspace, [saved.path], by);
    } catch (err) {
      opsError("storage.unsaved_edit_kept", err, { tenant, workspace });
      return edit; // not saved, so not replaced
    }
    if (editOnDisk(target) === here) return null;
  }
}

/** Put a downloaded file in place: renamed, or copied when storage/ is a disk
 *  of its own. */
function placeCame(came: string, target: string): void {
  try {
    fs.renameSync(came, target);
  } catch {
    try {
      fs.copyFileSync(came, target);
    } catch (err) {
      if (fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) fs.rmSync(target, { force: true });
      throw err;
    }
  }
}

/** Put a file in place in one step: half a file would not match its note.
 *  `fill` writes the bytes to the path it is given. */
function placeWhole(project: string, target: string, fill: (file: string) => void): void {
  let tmp: string | undefined;
  try {
    tmp = copyTemp(project);
    fill(tmp);
    fs.renameSync(tmp, target);
  } catch {
    // storage/ on a disk of its own, or no place for a temporary file.
    if (tmp) fs.rmSync(tmp, { force: true });
    try {
      fill(target);
    } catch (err) {
      if (fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) fs.rmSync(target, { force: true });
      throw err;
    }
  }
}

/** Remove this machine's copies of files the index no longer has: deleted or
 *  renamed on another machine. Only a file still holding the very bytes it was
 *  noted with (storage-copies.ts); anything else there is unsaved work. */
function dropDeletedCopies(project: string, copies: { path: string; sha: string }[], stored: ReadonlySet<string>): void {
  const root = path.join(project, STORAGE_DIR);
  for (const copy of copies) {
    if (stored.has(copy.path)) continue;
    try {
      const target = path.join(root, assertFilePath(copy.path));
      const st = fs.lstatSync(target, { throwIfNoEntry: false });
      if (st) {
        // Never through a link a run left on the way.
        const parent = path.dirname(target);
        if (!st.isFile() || fs.realpathSync(parent) !== path.join(fs.realpathSync(root), path.relative(root, parent))) continue;
        if (shaOnDisk(target) !== copy.sha) {
          dropCopy(project, copy.path); // work now, whatever bytes come next
          continue;
        }
        fs.unlinkSync(target);
        // An emptied folder may be where a file now goes.
        for (let dir = parent; dir !== root && !fs.readdirSync(dir).length; dir = path.dirname(dir)) fs.rmdirSync(dir);
      }
      dropCopy(project, copy.path);
    } catch (err) {
      // Its note stays, so the harvest still does not save it.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") dropCopy(project, copy.path); // a file where its folder was: the copy is gone
      else opsError("storage.stale_copy_kept", err);
    }
  }
}

/** path → sha of every stored file: what `storage/` holds once
 *  materializeFiles has run. A run keeps it to tell its own writes from the
 *  files it was handed. */
export function storageBaseline(tenant: string, workspace: string): Record<string, string> {
  if (!fileStoreEnabled()) return {};
  return Object.fromEntries(readIndex(tenant, workspace).files.filter((f) => !isReservedPath(f.path)).map((f) => [f.path, f.sha]));
}

/** Mark every file a run saved with these bytes, and say which it marked. Never
 *  a person's upload: the same bytes there say nothing about this run. */
async function markStored(tenant: string, workspace: string, sha: string, secret: string): Promise<string[]> {
  return withFileStoreLock(tenant, workspace, async () => {
    const found = readIndex(tenant, workspace, true).files.filter((f) => f.sha === sha && !f.secret && f.by.startsWith("run:") && !isReservedPath(f.path));
    for (const f of found) indexPut(tenant, workspace, readIndex(tenant, workspace, true), { ...f, secret });
    return found.map((f) => f.path);
  });
}

async function checked(opts: HarvestOptions, body: Buffer | FileBody): Promise<string | null> {
  if (Buffer.isBuffer(body)) return opts.check ? opts.check(body) : null;
  if (opts.checkFile) return opts.checkFile(body.file);
  return opts.check ? opts.check(await fs.promises.readFile(body.file)) : null;
}

/** How harvestFiles saves what a run left in storage/. */
export interface HarvestOptions {
  changedFrom?: Record<string, string>;
  /** path → sha of other runs' unsaved edits this run found on disk: theirs to
   *  save while they are unchanged (MaterializeOptions.kept). */
  kept?: Record<string, string>;
  /** FOL-808: is there a secret in these bytes? Why, or null. A file it
   *  names is saved with the mark (see FileRecord.secret). */
  check?: (bytes: Buffer) => Promise<string | null>;
  /** The same for a file too large to hold. Without it `check` is given the
   *  whole of it. */
  checkFile?: (file: string) => Promise<string | null>;
  /** Whether `check` can tell that an existing mark's secret is gone; a
   *  file already marked that it cannot recheck keeps its mark. Default:
   *  every mark is rechecked. */
  knows?: (mark: string) => boolean;
  /** Refuse a file past the size limit before reading it (the write would
   *  refuse it anyway, after a check of every byte). */
  maxFirst?: boolean;
}

/**
 * Take what the run left in `storage/` back into the store, stamped with the
 * run that wrote it.
 *
 * Compares against the index rather than a pre-run snapshot: the mirror is
 * derived from the index, so anything on disk that the index does not already
 * describe with the same size and hash is new work, unless it is this machine's
 * own copy of a file since deleted, renamed or replaced (storage-copies.ts).
 */
export async function harvestFiles(
  tenant: string,
  workspace: string,
  by: string,
  opts: HarvestOptions = {},
): Promise<{ saved: string[]; errors: string[]; marked: { path: string; why: string }[] }> {
  if (!fileStoreEnabled()) return { saved: [], errors: [], marked: [] };
  const project = workspaceDir(tenant, workspace);
  adoptLegacyFilesDir(project);
  const root = path.join(project, STORAGE_DIR);
  if (!fs.existsSync(root)) return { saved: [], errors: [], marked: [] };

  // Hashed before the index is read, as in materializeFiles: a file is noted as
  // a copy below by an index no wait has made old.
  await warmFileShas(readIndex(tenant, workspace).files.map((f) => path.join(root, f.path)));
  const known = new Map(readIndex(tenant, workspace).files.map((f) => [f.path, f]));
  const saved: string[] = [];
  const announce: string[] = [];
  const errors: string[] = [];
  const marked: { path: string; why: string }[] = [];

  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue; // a symlink out of the tree is not a file
      out.push(abs);
    }
  };
  walk(root);

  for (const abs of out) {
    const rel = path.relative(root, abs).replaceAll("\\", "/");
    // A killed Generate writer can leave its unpublished temporary file.
    if (/^\.generate-[a-zA-Z0-9]{6}\/output$/.test(rel)) continue;
    try {
      const norm = assertFilePath(rel);
      const stat = fs.statSync(abs);
      const previous = known.get(norm);
      if (previous && previous.size === stat.size) {
        // Same size is not proof, so confirm by hash before skipping a write.
        if (shaOnDisk(abs) === previous.sha) {
          noteCopy(project, norm, previous.sha);
          continue;
        }
      }
      // Only what the run itself changed: a file still holding the bytes it
      // was handed is not this run's work, and the index may have moved on
      // since (an upload while the run was going) — that must win.
      if (opts.maxFirst && stat.size > maxBytes()) throw new Error(`${norm} is ${Math.round(stat.size / 1e6)}MB — the limit is ${maxBytes() / 1e6}MB`);
      await withBody(abs, async (body, sha) => {
        if (opts.changedFrom && opts.changedFrom[norm] === sha) return;
        if (opts.kept?.[norm] === sha) return;
        // A check that cannot finish marks the file all the same: the mark only
        // narrows who reads it, and an unchecked file is not known to be clean.
        let why = await checked(opts, body).catch(() => "it could not be checked for secrets");
        // Bytes this machine brought from the store or already saved to it: the
        // index moved on since (a delete or an upload elsewhere), and that wins.
        // Only after the check: another run here may have saved this run's file
        // under a conflict name, without the secret this run knows is in it.
        // Never saved again, even when the index still has it: a delete landing
        // before that save would be undone by it.
        const alreadySaved = async () => {
          if (why) for (const p of await markStored(tenant, workspace, sha, why)) marked.push({ path: p, why });
        };
        if (copySha(project, norm) === sha) {
          await alreadySaved();
          return;
        }
        // An edit by a run that does not hold the secret a mark names proves
        // nothing about it being gone: the mark stays.
        if (!why && previous?.secret && opts.knows && !opts.knows(previous.secret)) why = previous.secret;
        let fresh = false;
        const record = await putFileQuietly(tenant, workspace, norm, body, by, {
          secret: why,
          baseline: opts.changedFrom ? (Object.hasOwn(opts.changedFrom, norm) ? opts.changedFrom[norm] : null) : undefined,
          // The edit this run found there may be stored by now, by its own run.
          orFrom: opts.kept?.[norm],
          onStored: (isNew) => {
            // Saved, under this name or as a conflict copy: from here on the file
            // on disk is a copy. After the save, never before: a note for bytes
            // that were not stored would lose them. And only while they are what
            // is there: another run may have brought the index's version back.
            if (shaOnDisk(abs) === sha) noteCopy(project, norm, sha);
            fresh = isNew;
          },
          // The same, for a run that saved it while these bytes went up; and if
          // it was deleted since, the file and its note are both gone. An edit of
          // a version this run was handed is work all the same: kept beside it.
          unless: () => copySha(project, norm) === sha ||
            (!fs.existsSync(abs) && opts.changedFrom !== undefined && !Object.hasOwn(opts.changedFrom, norm)),
        }).catch((err) => {
          if (err instanceof NotNeeded) return null;
          throw err;
        });
        if (!record) {
          await alreadySaved();
          return;
        }
        // The run that stored it says so; one that found it stored does not.
        if (fresh) announce.push(record.path);
        saved.push(record.path);
        if (record.path !== norm) errors.push(`${norm} changed during the run; saved run output as ${record.path}`);
        if (why) marked.push({ path: record.path, why });
      });
    } catch (err) {
      // Removed since the walk: deleted, or pruned by a run starting here.
      const e = err as NodeJS.ErrnoException;
      if (e?.code === "ENOENT" && e.path === abs) continue;
      errors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (announce.length) await announceFiles(tenant, workspace, announce, by);
  return { saved, errors, marked };
}
