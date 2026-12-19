import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import { configMatter } from "./matter.ts";
import { MAX_EDITABLE_FILE } from "./paths.ts";
import { readPlain, UnsafeFileError } from "./safe-open.ts";
import { identity, referenceSpellings, visitReferences } from "./source-references.ts";
import { isEditablePath, WORKSPACE_DIRS } from "./store.ts";
import { LIBRARY_KINDS } from "./library.ts";

export interface SourceLink {
  kind: string;
  name: string;
  path: string | null;
  field: string;
  line: number;
}

export interface SourceLinks {
  path: string;
  links: SourceLink[];
  backlinks: SourceLink[];
}

interface SourceRoot {
  dir: string;
  /** Prefix for returned file paths, including the trailing slash. */
  prefix: string;
  library?: boolean;
}

interface Document {
  root: SourceRoot;
  rel: string;
  path: string;
  kind: string;
  name: string;
  owner?: string;
  refs: Omit<SourceLink, "path">[];
}

function documents(root: SourceRoot): Document[] {
  const docs: Document[] = [];
  const shelves: readonly string[] = root.library ? LIBRARY_KINDS : WORKSPACE_DIRS;
  function walk(folder: string) {
    const dir = path.join(root.dir, folder);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = folder ? folder + "/" + entry.name : entry.name;
      if (entry.name.startsWith(".") || ["runs", "outputs", "state", "storage", "node_modules"].includes(entry.name)) continue;
      if (entry.isDirectory()) {
        if (folder || shelves.includes(entry.name)) walk(rel);
        continue;
      }
      if (!entry.isFile() || !rel.endsWith(".md") || !isEditablePath(rel) || (root.library && !folder)) continue;
      let bytes: Buffer;
      try {
        bytes = readPlain(path.join(dir, entry.name), { root: root.dir, noParentLinks: true, maxBytes: MAX_EDITABLE_FILE });
      } catch (err) {
        if (err instanceof UnsafeFileError || (err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      if (!isUtf8(bytes)) continue;
      const raw = bytes.toString();
      let data: Record<string, unknown> = {};
      try { data = configMatter(raw).data; } catch { /* The body of a malformed draft still has links. */ }
      const id = identity(rel);
      const kind = id?.kind ?? "document";
      const name = ["flow", "tool", "skill"].includes(kind) && typeof data.name === "string" && data.name
        ? data.name : id?.name ?? rel;
      const refs: Document["refs"] = [];
      visitReferences(raw, rel, data, (kind, name, field, line) => {
        refs.push({ kind: kind ?? "", name, field, line });
        return undefined;
      });
      docs.push({ root, path: root.prefix + rel, kind, name, rel, refs,
        owner: /^agents\/([^/]+)\/(?!agent\.md$)/.exec(rel)?.[1] });
    }
  }
  walk("");
  return docs.sort((a, b) => a.path.localeCompare(b.path));
}

/** Each supplied project resolves its own names, then the supplied organization library. */
export function sourceLinkGraph(roots: SourceRoot[]): Map<string, SourceLinks> {
  const docs = roots.flatMap(documents);
  const byName = new Map<string, Document[]>();
  const graph = new Map<string, SourceLinks>();
  for (const doc of docs) {
    graph.set(doc.path, { path: doc.path, links: [], backlinks: [] });
    for (const spelling of referenceSpellings(doc.kind, doc.name)) {
      const matches = byName.get(spelling) ?? [];
      matches.push(doc);
      byName.set(spelling, matches);
    }
  }
  for (const doc of docs) {
    const agent = /^agents\/([^/]+)\//.exec(doc.rel)?.[1];
    for (const ref of doc.refs) {
      const matches = (byName.get(ref.name) ?? []).filter(target =>
        (ref.kind ? ref.kind === target.kind : target.kind !== "flow") &&
        (target.root === doc.root || target.root.library) && (!target.owner || target.owner === agent));
      const target = matches.find(t => t.root === doc.root && t.owner) ??
        matches.find(t => t.root === doc.root) ?? matches[0];
      graph.get(doc.path)!.links.push({ ...ref, kind: target?.kind ?? (ref.kind || "document"), path: target?.path ?? null });
      if (target) graph.get(target.path)!.backlinks.push({
        kind: doc.kind, name: doc.name, path: doc.path, field: ref.field, line: ref.line,
      });
    }
  }
  return graph;
}
