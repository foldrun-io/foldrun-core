// Render the *resulting* OKF bundle before publishing the move. The regular
// OKF renderer owns the format; its output is staged with the author's files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncIndex, appendLog } from "./okf.ts";
import { readPlain } from "./safe-open.ts";
import type { RevisionFile } from "./history.ts";

export type RenameWrite = { bytes: Buffer; executable: boolean; mode: number };

export function planBundleFiles(
  dir: string,
  from: string,
  to: string | null,
  files: RevisionFile[],
  writes: Map<string, RenameWrite>,
  rootPath: (rel: string) => string,
) {
  const bundleOf = (rel: string) => /^(?:agents\/[^/]+\/)?(?:knowledge|memory)(?=\/)/.exec(rel)?.[0];
  const source = bundleOf(from),
    destination = to && bundleOf(to);
  const bundles = new Set([source, destination].filter((b): b is string => Boolean(b)));
  if (!bundles.size) return;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-rename-bundle-"));
  try {
    const moved = (p: string) => (to && (p === from || p.startsWith(from + "/")) ? to + p.slice(from.length) : p);
    const visit = (rel: string) => {
      if (!to && (rel === from || rel.startsWith(from + "/"))) return;
      const full = path.join(dir, rel);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) return;
      const target = moved(rel);
      const copy = path.join(temp, target);
      if (stat.isDirectory()) {
        fs.mkdirSync(copy, { recursive: true });
        for (const entry of fs.readdirSync(full)) visit(rel + "/" + entry);
      } else if (rel.endsWith(".md") && bundleOf(target)) {
        if (!stat.isFile()) throw new Error(`illegal bundle path: ${rel}`);
        const bytes = writes.get(rootPath(target))?.bytes ?? readPlain(full, { root: dir, noParentLinks: true });
        fs.mkdirSync(path.dirname(copy), { recursive: true });
        fs.writeFileSync(copy, bytes);
      }
    };
    for (const bundle of bundles) visit(bundle);
    // A cross-kind file move can bring the first document into this bundle.
    if (destination && !source) {
      for (const f of files)
        if (f.after !== null && bundleOf(f.path) === destination && f.path.endsWith(".md")) {
          const copy = path.join(temp, f.path);
          fs.mkdirSync(path.dirname(copy), { recursive: true });
          fs.writeFileSync(copy, f.after);
        }
    }
    for (const bundle of bundles) {
      const staged = path.join(temp, bundle);
      if (!fs.existsSync(staged)) continue;
      const name = path.basename(bundle);
      syncIndex(staged, name === "memory" ? "Memory" : "Knowledge", !bundle.startsWith("agents/"));
      if (to && bundle === destination) appendLog(staged, path.relative(bundle, to), "Update");
      for (const entry of fs.readdirSync(staged, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !["index.md", "log.md"].includes(entry.name)) continue;
        const file = path.join(entry.parentPath, entry.name);
        const rel = path.relative(temp, file);
        const old = to && (rel === to || rel.startsWith(to + "/")) ? from + rel.slice(to.length) : rel;
        const abs = path.join(dir, old);
        const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
        const before = stat ? readPlain(abs, { root: dir, noParentLinks: true }) : null;
        const bytes = fs.readFileSync(file);
        if (before?.equals(bytes)) continue;
        // Refresh derived files on disk. Only a file already moved or edited
        // by the author belongs in this revision, with its final bytes.
        const index = files.findIndex((f) => f.path === rel && f.after !== null);
        if (index >= 0) files[index].after = bytes.toString();
        writes.set(rootPath(rel), { bytes, executable: false, mode: stat ? stat.mode & 0o777 : 0o644 });
      }
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
