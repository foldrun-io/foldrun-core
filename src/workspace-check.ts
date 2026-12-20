// One workspace's findings, as the Checks page, `GET …/check` and the daily
// rescan see them (FOL-58): the deploy's checks and the whole scanner, with
// what the files alone do not carry — the account's network: and the
// outward tools of the library and the workspace, nearest wins.

import { accountDir, workspaceDir, type DeployFile } from "./store.ts";
import { libraryScriptCheckFiles } from "./account.ts";
import { readAgentsMdKeys } from "./agents-md.ts";
import { checkFiles, isSourcePath, libraryOutwardTools } from "./deploy.ts";
import { findingFingerprint, scanFiles } from "./scan.ts";
import type { ScanFinding, ScanOptions } from "./scan.ts";
import { platform } from "./platform.ts";
import { SUPPLY_TITLES, effortRunsAs, namedSupplyModel, qualifiedSupplyTier, supplyFamilyModels } from "./model-supply.ts";
import { isLatestFamily } from "./model-names.ts";
import { parseProvider, resolveModel } from "./store.ts";

import path from "node:path";
import { fileStoreEnabled, listStorage } from "./storage.ts";
import { projectInventory, projectPaths } from "./project-inventory.ts";
import { readPlain } from "./safe-open.ts";
import { deployFile, SKILL_MEMBER } from "./deploy-file.ts";
import { schemaKindOf } from "./frontmatter-fields.ts";
import { SUBAGENT_IMPORT_DIRS } from "./kinds.ts";

export const CHECK_LIMITS = {
  maxInventoryFiles: 10_000,
  maxInventoryBytes: 4 * 1024 * 1024,
  maxDataFileBytes: 5 * 1024 * 1024,
  maxDataBytes: 32 * 1024 * 1024,
  maxDataFiles: 5000,
  maxDefinitionFileBytes: 5 * 1024 * 1024,
  maxDefinitionBytes: 64 * 1024 * 1024,
  maxSourceBytes: 64 * 1024 * 1024,
} as const;

/** Imported agent findings and references use the runtime path. Coverage names the file on disk. */
export function checkPath(rel: string): string {
  return SUBAGENT_IMPORT_DIRS.some(d => path.posix.dirname(rel) === d) && rel.endsWith(".md")
    ? `agents/${path.posix.basename(rel, ".md")}/agent.md` : rel;
}

/** Definitions have a separate budget so other content cannot crowd them out. */
export function checkTree(dir: string) {
  const files: DeployFile[] = [];
  const skipped: { path: string; bytes: number; reason: string }[] = [];
  const { files: inventory, skippedCount } = projectInventory(dir, CHECK_LIMITS, p => skipped.push({ path: p, bytes: 0, reason: "could not inspect this path" }), isSourcePath);
  let total = inventory.length + skipped.length + skippedCount;
  const physicalPaths = new Set(inventory.map(f => f.path));
  const paths = new Set(physicalPaths);
  let dataBytes = 0;
  let dataFiles = 0;
  let sourceBytes = 0;
  let definitionBytes = 0;
  for (const entry of inventory) {
    const rel = entry.path;
    const logical = checkPath(rel);
    if (logical !== rel && paths.has(logical)) {
      total--; // Shadowed imports are outside the effective project.
      continue;
    }
    paths.add(logical);
    const data = /^(?:agents\/[^/]+\/)?(?:state|memory)\//.test(rel);
    const kind = schemaKindOf(logical);
    const definition = kind && (kind !== "skill" || /^(?:(?:agents\/[^/]+|\.agents)\/)?skills\//.test(rel));
    const over = definition ? entry.size > CHECK_LIMITS.maxDefinitionFileBytes || definitionBytes + entry.size > CHECK_LIMITS.maxDefinitionBytes
      : data ? entry.size > CHECK_LIMITS.maxDataFileBytes || dataFiles >= CHECK_LIMITS.maxDataFiles || dataBytes + entry.size > CHECK_LIMITS.maxDataBytes
      : sourceBytes + entry.size > CHECK_LIMITS.maxSourceBytes;
    if (over) {
      skipped.push({ path: rel, bytes: entry.size, reason: "over the checks' reading limit" });
      continue;
    }
    if (definition) definitionBytes += entry.size;
    else if (data) { dataBytes += entry.size; dataFiles++; }
    else sourceBytes += entry.size;
    try {
      const bytes = readPlain(path.join(dir, rel), { root: dir, noParentLinks: true, dev: entry.dev, ino: entry.ino, maxBytes: entry.size });
      const file = SKILL_MEMBER.test(rel) ? deployFile(rel, bytes) : { path: rel, content: bytes.toString("utf8") };
      file.path = logical;
      files.push(file);
    } catch {
      skipped.push({ path: rel, bytes: entry.size, reason: "could not read the file" });
    }
  }
  return { files, paths, physicalPaths, coverage: { total, read: files.length, skipped, ...(skippedCount ? { skippedCount } : {}) } };
}

export function checkOptions(tenant: string, workspace: string, files = checkTree(workspaceDir(tenant, workspace)).files): ScanOptions {
  const outwardTools = libraryOutwardTools(tenant, files);
  // AGENTS.md, or the older project.md, as the runner reads it (Codex review).
  const accountKeys = readAgentsMdKeys(accountDir(tenant));
  const accountNetwork = accountKeys.network;
  // Own keys as the platform admin set them (models.byok): off, a provider:
  // in these files is an error, so the deploy, a save and the Checks page
  // all refuse it as the runner would.
  const ownModelKeys = platform.ownModelKeys?.(tenant) ?? true;
  // A held connection not priced here (FOL-686): each trigger: websocket
  // flow says so before anyone waits for a message that never starts a run.
  const socketTriggerPriced = platform.socketTriggerPriced?.() ?? true;
  return { scopeName: workspace, outwardTools, accountNetwork, accountCaps: accountKeys, ...effortCheck(tenant, accountKeys.provider), ...(ownModelKeys ? {} : { ownModelKeys: false }), ...(socketTriggerPriced ? {} : { socketTriggerPriced: false }) };
}

/**
 * What an effort level runs at on the account's choice, for
 * config/effort-fitted — when that choice is foldrun's models (a provider
 * and its tiers the platform knows). An account AGENTS.md provider: block
 * runs instead, and its own key's models are not the platform's to say.
 */
function effortCheck(tenant: string, accountProvider: unknown): Pick<ScanOptions, "effortRunsAs"> {
  if (parseProvider(accountProvider)?.baseUrl) return {};
  let answer: ReturnType<NonNullable<typeof platform.modelSupply>> | undefined;
  try {
    answer = platform.modelSupply?.(tenant);
  } catch {
    return {};
  }
  if (!answer || answer.kind !== "foldrun") return {};
  const { provider, tiers } = answer;
  const families = supplyFamilyModels(tiers);
  return {
    effortRunsAs: (model, effort) => {
      const named = namedSupplyModel(model);
      const tier = qualifiedSupplyTier(model);
      const family = resolveModel(tier ?? model);
      const mapped = isLatestFamily(family) ? families[family] : undefined;
      const id = named?.model ?? (tier && tiers[tier]) ?? mapped ?? family;
      const routedProvider = named?.provider ?? provider;
      const runs = effortRunsAs(routedProvider, id, effort);
      return runs ? { effort: runs, model: id, on: `foldrun's models (${SUPPLY_TITLES[routedProvider]})` } : null;
    },
  };
}

/** The scanner sees generated reports too. Deploy constraints apply to source. */
export function checkProjectFiles(tenant: string, workspace: string, files: DeployFile[], inventory: ReadonlySet<string>) {
  let paths: string[] | undefined;
  try {
    const dir = workspaceDir(tenant, workspace);
    const listed = projectPaths(dir, fileStoreEnabled() ? listStorage(tenant, workspace, { strict: true }) : undefined);
    if (listed.complete) paths = [...new Set([...listed.paths, ...inventory, ...files.map(f => f.path)])];
  } catch {
    // Storage may be unavailable. Missing-path warnings need a complete listing.
  }
  return checkFiles(files, { ...checkOptions(tenant, workspace, files), inventory, projectPaths: paths, allowIgnores: isSourcePath }, files.filter(f => isSourcePath(f.path)));
}

export function checkWorkspace(tenant: string, workspace: string, tree = checkTree(workspaceDir(tenant, workspace))): ScanFinding[] {
  const findings = checkProjectFiles(tenant, workspace, tree.files, tree.paths);
  const { read, total, skippedCount } = tree.coverage;
  if (read < total) {
    const rule = "check/coverage";
    const detail = skippedCount ? `Partial coverage: skipped ${skippedCount} at the inventory limit, counting each unopened directory once.`
      : "Some content could not be inspected.";
    const message = `Checked ${read} of ${total} project paths. ${detail}`;
    findings.push({ rule, level: "warn", file: "/", message, fingerprint: findingFingerprint(rule, "/", rule) });
  }
  const libraryFindings = scanFiles(libraryScriptCheckFiles(accountDir(tenant)), { only: ["tool/scripts-field"] });
  return findings.concat(libraryFindings.filter(f => f.rule === "tool/scripts-field"));
}
