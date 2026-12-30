// Metadata only. In particular, do not reconcile a mirror, rebuild a run
// index, adopt a legacy storage root or open a vault credential here.
import fs from "node:fs/promises";
import path from "node:path";
import { AUTHORED_DIRS, AUTHORED_ROOT_FILES, sideOf } from "./manifest.ts";
import { WORKSPACES_DIRS } from "./layout.ts";
import { dataRoot, singleWorkspace } from "./paths.ts";
import { accountDir, assertSafeName, LEGACY_FILES_DIR, STORAGE_DIR } from "./places.ts";
import { isPlatformPath } from "./store.ts";
import { refNames } from "./refs.ts";
import { configMatter } from "./matter.ts";
import { readPlainAsync } from "./safe-open.ts";
import type { FileRecord } from "./storage.ts";
import { STORAGE_COPIES_DIR } from "./storage-copies.ts";

export type MoveDisposition = "moves" | "stays" | "revoked" | "reconnect";
export type MoveBlocker = "live_runs" | "shared_turns" | "pending_deliveries" | "unsettled_charges"
  | "unsupported_layout" | "unclassified_records" | "active_work" | "inventory_unavailable";
export interface MoveItem {
  kind: string;
  disposition: MoveDisposition;
  count: number | null;
  bytes?: number;
  names?: string[];
}
export interface MoveInventory {
  impact: MoveItem[];
  blockers: { code: MoveBlocker; count: number }[];
}

export async function moveStat(file: string) {
  try {
    return await fs.lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return null;
  }
}

export async function moveJson(file: string, missing: unknown = null): Promise<unknown> {
  const st = await moveStat(file);
  if (!st) return missing;
  if (!st.isFile()) throw new Error("unsupported project record");
  const bytes = await readPlainAsync(file, { root: dataRoot(), noParentLinks: true, dev: st.dev, ino: st.ino });
  return JSON.parse(bytes.toString("utf8"));
}

const importedRoots = new Set([".agents", ".claude", ".codex", ".cursor", ".github", ".opencode"]);
const internalFiles = new Map([
  ["secrets.json", "vault"], ["hooks.json", "inbound_ids"], ["hook-deliveries.jsonl", "trigger_history"],
  ["trigger-log.jsonl", "trigger_history"], [".repo.json", "repo_link"], ["storage/public-urls.json", "storage_mirror"],
]);

export function moveFileKind(rel: string): string | undefined {
  if (/^(?:runs\/[^/]+\.json|trigger-log\.jsonl)\.imported-\d{4}-\d{2}-\d{2}(?:-\d+)?$/.test(rel)) return "imported_record_archives";
  if (internalFiles.has(rel)) return internalFiles.get(rel);
  const root = rel.split("/")[0]!;
  if (root === "storage" || root === "files") return "storage_mirror";
  if (root === "outputs") return "run_artifacts";
  if (/^evals\/\.results\//.test(rel)) return "project_history";
  if (root === "runs") {
    if (/^runs\/[^/.][^/]*\.json$/.test(rel)) return "runs";
    if (/^runs\/[^/]+\/(?:outputs|calls|trace|traces|test-writes|gate-answers|budget-answers|sandbox)\//.test(rel)) return "run_artifacts";
    if (/^runs\/\.(?:index|deleted|pruned|reuse)(?:[./-]|$)/.test(rel)) return "execution_cache";
    if (/^runs\/[^/]+\/storage-drive$/.test(rel)) return "execution_cache";
    if (/^runs\/[^/]+\/(?:storage-baseline|secret-hashes|base)\.json$/.test(rel)) return "run_artifacts";
    return;
  }
  if (root === ".foldrun") {
    if (/^\.foldrun\/(?:evals|eval-results|grader|grades|session-names)(?:[./-]|$)/.test(rel)) return "project_history";
    if (/^\.foldrun\/(?:deployed|deploy|cache|tmp|run-requests)(?:[./-]|$)/.test(rel)) return "execution_cache";
    return;
  }
  if (isPlatformPath(rel)) return "execution_cache";
  if (root === "assets" || /(?:^|\/)assets\//.test(rel) && sideOf(rel)) return "assets";
  if (root === "state" || /^agents\/[^/]+\/state\//.test(rel)) return "state";
  if (root === "memory" || /^agents\/[^/]+\/memory\//.test(rel)) return "memory";
  if (sideOf(rel) || importedRoots.has(root) || /^(?:README|LICENSE|CHANGELOG)(?:\.[a-zA-Z]+)?$/.test(rel)) return "source";
}

export async function moveProjectTree(tenant: string, project: string, metadataOnly = false) {
  assertSafeName(tenant, "organization");
  assertSafeName(project, "project");
  const root = accountDir(tenant);
  const account = await moveStat(root);
  if (account && !account.isDirectory()) return { found: false, unsupported: true, files: new Map<string, number>(), root };
  const paths = WORKSPACES_DIRS.map((layout) => path.join(root, layout, project));
  if (singleWorkspace()) return { found: true, unsupported: true, files: new Map<string, number>(), root };
  const parentStats = await Promise.all(paths.map((file) => moveStat(path.dirname(file))));
  const projectStats = await Promise.all(paths.map((file, i) => parentStats[i]?.isDirectory() ? moveStat(file) : null));
  const hits = paths.filter((_, i) => projectStats[i]);
  const dir = hits[0];
  const unsupported = hits.length > 1 || parentStats.some((st) => st && !st.isDirectory())
    || projectStats.some((st) => st && !st.isDirectory());
  const files = new Map<string, number>();
  if (!dir || unsupported || metadataOnly) return { found: hits.length > 0, unsupported, files, root, dir };
  let incomplete = false;
  let visited = 0;
  const realData = await fs.realpath(dataRoot());
  async function walk(rel: string) {
    const at = path.join(dir!, rel);
    if (await fs.realpath(at) !== path.join(realData, path.relative(dataRoot(), at))) {
      incomplete = true;
      return;
    }
    const folder = await fs.opendir(at);
    for await (const entry of folder) {
      if (++visited > 100_000) { incomplete = true; return; }
      const name = rel ? rel + "/" + entry.name : entry.name;
      // One note per stored file, this machine's own: nothing to move.
      if (name === STORAGE_COPIES_DIR) continue;
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) {
        const st = await moveStat(path.join(dir!, name));
        if (st?.isFile()) files.set(name, st.size);
        else incomplete = true;
      } else incomplete = true;
    }
  }
  await walk("");
  return { found: true, unsupported: incomplete, files, root, dir };
}

/** Check both namespaces for any entry that would occupy the destination. */
export async function moveTargetNameAvailable(tenant: string, project: string) {
  const tree = await moveProjectTree(tenant, project, true);
  return !tree.found && !tree.unsupported;
}

export async function moveFileStorage(tenant: string, project: string) {
  const root = path.join(dataRoot(), tenant);
  const current = path.join(root, STORAGE_DIR);
  const storage = await moveStat(current) ? current : path.join(root, LEGACY_FILES_DIR);
  const dir = path.join(storage, project);
  for (const parent of [storage, dir]) {
    const st = await moveStat(parent);
    if (st && !st.isDirectory()) throw new Error("unsupported storage layout");
  }
  const missing = Symbol("missing storage index");
  const raw = await moveJson(path.join(dir, "index.json"), missing);
  const blobs = path.join(dir, "blobs");
  const st = await moveStat(blobs);
  if (st && (!st.isDirectory() || (raw === missing && (await fs.readdir(blobs)).length > 0))) {
    throw new Error("storage objects have no supported index");
  }
  if (raw === missing) return { files: [], tickets: 0 };
  const index = raw as { version: number; files: FileRecord[]; uploads?: Record<string, { consumed?: boolean; expiresAt?: number }> };
  if (!index || index.version !== 1 || !Array.isArray(index.files)
      || index.files.some((f) => !f || typeof f.path !== "string" || !/^[0-9a-f]{64}$/.test(f.sha)
        || !Number.isSafeInteger(f.size) || f.size < 0)) throw new Error("unsupported storage index");
  return { files: index.files, tickets: Object.values(index.uploads ?? {}).filter((upload) => !upload.consumed && Number(upload.expiresAt) > Date.now()).length };
}

export function moveDefinitions(files: Iterable<string>) {
  return [...files].filter((file) => {
    if (file.startsWith("flows/")) return /^flows\/[^/]*\.md$/.test(file);
    if (/^agents\/[^/]+\/flows\//.test(file)) return false;
    return /^tools\/[^/]+\.md$/.test(file)
      || /^hooks\/[^/]+\/hook\.md$/.test(file)
      || AUTHORED_ROOT_FILES.includes(file)
      || AUTHORED_DIRS.some((root) => file.startsWith(root + "/")) && /(?:^|\/)(?:agent|tool|SKILL)\.md$/.test(file);
  });
}

export function moveDeclaration(text: string) {
  const { data } = configMatter(text);
  const secrets = new Set<string>();
  const references = new Set<string>();
  const seen = new Set<object>();
  let dynamicSecrets = 0;
  function visit(value: unknown, field = "") {
    if (typeof value === "string") {
      if (field === "secret" || field === "secrets" || field === "signing_secret") {
        const name = value.trim().replace(/^\$\{|\}$/g, "");
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) secrets.add(name);
        else if (value && field !== "signing_secret") dynamicSecrets++;
      }
      return;
    }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) for (const item of value) visit(item, field);
    else for (const [key, item] of Object.entries(value)) {
      if (["tools", "hooks", "skills", "knowledge", "memory"].includes(key)) {
        for (const name of refNames(item)) references.add(name);
      }
      visit(item, key);
    }
  }
  visit(data);
  for (const match of text.matchAll(/\$\{([A-Z_][A-Z_0-9]*)\}/g)) secrets.add(match[1]!);
  for (const match of text.matchAll(/\[\[([^\]\n]+)\]\]/g)) references.add(match[1]!);
  return { data, secrets, references, dynamicSecrets };
}
