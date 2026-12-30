// Metadata shared by checks and the project assistant. Storage is discovered
// by its record index, never by walking its materialized files.
import fs from "node:fs";
import path from "node:path";
import { LEGACY_FILES_DIR, STORAGE_DIR } from "./places.ts";
import { accountFileSealed, isPlatformPath } from "./store.ts";
import { SUBAGENT_IMPORT_DIRS } from "./kinds.ts";

const imports: readonly string[] = [...SUBAGENT_IMPORT_DIRS, ".agents/skills"];
const privateRoots = new Set([STORAGE_DIR, LEGACY_FILES_DIR, "account", "library"]);
const privateNames = new Set([".git", ".foldrun", ".secret-files", "secrets.json", "node_modules", ".cache", ".results", ".ds_store", ".vault"]);

export function publicProjectPath(rel: string, includeSource?: (path: string) => boolean, fromStorage = false): boolean {
  const folded = rel.toLowerCase();
  const parts = folded.split("/");
  if (rel.includes("\\") || rel.includes("\0") || parts.some(p => !p || p === "." || p === ".." || privateNames.has(p))) return false;
  // A vault directory is private. A tool, skill or agent may itself be named vault.
  if (parts.some((part, i) => part === "vault" &&
    !/^(?:agents|(?:(?:agents\/[^/]+|\.agents)\/)?(?:tools|skills))$/.test(parts.slice(0, i).join("/")))) return false;
  // Named browser states contain cookies and login storage.
  if (/^(?:agents\/[^/]+\/)?state\/browser\/[^/]+\.json$/.test(folded)) return false;
  if (isPlatformPath(folded) || accountFileSealed(folded)) return false;
  if (!fromStorage && privateRoots.has(parts[0]!)) return false;
  // The scanner also inspects hidden deploy inputs, including an authored .env.
  if (includeSource?.(rel)) return true;
  if (parts.some(p => p === ".env" || p.startsWith(".env."))) return false;
  return parts.every((part, i) => !part.startsWith(".") ||
    (i === 0 && imports.some(d => rel.startsWith(d + "/"))));
}

export interface ProjectEntry {
  path: string;
  size: number;
  dev: number;
  ino: number;
}

export function projectInventory(root: string, limits: { maxInventoryFiles: number; maxInventoryBytes: number },
  onUnread: (path: string) => void, includeSource?: (path: string) => boolean, directories?: string[], fromStorage = false) {
  const files: ProjectEntry[] = [];
  let remaining = limits.maxInventoryFiles;
  let remainingBytes = limits.maxInventoryBytes;
  let skippedCount = 0;

  // Budget retained paths, including diagnostics. File contents have separate read budgets.
  function reserve(p: string): boolean {
    const bytes = Buffer.byteLength(p);
    if (remaining <= 0 || bytes > remainingBytes) {
      remaining = 0;
      skippedCount++;
      return false;
    }
    remaining--;
    remainingBytes -= bytes;
    return true;
  }

  function unread(p: string) {
    if (reserve(p)) onUnread(p);
  }

  function walk(rel: string) {
    let dir: fs.Dir | undefined;
    try {
      const fullPath = path.join(root, rel);
      if (rel && !fs.lstatSync(fullPath).isDirectory()) return;
      dir = fs.opendirSync(fullPath);
      let entry: fs.Dirent | null;
      while ((entry = dir.readSync())) {
        const p = rel ? rel + "/" + entry.name : entry.name;
        const visible = publicProjectPath(p, includeSource, fromStorage);
        if (!visible && !imports.some(d => d === p || d.startsWith(p + "/"))) continue;
        if (!entry.isDirectory() && !(visible && entry.isFile())) continue;
        if (remaining <= 0 || remainingBytes <= 0) {
          // Each unvisited directory counts as one skipped path.
          skippedCount++;
          continue;
        }
        if (entry.isDirectory()) {
          if (visible && directories && reserve(p)) directories.push(p + "/");
          walk(p);
          continue;
        }
        if (!reserve(p)) continue;
        try {
          const st = fs.lstatSync(path.join(root, p));
          if (st.isFile()) files.push({ path: p, size: st.size, dev: st.dev, ino: st.ino });
        } catch {
          onUnread(p);
        }
      }
    } catch (err) {
      if (rel || (err as NodeJS.ErrnoException).code !== "ENOENT") unread(rel || ".");
    } finally {
      dir?.closeSync();
    }
  }
  walk("");
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { files, skippedCount };
}

/** Public file and folder names without reading any file contents. A hosted
 * project supplies the storage index because materialized files may be stale. */
export function projectPaths(root: string, storageFiles?: readonly { path: string }[]) {
  const limits = { maxInventoryFiles: 10_000, maxInventoryBytes: 4 * 1024 * 1024 };
  const directories: string[] = [];
  let incomplete = false;
  const unread = () => { incomplete = true; };
  const project = projectInventory(root, limits, unread, undefined, directories);
  const storedDirs: string[] = [];
  const storageDir = path.join(root, STORAGE_DIR);
  let localStorage = false;
  if (storageFiles === undefined) {
    try {
      localStorage = fs.lstatSync(storageDir).isDirectory();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") unread();
    }
  }
  const local = localStorage ? projectInventory(storageDir, limits, unread, undefined, storedDirs, true) : undefined;
  const paths = new Set([...directories, ...project.files.map(f => f.path)]);
  if (localStorage || storageFiles !== undefined) paths.add(STORAGE_DIR + "/");
  for (const folder of storedDirs) paths.add(STORAGE_DIR + "/" + folder);
  for (const file of storageFiles ?? local?.files ?? []) {
    const rel = STORAGE_DIR + "/" + file.path;
    paths.add(rel);
    for (let parent = path.posix.dirname(rel); parent !== "."; parent = path.posix.dirname(parent)) {
      paths.add(parent + "/");
    }
  }
  return { paths: [...paths].sort(), complete: !incomplete && !project.skippedCount && !local?.skippedCount };
}
