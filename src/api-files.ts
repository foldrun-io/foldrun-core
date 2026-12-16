// The Files API in Anthropic's shape (`/v1/files`), laid over a project's own
// storage (owner, 16 Dec 2026: "build what files is missing as we already
// have the storage"; plan foldrun-infra docs/anthropic-api-plan.md, F1).
//
// A file is one stored record at `api-files/<id>/<filename>`: the id is the
// folder, so there is no table to keep in step with the store, and the file
// shows on the project's Storage page like any other. An expiry asked at
// upload is folded into the id (`file_<rand>_x<unix seconds, base36>`), so
// nothing else holds it; a caller treats the id as opaque, as Anthropic's
// docs say. Past it the file is gone at every door (storage.ts
// isExpiredApiFile). Everything else (size, type, quota, the storage price, the lock,
// the blob) is the store's own.

import crypto from "node:crypto";
import { deleteFile, expiredApiFiles, listStorage, mimeFor, type FileRecord } from "./storage.ts";

/** The folder every Files object lives under, in the project's storage. */
export const API_FILES_DIR = "api-files";

/** Anthropic's bounds on `expires_in_seconds`: one hour to ninety days. */
export const EXPIRES_MIN_S = 3600;
export const EXPIRES_MAX_S = 7_776_000;

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const ID_RE = /^file_([a-z2-7]{24})(?:_x([0-9a-z]{1,11}))?$/;

/** A fresh id, with the expiry folded in when one is given (unix seconds). */
export function newFileId(expiresAt?: number): string {
  const bytes = crypto.randomBytes(24);
  let rand = "";
  for (const b of bytes) rand += B32[b & 31];
  return expiresAt === undefined ? `file_${rand}` : `file_${rand}_x${Math.floor(expiresAt).toString(36)}`;
}

/** The id's parts, or null when it is not one of ours (never throws: an id
 *  comes from a caller). `expiresAt` is unix seconds, null when it never
 *  expires. */
export function parseFileId(id: unknown): { id: string; expiresAt: number | null } | null {
  if (typeof id !== "string") return null;
  const m = ID_RE.exec(id);
  if (!m) return null;
  if (m[2] === undefined) return { id, expiresAt: null };
  const at = parseInt(m[2], 36);
  // Inside what a Date can hold (±8.64e12 ms): a folder named so by hand
  // must not make every list throw in toISOString (Codex review).
  return Number.isSafeInteger(at) && at <= 8_640_000_000 ? { id, expiresAt: at } : null;
}

/** The id a stored path is the file of, or null for any other path. */
export function fileIdOfPath(rel: string): string | null {
  const parts = rel.split("/");
  if (parts.length !== 3 || parts[0] !== API_FILES_DIR) return null;
  return parseFileId(parts[1]) ? parts[1] : null;
}

export function apiFilePath(id: string, filename: string): string {
  return `${API_FILES_DIR}/${id}/${filename}`;
}

/** Characters Anthropic refuses in a file name, beside C0 controls. */
const FORBIDDEN = /[<>:"|?*\\/\u0000-\u001f\u007f]/;

/** A short extension for a type the store knows by its extension, for a
 *  part sent with no file name or none on it. */
const EXT_OF: Record<string, string> = {
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/markdown": ".md",
  "application/json": ".json",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

/**
 * The name a file is kept under: the last part of what the upload said (as
 * Anthropic keeps it), `unnamed` plus the type's extension when there is
 * none. Throws a 400 for a name Anthropic would refuse (1–255 characters,
 * none of `<>:"|?*\/`, no control characters).
 */
export function fileNameOf(raw: string | null | undefined, type: string | null | undefined): string {
  const given = (raw ?? "").replaceAll("\\", "/").split("/").pop()!.trim();
  const ext = EXT_OF[(type ?? "").split(";")[0].trim().toLowerCase()] ?? "";
  // A name given is kept as given (README stays README; its declared type is
  // kept beside it by the store). Only a part with no name gets one.
  const name = given || `unnamed${ext}`;
  if (name === "." || name === ".." || name.length > 255 || Buffer.byteLength(name) > 255 || FORBIDDEN.test(name)) {
    throw Object.assign(new Error(`invalid file name: it must be 1–255 characters, with none of < > : " | ? * \\ / or control characters`), { status: 400 });
  }
  return name;
}

/** Anthropic's FileMetadata. */
export interface ApiFileObject {
  type: "file";
  id: string;
  created_at: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  downloadable: boolean;
  expires_at: string | null;
}

/** The object for a stored record, or null when the record is not a Files
 *  object. Every file is downloadable: it is the team's own storage, readable
 *  on the Storage page anyway. */
export function apiFileObject(record: FileRecord): ApiFileObject | null {
  const id = fileIdOfPath(record.path);
  if (!id) return null;
  const parsed = parseFileId(id)!;
  return {
    type: "file",
    id,
    created_at: record.updatedAt,
    filename: record.path.slice(API_FILES_DIR.length + id.length + 2),
    mime_type: record.mime || mimeFor(record.path),
    size_bytes: record.size,
    downloadable: true,
    expires_at: parsed.expiresAt === null ? null : new Date(parsed.expiresAt * 1000).toISOString(),
  };
}

/** Past its expiry. The store no longer finds it (storage.ts
 *  isExpiredApiFile); this is the same test on the object. */
export function isExpired(obj: Pick<ApiFileObject, "expires_at">, now = Date.now()): boolean {
  return obj.expires_at !== null && Date.parse(obj.expires_at) <= now;
}

/** The project's Files objects, newest first (ties by id), with the records
 *  they stand for. An expired one is gone from the list, as from the store. */
export function listApiFiles(tenant: string, workspace: string): { record: FileRecord; file: ApiFileObject }[] {
  // One clock: the store already leaves out what has expired by now.
  const out: { record: FileRecord; file: ApiFileObject }[] = [];
  for (const record of listStorage(tenant, workspace)) {
    if (!record.path.startsWith(`${API_FILES_DIR}/`)) continue;
    const file = apiFileObject(record);
    if (file) out.push({ record, file });
  }
  // One id is one folder, and only the Files API writes under api-files/
  // (storage.ts assertNotApiFiles): one record each. Kept as a guard.
  const seen = new Set<string>();
  const sorted = out.sort((a, b) => a.file.created_at.localeCompare(b.file.created_at) || a.record.path.localeCompare(b.record.path));
  const one = sorted.filter((x) => (seen.has(x.file.id) ? false : (seen.add(x.file.id), true)));
  return one.sort((a, b) => b.file.created_at.localeCompare(a.file.created_at) || b.file.id.localeCompare(a.file.id));
}

/** One file by its id, or null (not ours, never uploaded, deleted, or
 *  expired). */
export function findApiFile(tenant: string, workspace: string, id: unknown): { record: FileRecord; file: ApiFileObject } | null {
  if (!parseFileId(id)) return null;
  return listApiFiles(tenant, workspace).find((x) => x.file.id === id) ?? null;
}

/** An opaque cursor past one listed file: `page_` + its time and id. */
export function pageAfter(file: Pick<ApiFileObject, "created_at" | "id">): string {
  return `page_${Buffer.from(`${file.created_at}|${file.id}`).toString("base64url")}`;
}

/** The files after a cursor (newest first), or null for a cursor that is
 *  not ours. */
export function afterPage<T extends { file: ApiFileObject }>(all: T[], page: string): T[] | null {
  if (!page.startsWith("page_")) return null;
  const raw = Buffer.from(page.slice(5), "base64url").toString("utf8");
  const bar = raw.indexOf("|");
  if (bar < 0) return null;
  const at = raw.slice(0, bar);
  const id = raw.slice(bar + 1);
  if (!parseFileId(id) || Number.isNaN(Date.parse(at))) return null;
  return all.filter((x) => x.file.created_at < at || (x.file.created_at === at && x.file.id < id));
}

/** How many expired files one request deletes on its way. */
export const SWEEP_PER_CALL = 20;

/** Deletes the project's expired Files objects, so their bytes stop
 *  counting against its quota. Run when the Files API lists or uploads; the
 *  scheduled sweep (plan F2) covers projects nobody calls. */
export async function sweepExpiredApiFiles(tenant: string, workspace: string, now = Date.now(), max = SWEEP_PER_CALL): Promise<number> {
  let n = 0;
  // A few per request, so a batch that expired together never holds one
  // up; the rest are already hidden and go on the next calls.
  for (const record of expiredApiFiles(tenant, workspace, now).slice(0, max)) {
    if (await deleteFile(tenant, workspace, record.path).catch(() => false)) n++;
  }
  return n;
}
