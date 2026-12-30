import { callbackIdentity, recordedFlowName } from "./flow-identity.ts";
import { planBundleFiles, type RenameWrite } from "./rename-bundles.ts";
import { planWorkspaceRename } from "./source-rename.ts";
import { configCapLayer, MAX_TURNS_CAP } from "./config-caps.ts";
// Filesystem storage. Three real directories, one per scope — the nesting IS
// the scope model, so "nearest wins" is literally walking up the tree:
//
//   data/<account>/                        the company: one bill, one identity
//   ├── secrets.json                       account credentials
//   ├── library/                           shared by every workspace
//   │   └── {skills,memory,knowledge,tools}/
//   ├── .runtimes/                         generated: container images, venvs
//   └── workspaces/<workspace>/            a trust boundary
//       ├── AGENTS.md                      shared context for this workspace
//       ├── agents/<agent>/                one role
//       │   └── {agent.md,skills,memory,knowledge,outputs}/
//       ├── {flows,evals,skills,memory,knowledge,tools,state}/
//       ├── secrets.json                   workspace credentials
//       └── runs/                          generated: the audit trail
//
// Anything generated is either dot-prefixed (.runtimes, .results) or named for
// what produced it (runs/, outputs/). Everything else is authored by a person
// or an agent, and belongs in git.
//
// An account is a named directory (per OKF: tenancy is a hosting concern).

import { documentMetadata, resolveOwner, type OwnerSource } from "./document-header.ts";
import { opsError } from "./ops-log.ts";
import { readCompute } from "./resources.ts";
import { expandPlatformVars } from "./host-env.ts";
import { nearestField } from "./nearest-field.ts";
import { FRONTMATTER, FLOW_TRIGGERS, REMOVED_SETTINGS, RETRY_FIELDS, STEP_OPTIONS } from "./frontmatter-fields.ts";
import type { BrowserPodOutcome } from "./browser-pod.ts";
import fs from "node:fs";
import path from "node:path";
import { assertCurrentToolPath, retiredFlowPaths, retiredInlineMcpPaths } from "./retired-tool-path.ts";
import { createHash, randomBytes } from "node:crypto";
import { dropLocalHistory, moveLocalHistory, revisionFile, newRevisionId, readRevisionLocal, registerTreeReader, assertCommitId, workspaceGone, workspaceMoved, workspaceLifecycle, type RevisionFile } from "./history.ts";
import { processState } from "./process-state.ts";
import { dataRoot, singleWorkspace, singleAccountRoot, entriesNoFollow } from "./paths.ts";
import { platform } from "./platform.ts";
import { records } from "./records.ts";
import { docRows, quietly } from "./workspace-docs.ts";
import { toLF, asRaw } from "./eol.ts";
import type { TestEffect } from "./test-mode.ts";
import type { OperatorEvent } from "./operator.ts";
import matter, { frontmatterErrorText, configMatter } from "./matter.ts";
import { readAgentsMdKeys, patchFrontmatter } from "./agents-md.ts";
import { parseDuration, parseWait, splitInputs, wholeSeconds } from "./flow-option-values.ts";

export { parseDuration, parseWait, splitInputs, whenRowsPath } from "./flow-option-values.ts";

/**
 * The frontmatter of one markdown file, as the runtime reads it. Exported
 * for the CLI: `foldrun probe` used to import gray-matter itself, which is
 * this package's dependency, not the CLI's — on an installed CLI the import
 * failed, the catch swallowed it, and the workspace's provider block was
 * silently ignored, so the probe went to Anthropic and reported a model
 * that "may not exist". Reading through here, the CLI cannot drift from
 * the runtime, and there is nothing to fail to import.
 */
export function readFrontmatter(file: string): Record<string, unknown> {
  return configMatter(fs.readFileSync(file, "utf8")).data as Record<string, unknown>;
}
import { legacyUseNames, retiredToolNames, linkedToolNames, grantedOwnToolNames, grantedBuiltinNames, toolDenials, deniedRef, isSafeName, readToolName } from "./tool-names.ts";
import { MAX_DELEGATES, refNames, STEP_RE } from "./refs.ts";
import { reuseStepProblems, reuseAgentProblem, contextStepProblems } from "./step-reuse.ts";
import { checkFilter } from "./trigger-filter.ts";
import { socketTriggerOf, socketTriggerProblems, type SocketTriggerSpec } from "./socket-trigger.ts";
import { parseA2aPublish, type A2aPublication } from "./a2a-publish.ts";
import { parseRemotes, remoteNetworkHosts, A2A_LIMIT_KEY, type RemoteSpec } from "./a2a-remotes.ts";
import { parseBudget, budgetProblem } from "./budget.ts";
import { explainFailure, failureFactsOf, lastTryError, lastTryScope, personStopped, platformStepFailure, stepFailure, type FailureExplained, type FailureFacts } from "./failure.ts";
import { timezoneProblem } from "./clock.ts";
import { parseStepLimits, readLimits } from "./limits.ts";
import { networkEnforceWanted, networkProblems, readNetwork, resolveNetwork, toolSites, type NetworkPolicy } from "./network.ts";
import { browseVendorOf } from "./browse-egress.ts";
import { searchProvided, type SearchingAction } from "./search-egress.ts";
import { webProblems, webWarnings, runnerEngines, webConfig } from "./providers.ts";
import { actionProblems } from "./web-actions.ts";
import { languageProblem } from "./language.ts";
import { localeProblems } from "./locale.ts";
import {
  readBundle, syncIndex, appendLog, provenanceMarks,
} from "./okf.ts";
import { KINDS } from "./kinds.ts";
import { toolSort } from "./tool-sort.ts";
import { graphqlFromTool, graphqlFileReader, type GraphqlSpec } from "./graphql-tools.ts";
import { websocketFromTool, type WebsocketSpec } from "./websocket-spec.ts";
import { grpcFromTool, targetBase, type GrpcSpec } from "./grpc-tools.ts";
import { providerPreset, looksOpenAiShaped, PROTECTED_PARAMS, type WireFormat, type AuthShape } from "./providers.ts";
import { starterFiles, accountFiles, blankWorkspaceFiles } from "./starter.ts";
import { trimChars, trimSlashes, MAX_EDITABLE_FILE } from "./paths.ts";
import type { RunContext, RunInput, ConversationRecord, SessionMessage } from "./conversation.ts";
import type { RunInputFile } from "./storage.ts";
import { attachmentSent, deployFile, encodingProblem, fileBytes, isSkillAsset, SCRIPT_EXT, SKILL_MEMBER, type DeployFile, type SentFile } from "./deploy-file.ts";
import { replaceSource, recoverDeploy, pendingFlowRename, deployGeneration } from "./deploy-journal.ts";
import { readPlain, UnsafeFileError } from "./safe-open.ts";

// Where workspaces live. The hosted app keeps many under data/; the CLI runs
// against one folder, which is what `foldrun run ./my-desk` has to mean.

/**
 * Single-workspace mode. When set, the workspace IS this directory — no
 * tenant, no projects/ nesting. That's the difference between a framework you
 * run on a folder and a platform that hosts many, and it's the only thing the
 * core needs to know about which one it's in.
 */
export { singleWorkspace };

// The directories a workspace is made of. Declared once: this list had drifted
// into four separate copies, and the file tree quietly stopped showing
// knowledge/, evals/ and state/ because one of them was never updated.
export const WORKSPACE_DIRS = [
  "agents",
  "flows",
  "evals",
  "skills",
  "memory",
  "knowledge",
  "tools",
  "hooks",
  "state",
] as const;

const IN_WORKSPACE_DIR = new RegExp(`^(${WORKSPACE_DIRS.join("|")})/`);

// Where the file store mirrors its bytes for a run to read. Deliberately not
// in WORKSPACE_DIRS: that list is the workspace's *source*, and everything
// derived from it — the file tree, the git export, what a deploy may carry —
// treats membership as "this is reviewable text". Blobs are not. Declared
// here rather than in files.ts because saveWorkspace has to know the name to
// preserve it, and store.ts is the module files.ts depends on, not the
// reverse. See files.ts for the whole argument.
export const STORAGE_DIR = "storage";
/** What this directory was called before. Read-only: nothing writes here any
 *  more, but installs created before the rename have bytes under it, and a
 *  workspace whose files vanished on upgrade is a data-loss bug however
 *  cosmetic the cause. `adoptLegacyFilesDir` moves one across, once. */
export const LEGACY_FILES_DIR = "files";

/**
 * Move a pre-rename `files/` directory to `storage/`, once, in place.
 *
 * Called on the paths that resolve the store and the run mirror, so an
 * existing install upgrades the first time either is touched rather than
 * needing a migration step someone has to remember to run. A no-op when
 * `storage/` already exists (the normal case after the first call) or when
 * there is nothing to move (a fresh install).
 */
export function adoptLegacyFilesDir(parent: string): void {
  const current = path.join(parent, STORAGE_DIR);
  const legacy = path.join(parent, LEGACY_FILES_DIR);
  if (fs.existsSync(current) || !fs.existsSync(legacy)) return;
  try {
    fs.renameSync(legacy, current);
  } catch {
    // A rename across devices, or a permission we do not have: copy instead,
    // and leave the original alone rather than risk losing it.
    try {
      fs.cpSync(legacy, current, { recursive: true });
    } catch {
      /* the caller sees an absent directory, which is the pre-rename state */
    }
  }
}

/**
 * Rewrite a pre-rename `mdagent_version:` in an AGENTS.md to `foldrun_version:`,
 * once, in place.
 *
 * The reader used to accept both spellings, which meant the old name lived on
 * forever in files nobody would ever edit. Migrating on touch retires it: the
 * first read of an account or workspace converts the file, and after that
 * there is one name in the codebase and one name on disk.
 *
 * Only the key is touched — same line, same value, same everything else — so
 * a file with comments or unusual formatting comes through unchanged.
 */
export function adoptLegacyVersionKey(dir: string): void {
  for (const name of ["AGENTS.md", "project.md"]) {
    const file = path.join(/*turbopackIgnore: true*/ dir, name);
    let raw: string;
    try {
      raw = fs.readFileSync(/*turbopackIgnore: true*/ file, "utf8");
    } catch {
      continue;
    }
    if (!/^mdagent_version:/m.test(raw)) continue;
    try {
      fs.writeFileSync(file, raw.replace(/^mdagent_version:/m, "foldrun_version:"));
    } catch {
      /* read-only checkout, or a source tree we do not own: the caller reads
         the file either way, and a missing version is a warning, not a stop. */
    }
  }
}

// Where an account keeps its workspaces. Renamed from "projects" once the
// concept settled on *workspace* everywhere else; the old directory is still
// read so an existing install keeps working without a migration step.
const WORKSPACES = "workspaces";
const LEGACY_WORKSPACES = "projects";

function workspacesRoot(tenant: string) {
  const current = path.join(dataRoot(), tenant, WORKSPACES);
  if (fs.existsSync(current)) return current;
  const legacy = path.join(dataRoot(), tenant, LEGACY_WORKSPACES);
  return fs.existsSync(legacy) ? legacy : current;
}
export { isSafeName } from "./tool-names.ts";

export function assertSafeName(name: string, kind: string) {
  if (!isSafeName(name)) throw new Error(`invalid ${kind === "workspace" ? "project" : kind} "${name}" — kebab-case only`);
}

/**
 * A name that is ONE folder under its parent — agents/<name>, never a path.
 * Wider than SAFE_NAME on purpose: an agent imported from
 * `.claude/agents/code_reviewer.md` keeps that file's name, and a run of it
 * must keep working. What it refuses is what makes a name a path: a
 * separator, a dot segment, a NUL. 30 Oct 2026: POST …/agents/<agent>/run
 * and the runner joined the name unchecked, so `..%2F..%2F<tenant>%2F…`
 * reached another account's agent.
 */
export function isOneSegment(name: unknown): name is string {
  // A lone UTF-16 surrogate is no name a folder can have: it is written as
  // U+FFFD, so it would be another name's twin, and encodeURIComponent throws
  // on it (FOL-552, Codex).
  return typeof name === "string" && name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name) && !/\p{Cs}/u.test(name);
}

/**
 * THE rule for an agent's name (FOL-552), wherever one becomes a folder, a
 * record, a file name or a download's `?agent=`: an agent is a folder under
 * agents/, so its name is one segment (isOneSegment) — `_reviewer`,
 * `code_reviewer`, `my agent`, `résumé` are agents. The run outputs store,
 * the volume copy, the download and the backfill all ask this, never a
 * stricter pattern of their own: one that refused a legal agent lost that
 * agent's outputs on a pod-local worker. Where a name becomes a file name in
 * a store it is encoded there (run-outputs.ts), never narrowed.
 */
export function isAgentName(name: unknown): name is string {
  return isOneSegment(name);
}

export function workspaceDir(tenant: string, workspace: string) {
  const single = singleWorkspace();
  if (single) return path.resolve(single);
  assertSafeName(tenant, "tenant");
  assertSafeName(workspace, "workspace");
  // An existing workspace keeps its current home; a new one is created under
  // the canonical name.
  const legacy = path.join(dataRoot(), tenant, LEGACY_WORKSPACES, workspace);
  if (fs.existsSync(legacy)) return legacy;
  return path.join(dataRoot(), tenant, WORKSPACES, workspace);
}

/**
 * The account root — where `library/`, account secrets and the account-wide
 * AGENTS.md live.
 *
 * On a laptop it is wherever `singleAccountRoot` says: the workspace's parent
 * for a flat `my-desk/`, and the account root two levels up for a workspace
 * inside `my-account/workspaces/`. Same rule libraryDir uses, so the two never
 * disagree about where "up" is.
 */
export function accountDir(tenant: string) {
  const single = singleWorkspace();
  if (single) return singleAccountRoot()!;
  assertSafeName(tenant, "tenant");
  return path.join(dataRoot(), tenant);
}

export function inheritedModelSetting(key: "model" | "effort", projectDir: string, tenant: string) {
  const project = settingWord(readAgentsMdKeys(projectDir)[key]);
  if (project) return { value: project, source: "project" as const };
  const team = settingWord(readAgentsMdKeys(accountDir(tenant))[key]);
  if (team) return { value: team, source: "team" as const };
}

/**
 * Create the account's AGENTS.md if it is missing. Returns what it wrote.
 *
 * Called from every path that brings a workspace into being, because there is
 * no separate "create an account" step — the account root accumulates
 * (`library/`, `secrets.json`) as things need it, and its AGENTS.md is one
 * more of those things.
 *
 * Never overwrites, and treats the legacy `project.md` as already-present: the
 * whole file is hand-authored config, and a deploy is not permission to touch
 * a scope the deploy did not ship. `dir` is explicit for `foldrun init`, which
 * writes a workspace to an arbitrary path before anything is pinned to it and
 * so cannot ask accountDir where "up" is.
 */
export function ensureAccountFiles(tenant: string, dir = accountDir(tenant)): string[] {
  const written: string[] = [];
  for (const f of accountFiles(path.basename(path.resolve(dir)))) {
    if (fs.existsSync(path.join(dir, f.path))) continue;
    if (f.path === "AGENTS.md" && fs.existsSync(path.join(dir, "project.md"))) continue;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, f.path), f.content);
    written.push(f.path);
  }
  return written;
}

export type { DeployFile } from "./deploy-file.ts";

// Files whose names are part of a standard, and must be spelled exactly.
// AGENTS.md is the Linux Foundation convention; SKILL.md is the Agent Skills
// standard. Case-insensitive filesystems (macOS, Windows)
// happily accept `Skill.md` locally and then it vanishes on a Linux runtime —
// so the wrong case is rejected here, loudly, with the right spelling.
const CANONICAL = ["AGENTS.md", "SKILL.md"];

/**
 * The format version this build understands.
 *
 * A workspace declares what it targets with `foldrun_version` in AGENTS.md.
 * Without it, the first breaking change to the flow grammar or frontmatter
 * silently changes what everyone's existing files mean — the one failure a
 * format cannot recover from, because there is no error to notice.
 *
 * Missing is treated as "current": nobody's existing workspace breaks by
 * having been written before this existed.
 */
export const FORMAT_VERSION = "0.1";

export interface VersionCheck {
  declared: string | null;
  supported: string;
  /** Set when the workspace targets something this build cannot promise. */
  warning: string | null;
}

export function checkFormatVersion(declared: unknown): VersionCheck {
  const value = typeof declared === "string" ? declared.trim() : null;
  if (!value) return { declared: null, supported: FORMAT_VERSION, warning: null };

  const [major, minor = "0"] = value.split(".");
  const [okMajor, okMinor] = FORMAT_VERSION.split(".");
  if (major !== okMajor) {
    return {
      declared: value,
      supported: FORMAT_VERSION,
      warning:
        `this project targets foldrun format ${value}, and this build understands ` +
        `${FORMAT_VERSION}. A different major version may mean different behaviour — ` +
        `read it as best-effort rather than correct.`,
    };
  }
  if (Number(minor) > Number(okMinor)) {
    return {
      declared: value,
      supported: FORMAT_VERSION,
      warning:
        `this project targets foldrun format ${value}; this build understands ` +
        `${FORMAT_VERSION}. Newer fields will be ignored rather than rejected.`,
    };
  }
  return { declared: value, supported: FORMAT_VERSION, warning: null };
}

export function assertCanonicalCase(rel: string) {
  const base = rel.split("/").pop() ?? rel;
  for (const want of CANONICAL) {
    if (base !== want && base.toLowerCase() === want.toLowerCase()) {
      throw new Error(
        `"${base}" must be spelled exactly "${want}" — it is a standard filename and the case is ` +
          `part of it. Rename it and try again.`,
      );
    }
  }
}

/**
 * What the platform owns inside a workspace directory, in one place.
 *
 * Three separate mechanisms need this exact list and drifted apart while it
 * lived in each of them: deploys must preserve these files, and the run
 * executors (docker and k8s) must not copy them into a sandbox. A platform
 * file added to one list and not the others is either silently wiped by the
 * next deploy or silently handed to every container — both invisible until
 * someone is bitten.
 */
// trigger-log.jsonl: the scheduler's record of why a flow did or did not
// fire (trigger-log.ts). Before it was listed here every deploy erased it.
export const PLATFORM_FILES = ["secrets.json", "hooks.json", "hook-deliveries.jsonl", ".repo.json", "trigger-log.jsonl"];

// The agent engine's own home files. Each step's sandbox runs the Claude
// Agent SDK — the engine, whatever model answers — with its home in the
// agent's folder, and the engine writes its settings (.claude.json, its
// backups), plugin caches and the full transcript of every session
// (.claude/projects/*.jsonl) there. Nothing in foldrun reads them. Copied
// back after every step, they had piled up to 5,274 files and 19 MB in one
// agent's folder on the box by 6 Oct 2026, carried every past conversation
// into every sandbox, and their clashing rewrites were the "write-back
// conflict on .claude.json" lines (and the big merges) of that day. A
// workspace's own .claude/agents/*.md — Claude Code subagents an author
// writes, imported as agents — sits at the workspace root and is untouched.
const ENGINE_HOME_RE = /^agents\/[^/]+\/\.claude([./]|$)/;

/** True for anything the platform, not the author or the agent, writes. */
export function isPlatformPath(rel: string): boolean {
  const norm = rel.replaceAll("\\", "/");
  if (PLATFORM_FILES.includes(norm)) return true;
  // The vault's lock and in-flight temp files (secrets.ts#mutateVaultFile)
  // are the vault, as far as anything outside the platform is concerned.
  if (/(^|\/)secrets\.json\./.test(norm)) return true;
  if (norm === "trigger-log.jsonl.tmp") return true;
  // The revision mirror's in-flight file (`<name>.<pid>.<hex>.mirror-tmp`,
  // workspace-revisions.ts): a crash between its write and its rename leaves
  // it, and the next scan would publish half a file as the author's.
  if (norm.endsWith(".mirror-tmp")) return true;
  if (ENGINE_HOME_RE.test(norm)) return true;
  return norm === "runs" || norm.startsWith("runs/") || norm === ".foldrun" || norm.startsWith(".foldrun/");
}

/** Live project data outside the authority of a repository link. */
export function isRuntimeDataPath(rel: string): boolean {
  return /^(?:agents\/[^/]+\/)?(?:state|storage|memory|runs|outputs)(?:\/|$)/i.test(rel);
}

/** What a deploy keeps whatever it ships — the rule above saveWorkspace's
 *  body. planDeploy reports removals through the same test, so a plan never
 *  lists a file the save would keep. */
export function keptOnDeploy(rel: string, shipped: ReadonlySet<string>, keepSkillAssets = false, preserveRuntimeData = false): boolean {
  return (
    (preserveRuntimeData && isRuntimeDataPath(rel)) ||
    // Platform bookkeeping (the vault, hook rotation state, the delivery
    // log, the trigger log, run history) — losing any of it on deploy
    // silently breaks something: agents lose secrets, a rotated hook
    // un-rotates, the record of why a schedule skipped is gone.
    isPlatformPath(rel) ||
    (keepSkillAssets && !shipped.has(rel) && isSkillAsset(rel)) ||
    /^(?:agents\/[^/]+\/)?state\//.test(rel) ||
    rel === STORAGE_DIR ||
    rel.startsWith(`${STORAGE_DIR}/`) ||
    /^(?:agents\/[^/]+\/)?memory\//.test(rel)
  );
}

/** Check the tree that will exist after the swap. The same state file may
 * deliberately be shipped and kept (the kept bytes win). A file and a
 * directory, or two spellings on a case-insensitive disk, cannot coexist. */
export function replacementProblem(shipped: ReadonlySet<string>, preserved: Iterable<string>, legacy = false) {
  const paths = new Map<string, { name: string; file: boolean; source: string }>();
  const check = (rel: string, incoming: boolean) => {
    const parts = rel.split("/");
    let name = "";
    for (const part of parts) {
      name = name ? name + "/" + part : part;
      const key = name.normalize("NFC").toLowerCase();
      const file = name === rel;
      const other = paths.get(key);
      if (other && (other.file !== file || other.name !== name)) {
        return { where: other.source, message: `conflicts with ${incoming ? "shipped" : "preserved"} path "${rel}" — check file and folder names and case` };
      }
      if (incoming) paths.set(key, { name, file, source: rel });
      else if (!other) break;
    }
  };
  for (const rel of shipped) {
    if (legacy && isSkillAsset(rel)) {
      return { where: rel, message: "update the CLI to deploy skill attachments (Foldrun-Version: 2026-12-18 or later)" };
    }
    const issue = check(rel, true);
    if (issue) return issue;
  }
  for (const rel of preserved) {
    const issue = check(rel, false);
    if (issue) return issue;
  }
}

/** A legacy snapshot knew only editable text. It cannot establish that an
 * attachment was absent. Other binary data is never part of source restore. */
export function trackedOnRestore(file: DeployFile, trackSkillAssets = false): boolean {
  if (/^(?:agents\/[^/]+\/)?scripts\//.test(file.path) && !SCRIPT_EXT.test(file.path)) return false;
  return isSkillAsset(file.path) ? trackSkillAssets : !file.encoding;
}

export function saveWorkspace(
  tenant: string,
  workspace: string,
  files: DeployFile[],
  /** Attribution for the revision this save records. A deploy passes the
   *  commit, which becomes the revision's id. */
  meta: ChangeMeta & {
    commit?: string | null;
    operationId?: string;
    notice?: import("./deploy-events.ts").DeployNotice;
    /** Keep every file that is not editable source — what an agent wrote
     *  into its own folder at run time (a browser profile, a PDF it
     *  downloaded). A restore sets it: history holds source, so a file it
     *  never tracked is not one a restore may take away. */
    keepUntracked?: boolean;
    preserveRuntimeData?: boolean;
    fromOrganizationGit?: boolean;
    forceRevision?: boolean;
    restoredFrom?: string;
    trackSkillAssets?: boolean;
    keepSkillAssets?: boolean;
  } = {},
) {
  if (files.length > 500) throw new Error("too many files");
  // The commit becomes the revision's id: refused here, before the tree is
  // replaced, never after it (history.ts assertCommitId).
  if (meta.commit) assertCommitId(meta.commit);
  for (const f of files) {
    const norm = path.normalize(f.path);
    if (norm.startsWith("..") || path.isAbsolute(norm) || norm.startsWith("runs")) {
      throw new Error(`illegal file path: ${f.path}`);
    }
    assertCanonicalCase(norm);
    const problem = encodingProblem({ ...f, path: norm });
    if (problem) throw new Error(`${f.path}: ${problem}`);
    if (!IN_WORKSPACE_DIR.test(norm) && norm !== "project.md" && norm !== "AGENTS.md") {
      throw new Error(
        `unexpected file: ${f.path} — a project holds AGENTS.md plus ` +
          `${WORKSPACE_DIRS.map((d) => `${d}/`).join(", ")}`,
      );
    }
  }

  for (const [rel, file] of new Map(files.map(f => [path.normalize(f.path), f]))) {
    if (/^(?:agents\/[^/]+\/)?scripts\//.test(rel)) throw new Error(`${rel}: tool/scripts-field — move the program into a folder tool or skill`);
    assertCurrentDefinition(rel, file.content);
  }

  // Deployed shell helpers and folder-tool programs may be invoked directly.
  const isScript = (rel: string) => {
    const norm = path.normalize(rel);
    return /(?:^|\/)scripts\//.test(norm) || (/^tools\/[^/]+\//.test(norm) && !norm.endsWith(".md"));
  };

  const dir = workspaceDir(tenant, workspace);

  recoverDeploy(dir);
  const shipped = new Set(files.map((f) => path.normalize(f.path)));
  // What is there now, for the revision: every editable file's content
  // before this save replaces the tree.
  const before = new Map<string, DeployFile>();
  if (fs.existsSync(/*turbopackIgnore: true*/ dir)) {
    for (const rel of listWorkspaceFiles(tenant, workspace, { skillAssets: true, retiredScripts: "readable" })) {
      try {
        before.set(rel, deployFile(rel, readPlain(path.join(dir, rel))));
      } catch {
        // vanished mid-read; not part of the revision
      }
    }
  }

  const isAgentOwned = (rel: string) => {
    if (keptOnDeploy(rel, shipped, meta.keepSkillAssets, meta.preserveRuntimeData)) return true;
    if (!meta.keepUntracked || shipped.has(rel)) return false;
    const existing = before.get(rel);
    return !existing || !trackedOnRestore(existing, meta.trackSkillAssets);
  };

  const keepPaths: string[] = [];
  const remove: string[] = [];
  const prune: string[] = [];
  for (const rel of entriesNoFollow(dir)) {
    const st = fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) {
      if (!isPlatformPath(rel) && !isRuntimeDataPath(rel)) prune.push(rel);
    } else if (st.isFile() && isAgentOwned(rel)) keepPaths.push(rel);
    else if (!shipped.has(rel) || !st.isFile()) remove.push(rel);
  }
  const issue = replacementProblem(shipped, keepPaths, meta.keepSkillAssets);
  if (issue) throw new Error(`${issue.where}: ${issue.message}`);

  // The scope above has to exist before anything under it runs, and this is
  // the only chokepoint every hosted workspace passes through — the dashboard's
  // New button, the API, and `git push` deploys all land here.
  ensureAccountFiles(tenant);

  const preserved = keepPaths;
  const keep = new Set(preserved);
  const writes = new Map<string, { bytes: Buffer; executable: boolean }>();
  for (const f of files) {
    const rel = path.normalize(f.path);
    if (!keep.has(rel)) writes.set(rel, { bytes: fileBytes(f), executable: isScript(rel) });
  }

  const changes: RevisionFile[] = files.filter(f => !keep.has(path.normalize(f.path))).map((f) => {
    const rel = path.normalize(f.path).split(path.sep).join("/");
    return revisionFile(rel, before.get(rel), f);
  });
  for (const [rel, content] of before) {
    if (!shipped.has(rel) && !keep.has(rel)) changes.push(revisionFile(rel, content));
  }
  // Choose the revision id before publishing the intent so replay after
  // any rename records the same operation, including in a mirror pod.
  const id = meta.commit && !readRevisionLocal(tenant, workspace, meta.commit) ? meta.commit : newRevisionId();
  replaceSource(dir, remove, prune.reverse(), writes, { tenant, scope: workspace, files: changes, notice: meta.notice, refreshBundles: true, meta: {
    id, operationId: meta.operationId ?? randomBytes(12).toString("hex"), fromOrganizationGit: meta.fromOrganizationGit,
    by: meta.by ?? (meta.commit ? "deploy" : "system"),
    message: meta.message ?? (meta.commit ? `deployed ${meta.commit.slice(0, 7)}` : undefined),
    restoredFrom: meta.restoredFrom,
    forceRevision: meta.forceRevision || !!meta.restoredFrom,
    commit: meta.commit ?? null,
  } }, keepPaths);



  // Here, not in deployWorkspace: a workspace CREATED with files (the API's
  // create, the CLI's first deploy, a template) comes through this function
  // without going through deployWorkspace, and the first live check found
  // exactly that — a new desk's cron was seen on the five-minute rescan, not
  // the next tick.
  workspaceChanged(tenant, workspace, "deploy");

  return { preserved: preserved.length };
}

// The prompt-facing index for an OKF bundle (memory/ or knowledge/).
//
// The on-disk artifact is index.md, written by syncIndex and conformant with
// the spec. This builds the same listing with paths the agent can actually
// open, plus the v0.2 signals that change how a fact should be treated: a
// stale price list or an unverified claim should not read like a confirmed
// one.
//
// There is no curated preamble. A hand-written MEMORY.md used to be read in
// ahead of this listing, and it was a reserved name we invented inside someone
// else's format — a consumer applying OKF's rules saw an untyped concept and
// rejected the bundle. Shared prose belongs in AGENTS.md, which is already the
// place for context every agent here gets.
export function buildMemoryIndex(dir: string, prefix = ""): string | null {
  if (!fs.existsSync(dir)) return null;

  const lines: string[] = [];
  for (const doc of readBundle(dir)) {
    const marks = [
      doc.type && doc.type !== "Memory" ? doc.type : null,
      doc.status !== "stable" ? doc.status : null,
      doc.stale ? `STALE since ${doc.staleAfter} — confirm before relying on it` : null,
      // Same signals as the on-disk index, one definition — see provenanceMarks.
      // This is the copy a model reads mid-run, so it is the one that decides
      // whether it treats its own earlier guess as a fact.
      ...provenanceMarks(doc),
    ].filter(Boolean);
    lines.push(
      `- [${doc.title}](${prefix}${doc.file})` +
        (doc.description ? ` — ${doc.description}` : "") +
        (marks.length ? ` _(${marks.join(", ")})_` : ""),
    );
  }

  return lines.length ? lines.join("\n") : null;
}

// Workspace-scoped shared assets: skills/, memory/, tools/ sit beside agents/
// and are available to every agent in that workspace.
export function workspaceMemoryIndex(tenant: string, workspace: string): string | null {
  return buildMemoryIndex(path.join(workspaceDir(tenant, workspace), "memory"), "project/memory/");
}

// Knowledge is what you *gave* an agent — stable reference material an agent
// reads and never rewrites. Memory is what it *learned* and authors itself.
// Keeping them apart matters: a price list an agent silently edits is a bug,
// and a fact it discovered that you have to maintain by hand is a chore.
export function knowledgeIndex(dir: string, prefix = ""): string | null {
  return buildMemoryIndex(dir, prefix);
}

export function workspaceKnowledgeIndex(tenant: string, workspace: string): string | null {
  return knowledgeIndex(path.join(workspaceDir(tenant, workspace), "knowledge"), "project/knowledge/");
}

// One noun for capability. A tools/<name>.md file declares either an HTTP
// endpoint or a script — `type:` says which, and it's inferred when omitted
// (a `base:` means http, a `run:` means script). Both are granted the same
// way, with `tools: [name]`.
// An MCP server an agent can connect to. MCP is the cross-vendor standard for
// tools (Anthropic, OpenAI, Google), so accepting a server here is what lets
// someone reuse the ecosystem instead of re-describing an integration we
// already have a format for. Both transports the SDK supports are allowed:
// a local process (`command`) or a remote endpoint (`url`).
const asRecord = (v: unknown): Record<string, string> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, String(x)]))
    : {};

export interface McpSpec {
  name: string;
  description: string;
  command?: string;
  args: string[];
  env: Record<string, string>; // values may contain ${SECRET_NAME}
  url?: string;
  type?: "sse";
  headers: Record<string, string>;
}

/** `outward: true` in a tool's frontmatter: this one sends, posts, buys,
 *  publishes or uploads. It changes nothing at run time — `check` uses it to
 *  insist the step that grants it has a verify or a gate. */
export type OutwardMark = { outward?: boolean };

export type ToolDef =
  // `transport: graphql` is kind http too: an ApiSpec with one endpoint and
  // a `graphql` half (graphql-tools.ts), so secrets, egress grants, rate and
  // limits are the HTTP tool's own and every reader of a def keeps working.
  | ({ kind: "http"; name: string; spec: ApiSpec } & OutwardMark)
  | ({ kind: "script"; name: string; spec: Record<string, unknown> } & OutwardMark)
  | ({ kind: "mcp"; name: string; spec: McpSpec } & OutwardMark);

/**
 * The program inside a single-file script tool: the first fenced block whose
 * language tag names a runnable language. By tag, not by position — a body
 * legitimately opens with a \`\`\`yaml example of the tools: line, and running
 * the documentation would be a memorable bug. Untagged fences never qualify:
 * "which block is the program" must be answerable by reading, not guessing.
 */
export function fencedCode(body: string): { code: string; ext: string } | null {
  const block = fencedCodeBlock(body);
  return block ? { code: block.code, ext: block.ext } : null;
}

/**
 * The same block, with where it sits — for the migration that lifts a
 * single-file tool's program out into a file beside it. Extracting the code
 * and then removing it from the body are the same question asked twice, and
 * a second copy of the language table is how they would come to disagree.
 */
export function fencedCodeBlock(
  body: string,
): { code: string; ext: string; start: number; end: number } | null {
  const EXT: Record<string, string> = {
    js: ".mjs", mjs: ".mjs", javascript: ".mjs", ts: ".mjs",
    python: ".py", py: ".py", bash: ".sh", sh: ".sh", ruby: ".rb", rb: ".rb",
  };
  for (const m of body.matchAll(/```([a-zA-Z0-9]+)\r?\n([\s\S]*?)```/g)) {
    const ext = EXT[m[1].toLowerCase()];
    if (ext && m[2].trim()) {
      return { code: m[2], ext, start: m.index!, end: m.index! + m[0].length };
    }
  }
  return null;
}

/**
 * `outward: true` — this tool changes something that is not ours: it sends,
 * posts, buys, publishes, uploads. The runtime does not treat it differently;
 * `check` does, because the step that uses one is the step where a silent
 * failure costs something that cannot be taken back. See `lintFlow`.
 */
export function toolIsOutward(data: Record<string, unknown>): boolean {
  return data.outward === true;
}

/** How much of a tool.md body rides to the model with the tool. */
export const TOOL_GUIDE_MAX = 6000;

/**
 * The prose under a tool.md's frontmatter: how to call it, what it refuses,
 * what its output means. Only `description:` used to reach the model, so
 * agents invented what the body documented (5 Oct 2026). The fenced program
 * of a single-file tool is code, not guidance, and stays out.
 */
export function toolGuide(body: string | undefined, inlineProgram = false): string | undefined {
  if (!body) return undefined;
  let text = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  // Only a single-file tool's program is cut; in a `run:` tool every fenced
  // block is an example of a call, which is exactly what the model needs.
  const inline = inlineProgram ? fencedCodeBlock(text) : null;
  if (inline) text = text.slice(0, inline.start) + text.slice(inline.end);
  text = text.trim();
  if (!text) return undefined;
  return text.length > TOOL_GUIDE_MAX ? `${text.slice(0, TOOL_GUIDE_MAX)}\n\n[the rest of tool.md is cut here]` : text;
}

/**
 * An MCP server's definition: `command:` (stdio) or `url:` (http). An
 * agent's inline `mcpServers:` entry is always one, whatever else it says,
 * so the runner reads those here rather than through parseToolDef.
 */
export function parseMcpDef(data: unknown, name: string): ToolDef | null {
  // `mcpServers: {docs: null}` (or a string, a list) is no server: skipped,
  // as the old `{ ...raw }` spread made it, never a throw in agentContext.
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return mcpDefOf(data as Record<string, unknown>, name);
}

function mcpDefOf(data: Record<string, unknown>, name: string): ToolDef | null {
  const command = typeof data.command === "string" ? data.command : undefined;
  const url = typeof data.url === "string" ? data.url : undefined;
  if (!command && !url) return null;
  return {
    kind: "mcp",
    name,
    spec: {
      name,
      description: typeof data.description === "string" ? data.description : "",
      command,
      args: Array.isArray(data.args) ? data.args.map(String) : [],
      env: asRecord(data.env),
      url,
      ...(url && data.type === "sse" ? { type: "sse" as const } : {}),
      headers: asRecord(data.headers),
    },
  };
}

export function parseToolDef(
  data: Record<string, unknown>,
  fallbackName: string,
  body?: string,
  /** Reads a file named beside the tool file (a GraphQL tool's `.graphql`
   *  operations), when the caller knows the folder. Without it, a file is a
   *  document "not read here" and resolves to no operation. */
  readFile?: (rel: string) => { text: string } | { error: string },
): ToolDef | null {
  const name = readToolName(data.name, fallbackName);
  // What the tool is follows from its fields (tool-sort.ts): run: is code,
  // url: wss:// a WebSocket, url: with operations: GraphQL, target: gRPC,
  // command: an MCP server, base: an HTTP API. An old `transport:` (or the
  // older `type: http|script|mcp`) decides only where the fields cannot —
  // url: alone, a single-file program — and check says to delete it.
  // Nothing at all falls through to the HTTP reader, which finds no base.
  const sorted = toolSort(data, body);
  const kind = sorted?.sort === "code" ? "script" : sorted?.sort === "mcp" ? "mcp" : "http";

  // `transport: grpc` (FOL-680): an ApiSpec too, its base the target as a
  // URL (https://host[:port]) so the egress grant, network: and limits:
  // read it as they read any API; its .proto files read from beside it.
  if (sorted?.protocol === "grpc") {
    const grpc = grpcFromTool(data, readFile);
    if (!grpc) return null;
    const [api] = parseApis([{ ...data, name, base: targetBase(grpc.target), methods: ["POST"], openapi: undefined, operations: undefined, query: undefined }]);
    if (!api) return null;
    const guide = toolGuide(body);
    return { kind: "http", name, spec: { ...api, ...(guide ? { guide } : {}), grpc } };
  }
  if (sorted?.protocol === "graphql") {
    const url = typeof data.url === "string" ? data.url.trim() : "";
    if (!url) return null;
    // The HTTP tool's own reader, so headers, rate, timeout and the
    // install's ${FOLDRUN_API_URL} read the same; one endpoint, POST only.
    const [api] = parseApis([{ ...data, name, base: url, methods: ["POST"], openapi: undefined, operations: undefined, query: undefined }]);
    if (!api) return null;
    // An endpoint is posted to exactly as written: parseApis trims a base's
    // trailing slash (paths are appended to it), and `/graphql/` is not
    // `/graphql` to a slash-sensitive server (Codex r8).
    if (url.endsWith("/") && !api.base.endsWith("/")) api.base += "/";
    const guide = toolGuide(body);
    return { kind: "http", name, spec: { ...api, ...(guide ? { guide } : {}), graphql: graphqlFromTool(data, readFile) } };
  }
  // `transport: websocket` (FOL-681): an HTTP tool to every reader of a def
  // (secrets, egress grant for the URL's host, rate, timeout, limits), its
  // address the socket's own and nothing appended to it.
  if (sorted?.protocol === "websocket") {
    const url = typeof data.url === "string" ? data.url.trim() : "";
    // A tool that cannot be used is built refused, exposing nothing — never
    // a send tool granted anyway (methods: [GET] meant as "read only", Codex
    // r8), never dropped so that an account tool of the same name answers
    // instead (Codex r9, r10). `foldrun check` names it (config/websocket).
    const foreign = ["base", "methods", "openapi", "operations"].filter((k) => data[k] !== undefined);
    // The whole address, as it will be opened (a port past 65535, or 0, is
    // no address): checked here so a tool that cannot open grants nothing
    // (Codex r11). One still naming a platform variable is said at run time.
    const expanded = expandPlatformVars(url);
    const unusable = (() => {
      if (/\$\{[A-Z_]+\}/.test(expanded)) return false;
      try {
        const u = new URL(expanded);
        return u.port === "0" || !u.hostname;
      } catch {
        return true;
      }
    })();
    const badUrl = !/^wss?:\/\//i.test(url) ? (url ? "url: is not a ws:// or wss:// address" : "url: is missing — a WebSocket tool needs url: wss://…") : unusable ? "url: is not an address a socket can open" : null;
    const refused =
      badUrl ?? (foreign.length ? `${foreign.map((k) => `${k}:`).join(", ")} ${foreign.length === 1 ? "is" : "are"} an HTTP tool's, not read by a WebSocket tool — remove ${foreign.length === 1 ? "it" : "them"}` : undefined);
    const [api] = parseApis([{ ...data, name, base: badUrl ? "wss://refused.invalid" : url, methods: ["GET"], openapi: undefined, operations: undefined }]);
    if (!api) return null;
    // The address as written: parseApis trims a trailing slash, which a
    // server may route on (as the GraphQL endpoint, Codex r8 of FOL-679).
    api.base = expandPlatformVars(url);
    const guide = toolGuide(body);
    const websocket = websocketFromTool(data);
    if (refused) {
      // Refused, it grants the step nothing either: no secret is resolved
      // for it and no host joins the network list (Codex r10).
      websocket.refused = refused;
      websocket.secrets = [];
      websocket.headers = {};
      api.base = "";
      api.headers = {};
      api.query = {};
    }
    return { kind: "http", name, spec: { ...api, ...(guide ? { guide } : {}), websocket } };
  }
  if (kind === "mcp") return parseMcpDef(data, name);
  if (kind === "script") {
    // `guide` is the body's, never the frontmatter's: an author's `guide:`
    // would otherwise ride to the model in place of the manual.
    if ("guide" in data) { data = { ...data }; delete data.guide; }
    // The program is a run: path, or the file's own fenced code block — the
    // single-file form, which is what lets a script tool read and edit like
    // every other markdown document.
    if (typeof data.run === "string") {
      const guide = toolGuide(body);
      return { kind: "script", name, spec: { ...data, name, ...(guide ? { guide } : {}) } };
    }
    const inline = body ? fencedCode(body) : null;
    if (!inline) return null;
    const guide = toolGuide(body, true);
    return { kind: "script", name, spec: { ...data, name, code: inline.code, codeExt: inline.ext, ...(guide ? { guide } : {}) } };
  }
  const [spec] = parseApis([{ ...data, name }]);
  const guide = toolGuide(body);
  return spec ? { kind: "http", name, spec: guide ? { ...spec, guide } : spec } : null;
}

/**
 * Tools in a directory, in both shapes.
 *
 *   tools/email.md            flat — a definition and nothing else
 *   tools/bounce-verify/      folder — tool.md plus the code it runs
 *     tool.md
 *     run.mjs
 *
 * The folder is the shape to write. A script tool is a definition and an
 * executable that cannot be separated — point `run:` at the wrong scope and
 * the tool silently resolves to nothing — so keeping them in one directory
 * is what stops the two from ever disagreeing. It is also how skills already
 * work, which is the pattern people have seen.
 *
 * A folder tool's `run:` is relative to its own folder, and rewritten here
 * to the scope-qualified path the runner resolves. That is the point of the
 * shape: the definition never names the scope it lives in, so the same
 * folder works copied into a workspace or installed at the account.
 *
 * Flat files keep working unchanged — the shape is a migration, not a break.
 */
/**
 * A folder tool's `requirements.txt` and `package.json`, as a `runtime:`
 * block. Requirement lines only: comments and blanks are left out, and so
 * are options — whole option lines (`-r`, `--index-url`, `-e`) and the ones
 * a requirement carries (`--hash=…`). Options never reach the installer,
 * which takes them from the same argv as its operands; their NAMES are kept
 * in `ignored`, never their values (an index URL can carry a password), so
 * the build log can say what was not applied. Anything else that is not a
 * requirement is refused later by parseRuntime with a log line, the same as
 * it would be in tool.md. `dependencies` only — a tool's dev dependencies
 * are its author's, not its runtime's.
 */
export function folderRuntime(folder: string): Record<string, unknown> | null {
  const out: { packages?: string[]; npm?: string[]; node?: boolean; ignored?: string[] } = {};
  const req = path.join(folder, "requirements.txt");
  if (fs.existsSync(req)) {
    const packages: string[] = [];
    const ignored = new Set<string>();
    // Logical lines: a trailing backslash continues onto the next, which is
    // how pip-compile --generate-hashes writes every pin. Read line by line,
    // `pandas==2.1 \` became `pandas==2.1\`, was refused as invalid, and
    // its hash lines were dropped as options: a hash-pinned file installed
    // nothing at all.
    const logical = fs.readFileSync(req, "utf8").replace(/\\\r?\n/g, " ").split(/\r?\n/);
    for (const raw of logical) {
      const line = raw.replace(/(^|\s)#.*$/, "").trim();
      if (!line) continue;
      // The requirement is what comes before its first option.
      const [head, ...opts] = line.split(/\s+(?=-)/);
      for (const o of line.startsWith("-") ? [line, ...opts] : opts) ignored.add(o.split(/[\s=]/)[0]);
      if (line.startsWith("-")) continue;
      const requirement = head.replace(/\s+/g, "");
      if (requirement) packages.push(requirement);
    }
    if (packages.length) out.packages = packages;
    if (ignored.size) out.ignored = [...ignored];
  }
  const pkg = path.join(folder, "package.json");
  if (fs.existsSync(pkg)) {
    try {
      const deps = (JSON.parse(fs.readFileSync(pkg, "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {};
      const npm = Object.entries(deps).map(([name, range]) => (range && range !== "*" && range !== "latest" ? `${name}@${range}` : name));
      if (npm.length) {
        out.npm = npm;
        out.node = true;
      }
    } catch {
      // An unreadable package.json declares nothing; tool.md still can.
    }
  }
  return out.packages || out.npm || out.ignored ? out : null;
}

/** tool.md's own `runtime:` plus what the folder's files add. */
function mergeRuntimeBlocks(own: unknown, extra: Record<string, unknown>): Record<string, unknown> {
  const base = own && typeof own === "object" && !Array.isArray(own) ? { ...(own as Record<string, unknown>) } : {};
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const packages = [...new Set([...list(base.packages ?? base.pip), ...list(extra.packages)])];
  const npm = [...new Set([...list(base.npm), ...list(extra.npm)])];
  const ignored = [...new Set([...list(base.ignored), ...list(extra.ignored)])];
  delete base.pip;
  return {
    ...base,
    ...(packages.length ? { packages } : {}),
    ...(npm.length ? { npm } : {}),
    ...(ignored.length ? { ignored } : {}),
    ...(extra.node && base.node === undefined ? { node: true } : {}),
  };
}

function readToolDir(dir: string, scope: "workspace" | "account" = "workspace"): Record<string, ToolDef> {
  if (!fs.existsSync(dir)) return {};
  const out: Record<string, ToolDef> = {};
  const broken: string[] = [];

  const add = (manifest: string, fallbackName: string, folder: string | null) => {
    try {
      const { data, content } = matter(fs.readFileSync(manifest, "utf8"));
      // A COPY, because the qualification below is a mutation and the object
      // is not ours: gray-matter caches its result by the input string, so two
      // byte-identical definitions at different scopes are handed the same
      // `data` object. Mutating it in place stamped the first reader's scope
      // onto the second — an account tool whose `run:` came back
      // `workspace/tools/…`, resolving to a path in whichever workspace was
      // read first, and therefore to nothing. Silent, and dependent on read
      // order, which is the worst pair of properties a bug can have.
      //
      // Real case: the same `browser` tool installed at the account and in a
      // workspace, which is exactly what installing one gallery tool twice
      // produces.
      const d = { ...(data as Record<string, unknown>) };
      // A folder tool's code sits beside its definition; qualify the path so
      // the runner can find it from an agent directory two levels down.
      if (folder && typeof d.run === "string" && !/^(project|workspace|organization|account|shared|library)\//.test(d.run)) {
        d.run = `${scope}/tools/${folder}/${d.run.replace(/^\.\//, "")}`;
      }
      // The ecosystem's own dependency files, beside the code that needs them,
      // count as `runtime:` — a tool copied out of a repo keeps working.
      if (folder) {
        const extra = folderRuntime(path.join(dir, folder));
        if (extra) d.runtime = mergeRuntimeBlocks(d.runtime, extra);
      }
      // A GraphQL tool's `.graphql` files sit beside its tool file, in its
      // folder or in tools/ for a flat one, and are read from there only.
      const def = parseToolDef(d, fallbackName, content, graphqlFileReader(folder ? path.join(dir, folder) : dir));
      // `outward: true` rides on the definition so a caller that resolved the
      // grants — `check` — can ask which agents can act outside the workspace
      // without reading every tool file a second time.
      if (def) out[def.name] = toolIsOutward(d) ? { ...def, outward: true } : def;
      else broken.push(`${fallbackName}: no base, run, command or fenced code block — nothing to call`);
    } catch (err) {
      // A malformed definition must not fail every run in the workspace. But
      // it must not vanish either: dropped silently, a tool with a YAML typo
      // is indistinguishable from one that was never created, and the agent
      // that opted into it is told the tool "is not in the workspace" —
      // which sends its author looking in the wrong place entirely.
      broken.push(`${fallbackName}: ${err instanceof Error ? err.message.split("\n")[0] : "unreadable"}`);
    }
  };

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const manifest = path.join(dir, entry.name, "tool.md");
      if (fs.existsSync(manifest)) add(manifest, entry.name, entry.name);
      continue;
    }
    if (!entry.name.endsWith(".md")) continue;
    add(path.join(dir, entry.name), entry.name.replace(/\.md$/, ""), null);
  }
  // Reported through the definitions map so a caller that only wants tools
  // can ignore it, and the runner can say what is actually wrong.
  brokenTools.set(dir, broken);
  return out;
}

/** Why a tool in this directory failed to load, keyed by directory. */
const brokenTools = new Map<string, string[]>();

/** Definitions that exist on disk but could not be read, for the scopes an
 *  agent draws on. Empty when everything parsed. */
export function brokenToolReport(tenant: string, workspace: string): string[] {
  const dirs = [
    path.join(workspaceDir(tenant, workspace), "tools"),
    path.join(dataRoot(), tenant, "library", "tools"),
  ];
  return dirs.flatMap((d) => brokenTools.get(d) ?? []);
}

export function workspaceTools(tenant: string, workspace: string): Record<string, ToolDef> {
  return readToolDir(path.join(workspaceDir(tenant, workspace), "tools"), "workspace");
}

export { readToolDir };

// An API an agent may call. The platform turns each one into a single tool
// scoped to `base`, resolving ${SECRET} placeholders server-side so the
// agent never sees credentials.
export interface ApiSpec {
  name: string;
  base: string;
  description: string;
  /** The tool.md body, for the model (see toolGuide). */
  guide?: string;
  headers: Record<string, string>; // values may contain ${SECRET_NAME}
  query: Record<string, string>; // always-appended query params (e.g. api keys)
  methods: string[]; // allowed HTTP methods; default GET only
  /** Seconds a call may take, when the tool.md says so. Unset: no clock. */
  timeout?: number;
  /** An OpenAPI 3.x document describing the API: a path relative to the
   *  workspace root (`tools/hubspot/openapi.json`, JSON or YAML) or an
   *  https URL. Each operation becomes its own typed tool. */
  openapi?: string;
  /** Which of the document's operations to expose — operationIds or
   *  `"METHOD /path"` strings. Absent: every operation, capped at 60.
   *  Present: only these, and the generic `call_<api>` tool is withheld —
   *  always. If none of them resolve (document missing, moved, or an
   *  operation renamed) the API gets no tools that run: it fails closed. */
  operations?: string[];
  /** Calls per second this API may see from one step: `count` is the burst
   *  the bucket holds, `perSec` the refill rate. `"5/s"` → {5, 5};
   *  `"100/m"` → {100, 1.67}. A call over the limit waits, never fails. */
  rate?: { count: number; perSec: number };
  /** The operations the `openapi:` document yielded, filled in by
   *  attachOperations (openapi.ts) before the step is assembled. parseApis
   *  leaves it unset. Plain JSON: this crosses into the run container. */
  resolvedOperations?: import("./openapi.ts").OperationSpec[];
  /** `transport: graphql` — the endpoint is `base`; this is the rest
   *  (graphql-tools.ts). Absent on every plain HTTP API. */
  graphql?: GraphqlSpec;
  /** `transport: websocket` — the socket's address is `base`, kept exactly
   *  as written; this is the rest (websocket-tools.ts). */
  websocket?: WebsocketSpec;
  /** `transport: grpc` — the target is `base` (https://host[:port]); this is
   *  the rest (grpc-tools.ts). Absent on every other API. */
  grpc?: GrpcSpec;
}

export interface AgentInfo {
  name: string;
  description: string;
  /** `owner:` — the person accountable for this agent: its own, else the
   *  workspace AGENTS.md's, else the account's. Null when none of the three
   *  names one. */
  owner: string | null;
  metadata?: Record<string, unknown>;
  /** Which of the three `owner` came from. */
  ownerFrom: OwnerSource | null;
  /** What it runs on: its own `model:`, else the runtime's default. */
  model: string;
  /** Its own `model:` as written, as text; absent when the file names none
   *  (it inherits). An editor starts from this, not from `model`. */
  declaredModel?: string;
  /** The other half of model selection. listAgents has always returned it;
   *  the interface did not say so, so every consumer had to re-read the file
   *  to show it. */
  effort: string | null;
  tools: string[];
  apis: ApiSpec[];
  /** `remotes:` — the outside A2A agents it may call, the entries that read
   *  (a2a-remotes.ts). Never a token: names, card URLs, secret NAMES. */
  remotes?: RemoteSpec[];
  /** The author's own tools named in `tools:` — the subset that is not a
   *  built-in. Same list as `tools`, minus what the runtime provides. */
  ownTools: string[];
  /** The bare names in `tools:` that grant (no `[[link]]`, no `{x: ask}`):
   *  what the Tools page counts as a built-in grant. */
  builtinTools?: string[];
  /** The `[[link]]` names in `tools:`: the author's own tools. */
  linkedTools?: string[];
  /** Names still written under the removed `use:` key. Nothing is granted
   *  for them; `foldrun check` and the run log say what to write instead. */
  legacyUse: string[];
  /** Retired built-in names still in `tools:` (files, bash) — granted, but
   *  `check` says what to write instead. */
  retiredTools: string[];
  /** FOL-668: why this agent cannot run a reuse: step, read from its frontmatter; null when it can. */
  reuseProblem?: string | null;
  /** Colleagues this agent may consult mid-run (`agents:`) — each becomes a
   *  consult_<name> tool. The team's edges, as the author drew them. */
  consults: string[];
  /** Colleagues this agent may DELEGATE to (`subagents:`) — each runs with
   *  its own context and its own tools, no wider than this agent's. */
  subagents: string[];
  /** `sandbox: own` — delegated to, it runs each job in its own sandbox. */
  sandbox?: "own";
  /** The `skills:` allowlist, or null when the field is absent — which is
   *  not the same thing: absent inherits every skill in scope, an empty
   *  list withholds all of them. */
  skills: string[] | null;
  secrets: string[];
  /** `budget:` — the most this agent may spend in ONE run, in USD, across
   *  every step it takes in it; null is no cap. Per run and nothing else:
   *  an agent has no calendar, the workspace and the account do. */
  budget: number | null;
  /** What is wrong with the `budget:` line, or null. */
  budgetProblem: string | null;
  /** `timezone:` — the calendar this agent works to, nearest-wins over its
   *  flow's, its workspace's and the account's. Null inherits. */
  timezone: string | null;
  /** What is wrong with the `timezone:` line, or null. */
  timezoneProblem: string | null;
  languageProblem: string | null;
  /** region:/currency:/units:/calendar: values that cannot be read. */
  localeProblems: string[];
  /** `web:` values that cannot work. The run says
   *  so in its trail and carries on; check and deploy say so first. */
  webProblems: string[];
  /** `web:` that works but should change — the old `session:` key, a pinned
   *  user agent behind the runner image's Chrome (when this process knows
   *  that Chrome: FOLDRUN_RUNNER_ENGINES). Warnings, never refusals. */
  webWarnings: string[];
  /** `schedule:` written on an agent, which nothing runs — only a flow has
   *  a clock. The message, or null when there is no such line. */
  scheduleProblem: string | null;
  /** `limits:` — the agent's own per-step call limits, as readable. */
  limits: Record<string, number>;
  /** What is wrong with the `limits:` block's shape; key-vs-grant problems
   *  need the tool lists, and `check` adds them (limits.ts limitKeyProblems). */
  limitProblems: string[];
  /** What cannot be read in `network:` (network.ts) — a level that is not
   *  one, a site with a scheme or a path. */
  networkProblems: string[];
  /** The sites this agent's steps may reach, resolved the way a run
   *  resolves them — its `network:`, the workspace's, the account's, and
   *  the default (open when it may fetch or browse the web, else trusted).
   *  `implied` here is its `apis:` hosts; a run also adds its MCP servers',
   *  its web providers' and its bound secrets' sites. */
  /** browses: the step may browse; enforceWanted and browseVendor are what
   *  this folder says toward browseVerdict (FOL-110) — the install says the rest. */
  /** search: this folder's half of search-egress.ts searchDoorWanted — the
   *  web tool, the actions written in web: (null: all), and the searching
   *  actions a provider answers (FOL-128). */
  network: NetworkPolicy & {
    readsWeb: boolean;
    browses: boolean;
    enforceWanted: boolean;
    browseVendor: string | null;
    search: { web: boolean; actions: string[] | null; provided: SearchingAction[] };
  };
  /** Tools this agent declares inline rather than in `tools:` — `apis:`,
   *  and `mcpServers:` names — which a limit may also name. */
  inlineTools: string[];
  /** agent.md's frontmatter does not parse (bad YAML): the agent is listed
   *  with defaults and this says why, rather than the listing throwing —
   *  one broken file once took down every account's worker (20 Oct 2026). */
  frontmatterError?: string;
}

// Recognised HTTP verbs a tool may declare. Deliberately NOT named
// "safe methods" — in HTTP that term means "no side effects" (GET, HEAD), and
// DELETE is the opposite. This is an allowlist: unknown or exotic verbs are
// dropped rather than passed to fetch, and a tool that declares none is
// read-only, because the least dangerous thing should happen when a file says
// nothing.
const ALLOWED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

// Model and effort words live in model-names.ts (FOL-265); exported from
// here too, as before.
export { CLAUDE_FAMILIES, DEFAULT_MODEL, FAMILY_ENV_NAMES, wireModelOf, claudeFamily, isLatestFamily, resolveModel, retiredModelWord, retiredModelMessage, resolveEffort, isEffortWord } from "./model-names.ts";
export { EFFORT_LEVELS } from "./frontmatter-fields.ts";
export type { ClaudeFamily, Effort } from "./model-names.ts";
import { CLAUDE_FAMILIES, DEFAULT_MODEL, FAMILY_ENV_NAMES, isLatestFamily, resolveEffort, retiredModelWord, retiredModelMessage, settingWord, type ClaudeFamily } from "./model-names.ts";

const RATE_UNIT_SECONDS: Record<string, number> = {
  s: 1, sec: 1, second: 1,
  m: 60, min: 60, minute: 60,
  h: 3600, hr: 3600, hour: 3600,
};

/** `"5/s"`, `"100/m"`, `"1000/h"` → a bucket size and refill rate. Null for
 *  anything else: an unreadable limit is ignored rather than guessed. */
export function parseRate(value: unknown): { count: number; perSec: number } | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return { count: value, perSec: value };
  }
  if (typeof value !== "string") return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*\/\s*([a-z]+)\s*$/i.exec(value);
  if (!m) return null;
  const count = Number(m[1]);
  const unit = RATE_UNIT_SECONDS[m[2].toLowerCase()];
  if (!(count > 0) || !unit) return null;
  return { count, perSec: count / unit };
}

// apis: frontmatter:
//   apis:
//     - name: google_ads
//       base: https://googleads.googleapis.com/v18
//       description: Google Ads REST API. Use searchStream for metrics.
//       methods: [GET, POST]
//       headers:
//         Authorization: Bearer ${GOOGLE_ADS_TOKEN}
//         developer-token: ${GOOGLE_ADS_DEV_TOKEN}
//       openapi: tools/google_ads/openapi.yaml   # optional: typed tools
//       operations: [searchStream, "GET /customers/{id}"]
//       rate: 10/s                               # or 100/m, 1000/h

export function parseApis(raw: unknown): ApiSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: ApiSpec[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const name = typeof e.name === "string" ? e.name : null;
    const base = typeof e.base === "string" ? e.base : null;
    if (!name || !base) continue;
    const asRecordLocal = (v: unknown): Record<string, string> =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, String(x)]))
        : {};
    const methods = Array.isArray(e.methods)
      ? e.methods.map((m) => String(m).toUpperCase()).filter((m) => ALLOWED_METHODS.includes(m))
      : ["GET"];
    const rate = parseRate(e.rate);
    const operations = Array.isArray(e.operations)
      ? e.operations.map((o) => String(o).trim()).filter(Boolean)
      : null;
    out.push({
      name: name.replace(/[^a-zA-Z0-9_]/g, "_"),
      ...(Number(e.timeout) > 0 ? { timeout: Number(e.timeout) } : {}),
      // `${FOLDRUN_API_URL}` and `${FOLDRUN_PUBLIC_URL}` are the install's own
      // addresses, filled here on the host so a desk never names one.
      base: trimSlashes(expandPlatformVars(base)),
      description: typeof e.description === "string" ? e.description : "",
      headers: asRecordLocal(e.headers),
      query: asRecordLocal(e.query),
      methods: methods.length ? methods : ["GET"],
      ...(typeof e.openapi === "string" && e.openapi.trim() ? { openapi: e.openapi.trim() } : {}),
      // An explicit list, even an empty one, means "only these" — the
      // generic tool is withheld. Absent means "everything, plus call_<api>".
      ...(operations ? { operations } : {}),
      ...(rate ? { rate } : {}),
    });
  }
  return out;
}

export interface FlowStep {
  /** Frontmatter caps from expanded subflows, outside first. */
  nestedCaps?: Record<string, unknown>[];
  agent: string;
  instruction: string;
  /** The instruction was written over more than one line and the parser
   *  joined them. It runs, but `foldrun check` says so: a wrapped
   *  instruction is one editor keystroke away from being a paragraph of
   *  prose the parser has to guess about. */
  wrapped?: boolean;
  group: number; // steps sharing a group number run in parallel
  optional: boolean; // "2?" — tolerate the agent’s own failure
  /** Set when the step targets another flow (`[[flow:name]]`) instead of an agent. */
  subflow?: string;
  /** `run:` — the step runs this shell command and calls no model (FOL-667). The named agent gives only its
   *  environment (sandbox, runtime, secrets, network, hooks). Kept exactly as written: never unquoted, never
   *  filled with an input, the previous result or an item — those reach the command as files and stdin. */
  run?: string;
  /** `context:` (FOL-668) — `all` (the default) hands the step the earlier steps' results and data; `inputs`
   *  hands it only its instruction and the files its `inputs:` names, never <previous_step_results> or
   *  <previous_step_data>. */
  context?: "all" | "inputs";
  /** `reuse: true` (FOL-668) — when everything this step is given matches a step that already passed (within
   *  7 days, same project), its stored answer is used: no model call, no sandbox, no charge. Read-only
   *  checkers only: `stepReuseProblems` lists what makes a step ineligible. */
  reuse?: boolean;
  /** `inputs:` (FOL-668) — the project files the step reads, as globs relative to the workspace (written
   *  `project/…`, kept here without that prefix). `inputs: none` is []. */
  inputs?: string[];
  /** Explicit programmatic requests (e.g. eval comparisons), never parsed from line options. */
  model?: string;
  models?: string[];
  effort?: string;
  /** retry.model starts at the first retry, never the initial attempt. */
  retryModels?: string[];
  retryEffort?: string;
  /** Source line of the retry option, including the flow's frontmatter. */
  retryLine?: number;
  /** Flow defaults carried by expanded subflows and queued evals. */
  flowModel?: string;
  flowEffort?: string;
  [REMOVED_SETTINGS]?: RemovedSettings;
  /** Pause for a human before running this step. */
  approve?: boolean;
  /** Run only if the previous group's result has a line beginning with
   *  this marker (case-insensitive). The previous group is the nearest
   *  earlier one that produced a result. Independent: every matching
   *  `when:` step in a group runs. */
  when?: string;
  /** Exclusive routing: of a group's `case:` steps, only the FIRST whose
   *  marker leads a line of the previous group's result runs; the rest are
   *  routed past. */
  case?: string;
  /** The route of last resort: runs only when none of its group's `case:`
   *  steps matched. */
  else?: boolean;
  /** Attempts on failure, beyond the first. */
  retry?: number;
  /** Abandon the step after this many seconds. */
  timeout?: number;
  /** Another agent takes the step over when it fails: same instruction, the
   *  failure as context. Success continues the flow with the rescuer's
   *  result; a second failure fails the step as it always did. */
  onFail?: string;
  /** Seconds to hold before this step runs — "wait: 3d" parses to 259200.
   *  The run parks in the queue, not in a process. */
  waitSecs?: number;
  /** `wait: event` — hold until something outside POSTs the run's event
   *  URL. Same parking as an approval, released by a machine instead of a
   *  person; the body it sends reaches the step as its event payload. This
   *  is what lets a flow send a quote, wait for the reply, then follow up,
   *  without the platform becoming a chat product. */
  waitFor?: "event";
  /** For `each: rows` — the CSV whose rows fan the step out, agent-relative
   *  like every other path an instruction uses. */
  eachPath?: string;
  /** A question for a human. The step parks like an approval; the answer
   *  typed at the gate reaches the step's prompt. */
  ask?: string;
  /** What the gate shows before a person decides: paths under storage/,
   *  globs allowed (`draft/*.mdx, draft/images/*.webp`). Declared in the
   *  flow so the preview does not depend on the previous step remembering
   *  to name its files. Resolved against storage/ when the run parks. */
  preview?: string[];
  /** Model-led delegation, bounded by declaration: this step's agent picks
   *  which of THESE agents run next, one instruction each. The choice set
   *  is the file's, the picks are the model's, the record shows both. */
  delegate?: string[];
  /** Evaluator loop: when this step's result lacks `until:`'s marker, wind
   *  back to the previous group and go again — at most this many extra
   *  cycles. Bounded by declaration, so the worst-case cost is still
   *  readable off the file. */
  loop?: number;
  /** The marker (case-insensitive) whose presence in this step's result ends
   *  the loop early. Required for `loop:` to mean anything. */
  until?: string;
  /** Fan-out: run one instance of this step per item of the previous
   *  group's result. `lines` — one item per non-empty line of the prose;
   *  `rows` — one per CSV row of a file; `items` — one per element of the
   *  JSON array a previous `output: json` step returned. */
  each?: "lines" | "rows" | "items";
  /** Fan-out cap. Items beyond it are dropped, and the run log says so. */
  max?: number;
  /** A check run after the step; failing it fails the step. Either a shell
   *  command (non-zero exit fails) or one of the eval assertions —
   *  `contains: x`, `not-contains: x`, `matches: regex`, `file: path`,
   *  `judge: sentence` — so a flow and an eval share one vocabulary. */
  verify?: string;
  /** The step returns data, not just prose: its reply must end with one JSON
   *  value in a ```json block. The runner parses it, fails the step when it
   *  cannot, and hands the value to the next group losslessly — the narrow
   *  move the grammar ADR allowed instead of variables. */
  output?: "json";
  /** `schema:` — the JSON Schema an `output: json` value must satisfy,
   *  written inline (one-line JSON, or a YAML block under the key) and
   *  checked where the reply is; a value that does not fit fails the step
   *  with the field named. */
  schema?: Record<string, unknown> | boolean;
  /** `schema: <path>` — the same, in a file under the workspace, read when
   *  the step runs. */
  schemaPath?: string;
  /** `parallel:` — how many of an `each:` step's instances run at once.
   *  Unset is all of them, which is what fan-out always did. */
  parallel?: number;
  /** `max_turns:` — the most model turns this step may take before it is
   *  stopped, beside `budget:` (money) and `timeout:` (time). */
  maxTurns?: number;
  /** `limits: {web.search: 10}` — this step's call limits, over the agent's
   *  (nearest wins per key). See limits.ts. */
  limits?: Record<string, number>;
  /** 1-indexed line in the flow file. Diagnostics without a line make you
   *  search; every real linter emits file:line. */
  line?: number;
  /** What is wrong with an option's VALUE, in the author's words — `timeout:
   *  abc`, `retry: 9`, `each: columns`. The parser keeps the step (a run
   *  still has a shape) and the lint reports each of these as an error, so
   *  `foldrun check` fails on a value that would otherwise be read as
   *  something the author never wrote: `timeout: 15m` used to be one second. */
  problems?: string[];
}

export interface FlowInfo {
  name: string;
  file: string;
  trigger: string;
  schedule: string | null;
  timezone: string | null;
  /** Default for agents that leave their model unset. */
  model: string | null;
  /** Same, for effort. */
  effort: string | null;
  /** What a new fire does while a run of this flow is still live:
   *  "skip" doesn't start one, "queue" starts it but the worker holds it
   *  until the live run finishes. Unset keeps today's behaviour (runs may
   *  overlap) — a default that changed underfoot would surprise every flow
   *  that legitimately runs in parallel. */
  overlap: "skip" | "queue" | null;
  /** `issues: auto-close`: a run that goes fine closes this flow's open
   *  issues (FOL-72 step 7). Unset is `stay-open`: a person resolves them. */
  issues?: "auto-close" | "stay-open";
  /** Where this flow's runs stand in the queue against everyone else's:
   *  "high" is claimed before the round-robin, "low" after it. Adds to the
   *  account's own priority; the account's cap still bounds how many run
   *  at once, so a high lane never starves the rest outright. Unset is
   *  normal — first come, fair across accounts. */
  priority: "high" | "normal" | "low" | null;
  /** Launch-time ceilings shared by the agents in this flow. */
  caps?: Record<string, unknown>;
  /** The most one run of this flow may spend, in USD. A literal, never an
   *  expression — the cap is readable off the file, which is the property
   *  the whole grammar exists to keep. Checked between groups (FOL-669):
   *  when the run has spent it, the next group's steps wait at a budget
   *  gate for a person to continue (once, or with more) or stop. Never a
   *  share per step and never a stop mid-turn. A start may lower it.
   *  Null leaves the project's and team's budgets in force. */
  budget: number | null;
  /** What is wrong with the `budget:` line, or null. */
  budgetProblem: string | null;
  /** `compute:` — what one run's steps may hold together at once (27 Oct
   *  2026); null is no cap of its own. Copied onto each run as it starts. */
  compute?: { vcpu?: number; memGiB?: number; diskGiB?: number } | null;
  /** `trigger: websocket` (FOL-686): the connection the platform holds for
   *  this flow — a WebSocket, or an event stream (`protocol: sse`). */
  socket?: SocketTriggerSpec;
  /** `trigger: flow` — start when this other flow of the workspace finishes,
   *  with `on:` saying which endings count. The finished run's summary and
   *  result become this run's task. */
  after: string | null;
  /** `blocked` is a completed run whose verdict is BLOCKED — the work
   *  refused itself. `completed` no longer includes those: a follow-up to a
   *  publish that did not happen should not run as if it had. */
  on: "completed" | "failed" | "blocked" | "any";
  /** `trigger: once` — an ISO 8601 instant; fires the first tick at or after
   *  it, once, then never again. */
  at: string | null;
  /** `trigger: watch` — a URL polled every `every:` seconds (default 15m);
   *  fires when its content changes, with the new content as the task. */
  url: string | null;
  every: number | null;
  /** `trigger: webhook` may also demand a provider's signature on every
   *  delivery: GitHub (X-Hub-Signature-256), Stripe (Stripe-Signature), Slack
   *  (X-Slack-Signature, plus the url_verification handshake) or a plain
   *  `hmac` (X-Signature, hex SHA-256 of the body). `signingSecret` is the
   *  NAME of the vault secret holding the shared key, never its value. */
  signature: "github" | "stripe" | "slack" | "hmac" | "standard" | null;
  signingSecret: string | null;
  /** `delivery: file` (`trigger: webhook`) — the first step is also handed
   *  the whole request at inputs/webhook.json (triggers.ts
   *  webhookDeliveryFile), for a signature check of the customer's own. */
  delivery?: "file";
  /** `hooks:` (`trigger: webhook`) — delivery hooks run at the door, in
   *  order, before any run (door.ts). Names, as written. */
  hooks?: string[];
  /** `trigger: storage` — a path prefix under storage/; a file landing
   *  there starts the flow with the path as its task. */
  path: string | null;
  /** `filter:` — the fields a delivery must have before it becomes a run
   *  (trigger-filter.ts): matched against a webhook's JSON body, an email,
   *  a chained run or a storage event. Null: no `filter:` line, every
   *  delivery. Kept exactly as written — a list, `false`, a word — so one
   *  that cannot be read matches nothing (fails closed) rather than reading
   *  as no filter at all. Test it with `!= null`, never for truthiness. */
  filter: unknown;

  // ---- how often a trigger is allowed to become a run ----
  //
  // Everything above says what starts a flow. These four say how many of
  // those starts are real. They are orchestration, so they are keys; they
  // are literals, so nothing is evaluated; and each answers a question a
  // person can only answer about their own flow, which is the test the
  // grammar applies before it grows.

  /** `idempotency:` — the name of the field that identifies a delivery, so
   *  the same one twice starts one run. A header on the request
   *  ("x-github-delivery"), or "body:<key>" for a top-level field of a JSON
   *  body. A name, never an expression: the value is read from the delivery,
   *  not computed from it. Null: every delivery is its own event. */
  idempotency: string | null;
  /** `debounce:` — seconds of quiet before a fired trigger becomes a run.
   *  A burst of deliveries, storage writes or watched changes collapses into
   *  one run once they stop. The task is the LAST event's, since that is the
   *  state the flow is reacting to. Null: every event starts a run. */
  debounce: number | null;
  /** `throttle:` — the least time between two runs of this flow. A trigger
   *  arriving inside the window is dropped, and the trace of the run that
   *  held the window says how many. Null: no floor. */
  throttle: number | null;
  /** `catchup:` — what a scheduled flow does about a fire it missed while
   *  the platform was not running. "last" is the behaviour that always
   *  applied: one make-up run for however many were missed. "none" skips
   *  them, for a flow whose moment has passed by the time anyone notices.
   *  Null reads as "last". */
  catchup: "last" | "none" | null;

  // ---- when to stop trusting the flow ----

  /** `disable_after:` — consecutive failed runs after which the platform
   *  stops firing this flow's schedule and says so. A nightly desk that has
   *  failed all week is not going to fix itself, and every one of those runs
   *  costs money and sends mail. Null: never quarantined. */
  disableAfter: number | null;
  /** `pause_when:` — a marker (DONE, NOTHING LEFT) that, leading a line of
   *  any step's reply in the flow's latest run, pauses its schedule: the
   *  work is finished, so firing again would only spend money saying so.
   *  Derived from that run, like disable_after, so a run that finds work
   *  again (a person clicking Run after adding some) lifts it by itself.
   *  Null: never paused. */
  pauseWhen: string | null;
  /** `sla:` — seconds a run of this flow is expected to take. A run still
   *  going well past it is reported once, as a notification, and keeps
   *  running: this is a smoke alarm, not a timeout. Null: no expectation. */
  sla: number | null;

  // ---- who may answer a gate, and for how long it waits ----

  /** `approvers:` — the email addresses that may decide this flow's gates,
   *  or the single word "admins" for anyone at admin or above. Empty means
   *  the account's existing rule: any member who can run the workspace.
   *  Nobody may approve their own run's gate whatever this says. */
  approvers: string[] | null;
  /** `approve_within:` — how long a gate waits for a person before the run
   *  is rejected and fails. A gate with no expiry holds its run, and its
   *  place in the account's concurrency, for as long as nobody looks.
   *  Null: it waits indefinitely, which stays the default. */
  approveWithin: number | null;

  /** `live: true` — this flow's runs are real even where the platform would
   *  default them to test: in a preview workspace, and as an eval's subject.
   *  Only ever an opt-out of the safe default, never the other way round. */
  live: boolean;

  /** `description:` — one line on what this flow is for, shown in listings
   *  and the trace. Read here so a documented, scaffolded field means
   *  something rather than sitting in every file unread. */
  description: string | null;

  /** `owner:` — the person accountable for this flow: its own, else the
   *  workspace AGENTS.md's, else the account's. parseFlow sees only the
   *  file, so it fills the flow's own; listFlows and readFlow add the rest. */
  owner: string | null;
  metadata?: Record<string, unknown>;
  /** Which of the three `owner` came from. */
  ownerFrom: OwnerSource | null;

  /** `a2a:` — whether outside agents may call this flow over A2A, and what
   *  its agent card says (a2a-publish.ts). Null when absent or unreadable:
   *  a block with a problem publishes nothing. */
  a2a?: A2aPublication | null;

  /** Flow-level frontmatter values the parser could not read — a bad
   *  `overlap:`/`priority:`/`catchup:`/`on:`/`signature:`, or a step line
   *  whose `[[target]]` is malformed. Errors, the way a bad step option is,
   *  rather than a silent default. */
  frontProblems: string[];
  /** The frontmatter block itself did not parse (YAML): every field read as
   *  unset, so what it named (its `hooks:` among them) is unknown, not none. */
  frontUnreadable?: true;

  steps: FlowStep[];
}

// The list lives with every other frontmatter field (frontmatter-fields.ts).
export { FLOW_TRIGGERS } from "./frontmatter-fields.ts";
export type FlowTrigger = (typeof FLOW_TRIGGERS)[number];

// Skills and memory files belonging to one agent — for the graph view and
// [[ ]] autocomplete.
export interface AgentAssets {
  skills: string[]; // skill names (frontmatter name or filename)
  memory: string[]; // memory file names under memory/
}

export function agentAssets(tenant: string, workspace: string, agent: string): AgentAssets {
  const base = path.join(workspaceDir(tenant, workspace), "agents", agent);
  const nameOf = (file: string, fallback: string) => {
    try {
      return readToolName(matter(fs.readFileSync(file, "utf8")).data.name, fallback);
    } catch {
      return fallback;
    }
  };

  // Skills: folders with SKILL.md (Agent Skills standard) plus flat .md files.
  const skills: string[] = [];
  const skillsDir = path.join(base, "skills");
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir).sort()) {
      const full = path.join(skillsDir, entry);
      if (fs.statSync(full).isDirectory()) {
        const skillMd = path.join(full, "SKILL.md");
        if (fs.existsSync(skillMd)) skills.push(nameOf(skillMd, entry));
      } else if (entry.endsWith(".md")) {
        skills.push(nameOf(full, entry.replace(/\.md$/, "")));
      }
    }
  }

  const memory: string[] = [];
  const memoryDir = path.join(base, "memory");
  if (fs.existsSync(memoryDir)) {
    for (const f of fs.readdirSync(memoryDir).sort()) {
      if (f.endsWith(".md") && !["index.md", "log.md"].includes(f)) {
        memory.push(nameOf(path.join(memoryDir, f), f.replace(/\.md$/, "")));
      }
    }
  }
  return { skills, memory };
}

/** `schedule:` on an agent runs nothing — only a flow has a clock. Named so
 *  it fails loudly rather than deploying clean and never firing. */
function agentScheduleProblem(data: Record<string, unknown>): string | null {
  return data.schedule !== undefined
    ? "schedule: an agent has no schedule of its own — only a flow runs on a clock. Put schedule: on the flow that runs this agent, or remove it."
    : null;
}

/** A per-run `budget:` as a number, or null. A period other than "run"
 *  written here is a mistake the lint names; it is not silently a cap. */
function runBudget(raw: unknown): number | null {
  const b = parseBudget(raw, "run");
  return b && b.period === "run" ? b.usd : null;
}

/** The names an agent's inline tool fields grant: `apis:` and `mcpServers:`. */
function inlineToolNames(data: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (Array.isArray(data.apis)) {
    for (const a of data.apis) if (a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string") out.push((a as { name: string }).name);
  }
  if (data.mcpServers && typeof data.mcpServers === "object") out.push(...Object.keys(data.mcpServers));
  // remotes: grants the a2a tools, counted under `limits: {a2a: N}`.
  if (parseRemotes(data.remotes).length) out.push(A2A_LIMIT_KEY);
  return out;
}

export function projectAgentNames(root: string): string[] {
  const dir = path.join(root, "agents");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, "agent.md"))).sort() : [];
}

export function listAgents(tenant: string, workspace: string): AgentInfo[] {
  const dir = path.join(workspaceDir(tenant, workspace), "agents");
  if (!fs.existsSync(dir)) return [];
  // The two levels above every agent, for the network: cascade.
  const frontOf = (file: string): Record<string, unknown> => {
    try {
      return readFrontmatter(file);
    } catch {
      return {}; // no AGENTS.md at that level, or one that does not parse
    }
  };
  const accountFront = frontOf(path.join(accountDir(tenant), "AGENTS.md"));
  const workspaceFront = frontOf(path.join(workspaceDir(tenant, workspace), "AGENTS.md"));
  // In/Out S3: a start hook named on an agent does not stop reuse (the project's hook of a name, else the library's).
  const isStartHookHere = (n: string): boolean => {
    if (!isOneSegment(n)) return false;
    for (const root of [workspaceDir(tenant, workspace), path.join(accountDir(tenant), "library")]) {
      const md = path.join(root, "hooks", n, "hook.md");
      if (fs.existsSync(md)) return isRunHook(frontOf(md).on);
    }
    return false;
  };
  // The sites each tool's own definition names (`network:` in its tool.md),
  // nearest copy wins — the gallery's, the account library's, the
  // workspace's — read once for every agent below, as the runner reads them.
  let toolDefs: Record<string, ToolDef> | undefined;
  const toolsOf = (names: string[]): ToolDef[] => {
    if (!toolDefs) {
      const gallery = platform.galleryDir();
      toolDefs = {
        ...(gallery ? readToolDir(path.join(gallery, "tools"), "account") : {}),
        ...readToolDir(path.join(dataRoot(), tenant, "library", "tools"), "account"),
        ...workspaceTools(tenant, workspace),
      };
    }
    return names.flatMap(n => toolDefs![n] ? [toolDefs![n]] : []);
  };
  return projectAgentNames(workspaceDir(tenant, workspace))
    .map((name) => {
      // One agent whose YAML does not parse is that agent's problem, not
      // the account's: listed with defaults and the reason, never thrown
      // out of a listing every page, the scheduler and the worker's boot
      // read.
      let data: Record<string, any> = {};
      let frontmatterError: string | undefined;
      try {
        ({ data } = configMatter(fs.readFileSync(path.join(dir, name, "agent.md"), "utf8")));
      } catch (err) {
        frontmatterError = frontmatterErrorText(err);
      }
      const tools = refNames(data.tools);
      // web counts only when granted after disallowedTools: (runner.ts).
      // The folder tool or a runnable inline script named web, unless
      // disallowedTools takes web away (both go: runner.ts).
      const webGranted = tools.includes("web") && !deniedRef({ name: "web" }, toolDenials(data.disallowedTools));
      const actions = webConfig(data, { ...accountFront, ...workspaceFront }).actions;
      const readsWeb = webGranted && (!actions || actions.some((a) => a === "fetch" || a === "browse"));
      const ownTools = toolsOf(grantedOwnToolNames(data));
      const mcpSpecs = new Map(ownTools.flatMap(def => def.kind === "mcp" ? [[def.name, def.spec] as const] : []));
      for (const [name, raw] of Object.entries(data.mcpServers ?? {})) {
        const def = parseMcpDef(raw, name);
        if (def?.kind === "mcp") mcpSpecs.set(name, def.spec);
      }
      const urlHost = (url: string) => { try { return new URL(url).host; } catch { return ""; } };
      const network = {
        ...resolveNetwork({
          account: accountFront.network,
          workspace: workspaceFront.network,
          agent: data.network,
          readsWeb,
          implied: [
            ...parseApis(data.apis).map(a => urlHost(a.base)),
            ...ownTools.flatMap(def => def.kind === "http" ? [urlHost(def.spec.base)] : []),
            ...[...mcpSpecs.values()].flatMap(spec => "url" in spec && spec.url ? [urlHost(spec.url)] : []),
            // remotes: — each card's own host, and nothing its card says.
            ...remoteNetworkHosts(parseRemotes(data.remotes)),
            // Each granted script tool's own network: list.
            ...ownTools.flatMap(def => def.kind === "script" ? toolSites(def.spec.network) : []),
          ],
        }),
        readsWeb,
        // The runner's own test (runner.ts `browses`). Whether its list holds
        // for such a step depends on the install too (browse-egress.ts
        // browseVerdict): the two fields below are this folder's half of it.
        browses: webGranted && (!actions || actions.includes("browse")),
        // network_enforce: true in the account's or workspace's AGENTS.md.
        enforceWanted: networkEnforceWanted(accountFront.network_enforce, workspaceFront.network_enforce),
        // The vendor its web.browse names, null for foldrun's own browser.
        browseVendor: browseVendorOf(webConfig(data, { ...accountFront, ...workspaceFront }).raw.browse),
        search: {
          web: webGranted,
          actions: actions ? [...actions] : null,
          provided: searchProvided(webConfig(data, { ...accountFront, ...workspaceFront }).raw),
        },
      };
      return {
        network,
        name,
        description: data.description ?? "",
        ...resolveOwner(data.owner, workspaceFront.owner, accountFront.owner),
        ...documentMetadata(data.metadata),
        model: data.model ?? DEFAULT_MODEL,
        // Text only from a scalar: a mapping or list is not a model name.
        ...(typeof data.model === "string" || typeof data.model === "number" || typeof data.model === "boolean" ? { declaredModel: String(data.model) } : {}),
        effort: data.effort ?? null,
        tools,
        apis: parseApis(data.apis),
        remotes: parseRemotes(data.remotes),
        // What a run sets up: a denied tool is not this agent's (Tool Test
        // picks a caller and its secrets by it).
        ownTools: grantedOwnToolNames(data),
        builtinTools: grantedBuiltinNames(data),
        linkedTools: linkedToolNames(data.tools),
        legacyUse: legacyUseNames(data),
        retiredTools: retiredToolNames(data),
        reuseProblem: reuseAgentProblem(data, isStartHookHere),
        consults: refNames(data.agents),
        subagents: refNames(data.subagents),
        ...(data.sandbox === "own" ? { sandbox: "own" as const } : {}),
        skills: data.skills === undefined ? null : refNames(data.skills),
        secrets: Array.isArray(data.secrets) ? data.secrets.map(String) : [],
        budget: runBudget(data.budget),
        budgetProblem: budgetProblem(data.budget, ["run"]),
        timezone: typeof data.timezone === "string" ? data.timezone : null,
        timezoneProblem: timezoneProblem(data.timezone),
        languageProblem: languageProblem(data.language),
        localeProblems: localeProblems(data),
        webProblems: [...webProblems(data), ...actionProblems(data)],
        webWarnings: webWarnings(data, { chrome: runnerEngines()?.chrome, chromium: runnerEngines()?.chromium }),
        scheduleProblem: agentScheduleProblem(data),
        ...(() => { const l = readLimits(data.limits); return { limits: l.limits, limitProblems: l.problems }; })(),
        networkProblems: networkProblems(data.network),
        inlineTools: inlineToolNames(data),
        ...(frontmatterError ? { frontmatterError } : {}),
      };
    });
}

// Kept here for callers that import it from the store; it lives in matter.ts
// so the scanner can use it without the store.
export { frontmatterErrorText };

/** The body of a file whose frontmatter would not parse: what follows the
 *  closing fence, so a flow's steps can still be read and shown. */
function bodyAfterFrontmatter(raw: string): string {
  // Any opener the parser takes (FOL-730: `---yaml` is refused now, and its
  // YAML must not be read as steps).
  // An empty block closes on the next line (Codex r2).
  const m = raw.match(/^\uFEFF?---(?!-)[^\n]*\n(?:[\s\S]*?\n)??---[ \t]*(?:\n|$)/);
  return m ? raw.slice(m[0].length) : raw;
}

export { STEP_RE } from "./refs.ts";

// One quantifier after the colon; the value is trimmed by unquote(). A key
// with nothing after it is an option with an empty value, which is what it
// says, rather than a line that vanished.
const OPTION_RE = /^(\s+)([a-z_-]+):(.*)$/;

/** The option keys a step actually has. An indented `word: rest` that is
 *  NOT one of these is a line of the instruction — "Warning: do not
 *  publish" is prose that happens to contain a colon, and it used to be
 *  swallowed as an unknown option, silently, along with any typo of a real
 *  key. The consistency suite reads this list against the docs. */
export const STEP_OPTION_KEYS: ReadonlySet<string> = new Set(STEP_OPTIONS.map((o) => o.key));

// In old flows this still ends a wrapped instruction. Treating it as
// ordinary prose would send the discarded setting to the model.
export const REMOVED_OUTPUT_FIELD = "max_output_tokens";

/** A line that opens a markdown block rather than continuing a sentence:
 *  a heading, a bullet, a numbered item, a quote, a rule, or a paragraph
 *  that opens in bold. Tested against the line already trimmed, so it says
 *  "this is a document" whatever margin the list gave it. */
export const MARKDOWN_BLOCK_RE = /^(?:#{1,6}\s|[-*+]\s|>\s|\d+[.)]\s|\*\*|__|---|\|)/;

/** The most fan-out instances `parallel:` may run at once — the fan-out's
 *  own hard cap, since more slots than items is no cap. */
export const PARALLEL_CAP = 20;

/** The most turns `max_turns:` may allow. A turn is one model reply, tool
 *  calls included; a step that needs more than this is not one step. */
export { MAX_TURNS_CAP };

/** `timeout:` — the same units `wait:` takes, and no ceiling: the platform
 *  sets no clock of its own, so the author's number stands as written.
 *  `timeout: 15m` was `Math.max(1, Number("15m") || 0)` — one second — and
 *  every step wearing it was cut off before its first tool call returned. */
export function parseTimeout(value: string): number | undefined {
  return parseDuration(value);
}

/** A whole number within [min, max], or undefined — for the counted
 *  options (`retry:`, `loop:`, `max:`, `parallel:`). "abc" and "2.5" and "9"
 *  on a key capped at 5 are all refused rather than silently rounded,
 *  clamped, or read as zero. */
function parseCount(value: string, min: number, max: number): number | undefined {
  if (!/^\d+$/.test(value.trim())) return undefined;
  const n = Number(value.trim());
  return n >= min && n <= max ? n : undefined;
}

/** An ISO 8601 instant (YAML may already have parsed it into a Date), or
 *  null for anything that is not one — a `once` flow with an unreadable
 *  `at:` never fires, and `foldrun check` says so. */
export function parseInstant(raw: unknown): string | null {
  if (!(typeof raw === "string" || raw instanceof Date)) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Strip the quotes a person wrapped a whole value in, and only those.
 *
 * `schedule: "0 8 * * *"` is quoted so YAML-minded readers are comfortable,
 * and the cron parser must not see the quotes. But the rule that did this
 * removed a leading OR a trailing quote independently, so a value that
 * merely *ended* with one lost it — and
 *
 *   verify: test "$(cat project/storage/draft/published.run)" = "$FOLDRUN_RUN_ID"
 *
 * reached bash unbalanced, which exited 2 with "unexpected EOF" on every
 * run. The step could never pass, whatever the agent did, and nothing said
 * why: the trace printed the command the parser had already broken.
 *
 * So a pair is only stripped when the value opens and closes with the same
 * quote AND contains no other instance of it — which is what "the whole
 * value is quoted" actually means. `"a" = "b"` keeps its quotes, because
 * they are two pairs, not one wrapper.
 */
export function unquote(raw: string): string {
  const value = raw.trim();
  const q = value[0];
  if ((q !== '"' && q !== "'") || value.length < 2 || !value.endsWith(q)) return value;
  const inner = value.slice(1, -1);
  return inner.includes(q) ? value : inner;
}

/**
 * Does this text carry the marker a `when:` is looking for?
 *
 * At the START OF A LINE, not anywhere in the prose. A plain substring
 * search is the obvious implementation and it is wrong in a way that is
 * very hard to see: an agent writing
 *
 *   There are no BLOCKED items this week.
 *
 * opened a `when: BLOCKED` gate, because the word is right there. Saying a
 * marker is absent necessarily names it, so the more carefully an agent
 * explains itself the more likely it is to trip its own condition. It bit
 * one desk on its first run and sat latent in another.
 *
 * A verdict is written as a headline — the line leads with it — so leading
 * position is what distinguishes "this is my verdict" from "here is a word
 * I am using in a sentence". Markdown decoration in front of it is fine: a
 * heading, a bullet or bold is still a line that leads with the marker.
 *
 * The marker must also END at a boundary, so BLOCKED does not match
 * BLOCKEDBY.
 */
/** Strip markdown and punctuation from an approval line, e.g. `**APPROVED.**`. */
export function normalizeUntilLine(line: string): string {
  return trimChars(trimChars(line.trim(), "#>-*_`"), ".!:,*_`").trim();
}

export function markerPresent(text: string | null | undefined, marker: string): boolean {
  const needle = marker.trim().toLowerCase();
  if (!needle || !text) return false;
  for (const raw of text.split("\n")) {
    // Strip what markdown puts in front of a headline: heading hashes,
    // quote marks, list bullets, emphasis, backticks.
    // Heading hashes, quote marks, bullets, numbered-list markers, task
    // checkboxes, a leading table pipe, emphasis, backticks.
    const line = raw.replace(/^(?:[\s>#*_`\-+|]|\d+[.)](?=\s)|\[[ xX]\])*/, "").toLowerCase();
    if (!line.startsWith(needle)) continue;
    const after = line[needle.length];
    // End of line, or a separator. A letter or digit means this is a longer
    // word that merely begins the same way.
    if (after === undefined || !/[a-z0-9]/.test(after)) return true;
  }
  return false;
}

/** What a `run:` step may not also say (FOL-667): each of these asks for a model, or for a model's tool calls,
 *  which a command step never makes. Read on the options as written, before any default is copied on. */
const COMMAND_RETRY_PROBLEM = "a run: line calls no model; retry: takes a count only";

export function runStepProblems(step: FlowStep): string[] {
  if (step.run === undefined) return [];
  const out: string[] = [];
  const no = (what: string, why: string) => out.push(`run: — ${what} cannot go with run: (${why})`);
  if (step.subflow) no(`[[flow:${step.subflow}]]`, "a run: line runs in an agent's sandbox; name the agent whose environment it uses");
  if (step.retryModels || step.retryEffort) out.push(`retry: — ${COMMAND_RETRY_PROBLEM}`);
  if (step.maxTurns !== undefined) no("max_turns:", "a run: line has no turns");
  if (step.delegate?.length) no("delegate:", "a run: line hands nothing to an agent");
  if (step.ask !== undefined) no("ask:", "the answer would go to a model");
  if (step.limits !== undefined) no("limits:", "a run: line makes no tool calls");
  if (step.verify !== undefined && /^\s*judge:/i.test(step.verify)) no("verify: judge:", "the judge is a model call; check the output with contains:, matches:, file: or a shell command");
  return out;
}

export { REMOVED_SETTINGS };
type RemovedSettings = {
  model?: { value?: string; list?: string[]; problems?: string[] };
  effort?: string;
};
export const removedStepOption = (key: string) => [REMOVED_OUTPUT_FIELD, "model", "effort"].includes(key);

type RetryProblem = { rule: "config/wrong-type" | "config/invalid-value"; message: string; legacyNumeric?: boolean };
export function parseRetry(value: string): Pick<FlowStep, "retry" | "retryModels" | "retryEffort"> & { problem?: RetryProblem } {
  const bad = (message: string, type = false) => ({ problem: { rule: type ? "config/wrong-type" as const : "config/invalid-value" as const, message } });
  if (/[\r\n]/.test(value)) return bad("write retry on one line");
  if (!value.startsWith("{")) {
    const retry = parseCount(value, 0, 5);
    if (retry !== undefined) return { retry };
    const count = Number(value);
    const { problem } = bad("a whole number of extra attempts, at most 5, or {times: 1, model: opus, effort: high}", !Number.isFinite(count));
    // Stored numeric options still run with the historical cap and rounding.
    return {
      retry: Math.min(5, Math.max(0, Math.floor(count) || 0)),
      problem: { ...problem, legacyNumeric: value.trim() !== "" && Number.isFinite(count) },
    };
  }
  let map: Record<string, unknown>;
  try {
    map = matter(`---\nretry: ${value}\n---\n`).data.retry;
  } catch {
    return bad("write a mapping on one line, e.g. {times: 1, model: opus}");
  }
  const extra = Object.keys(map).find(k => !RETRY_FIELDS.some(f => f.key === k));
  if (extra !== undefined) return bad(`unknown retry field '${extra}' — use times, model or effort`);
  if (!Object.hasOwn(map, "times")) return bad("times is required (1 to 5)");
  if (typeof map.times !== "number") return bad("times must be a number", true);
  if (!Number.isInteger(map.times) || map.times < 1 || map.times > 5) return bad("times must be a whole number from 1 to 5");
  const result: Pick<FlowStep, "retry" | "retryModels" | "retryEffort"> = { retry: map.times };
  if ("model" in map) {
    const names = Array.isArray(map.model) ? map.model : [map.model];
    if (names.some(m => typeof m !== "string")) return bad("model must be a name or a list of names", true);
    if (!names.length || names.some(m => !m || /[\s[\]"',{}]/.test(m.replace(/\[1m\]$/i, "")))) return bad("model needs a name or a non-empty list of names");
    const retired = names.find(m => retiredModelWord(m));
    if (retired) return bad(retiredModelMessage(retired));
    result.retryModels = names;
  }
  if ("effort" in map) {
    if (typeof map.effort !== "string") return bad("effort must be a level", true);
    const effort = resolveEffort(map.effort);
    if (!effort) return bad("effort is low, medium, high, xhigh or max");
    result.retryEffort = effort;
  }
  return result;
}

export function stepGateConflicts(step: Pick<FlowStep, "approve" | "ask" | "waitFor">): string[] {
  const conflicts: string[] = [];
  if (step.approve && step.waitFor === "event") conflicts.push("approval cannot be combined with wait: event");
  if (step.ask && step.waitFor === "event") conflicts.push("ask: cannot be combined with wait: event");
  if (step.approve && step.ask) conflicts.push("approval cannot be combined with ask:");
  return conflicts;
}

export function parseFlow(file: string, raw: string, onRemovedOption?: (line: number, key: string, models?: string[]) => void, onRetryProblem?: (line: number, problem: RetryProblem) => void, onOption?: (step: FlowStep, key: string, line: number) => void): FlowInfo {
  // A flow saved with CRLF (Windows, some editors) read as no steps at all:
  // every line kept its "\r", which STEP_RE's `.` will not match. Read it as
  // LF; the line count, and so every step's `line`, is the same.
  raw = raw.replace(/\r\n/g, "\n");
  // Frontmatter that does not parse is a flow-level problem (an error in
  // check), not a throw: listFlows feeds every workspace listing, the
  // scheduler and the worker's boot. With no frontmatter read the flow is
  // manual, so a broken schedule never fires.
  let data: Record<string, any> = {};
  let content: string;
  let frontError: string | null = null;
  try {
    ({ data, content } = configMatter(raw));
  } catch (err) {
    frontError = frontmatterErrorText(err);
    content = bodyAfterFrontmatter(raw);
  }
  const steps: FlowStep[] = [];
  // Flow-level problems: a malformed step target (below) and unreadable
  // frontmatter enums (before the return). Reported as errors by flow-lint.
  const frontProblems: string[] = [];
  if (frontError) frontProblems.push(frontError);
  // Frontmatter is stripped by matter(), so add it back to keep line numbers
  // pointing at the real file rather than the body.
  const offset = raw.slice(0, raw.length - content.length).split("\n").length - 1;
  let lineNo = 0;
  // A `schema:` with nothing after the colon takes the lines indented
  // deeper than it as a YAML block — the one place the grammar allows a
  // shape to be written out rather than named, because a schema is a
  // document and a one-line one is unreadable past three fields.
  let block: { step: FlowStep; indent: number; lines: string[] } | null = null;
  // The step still accepting wrapped instruction lines, or null once
  // anything has closed it. See the continuation rule below.
  let open: FlowStep | null = null;
  const endBlock = () => {
    if (!block) return;
    const { step, lines } = block;
    block = null;
    // Dedent by the block's own margin, not trim: the first line's indent
    // is every line's indent, and YAML reads a mapping by its columns.
    const margin = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length));
    const text = lines.map((l) => (l.trim() ? l.slice(margin) : "")).join("\n").trim();
    if (!text) return void (step.problems ??= []).push("schema: — the block under it is empty");
    const parsed = parseSchemaText(text);
    if ("problem" in parsed) (step.problems ??= []).push(`schema: ${parsed.problem}`);
    else step.schema = parsed.schema;
  };
  for (const line of content.split("\n")) {
    lineNo++;
    if (block) {
      const indent = line.match(/^(\s*)\S/)?.[1].length;
      if (indent === undefined) {
        block.lines.push("");
        continue;
      }
      if (indent > block.indent) {
        block.lines.push(line.slice(block.indent + 1));
        continue;
      }
      endBlock();
    }
    const m = line.match(STEP_RE);
    if (m) {
      steps.push({
        group: Number(m[1]),
        // Both "2? [[x]]" and an `approve: true` option are accepted; "!"
        // is shorthand for the common case of needing a human.
        optional: m[2] === "?",
        approve: m[2] === "!" || undefined,
        agent: m[4],
        subflow: m[3] ? m[4] : undefined,
        instruction: m[5].trim(),
        line: lineNo + offset,
      });
      open = steps[steps.length - 1];
      continue;
    }
    // A line shaped like a numbered step whose `[[target]]` STEP_RE would
    // not accept — capitals or an underscore in the name — used to fall
    // through and be swallowed as prose, so the step silently vanished.
    // Name it instead: an agent is [a-z0-9-], and a real one that is merely
    // missing is a separate, later error.
    const shape = line.match(/^\s*\d+[?!]?\.?\s+\[\[(flow:)?([^\]]*)\]\]/);
    if (shape && !STEP_RE.test(line)) {
      frontProblems.push(`agent line \`[[${shape[1] ?? ""}${shape[2]}]]\` on line ${lineNo + offset}: a flow calls an agent or flow named in lower case, digits and dashes — not \`${shape[2]}\`.`);
    }
    // An indented line that is not an option continues the instruction —
    // but only while the step is still open.
    //
    // Both directions of this have been wrong in production. Dropping the
    // continuation silently cut twenty-five live instructions off mid
    // sentence. Taking every indented line instead read the *wrapped lines
    // of a bullet list* three paragraphs below the last step as orders: the
    // gbp-desk publisher was told to "publish Tuesday's five every way step
    // 3 could fail was also a way Thursday's five silently never went out".
    //
    // So a step's instruction ends where the step ends. A continuation is
    // an indented line that follows the step line, or a previous
    // continuation, with nothing in between — no blank line, no unindented
    // line, no option, no schema block. Once any of those closes the step
    // the instruction is finished, and prose below the last step is prose.
    //
    // Indented markdown never continues an instruction either. A heading, a
    // bullet, a quote, a numbered item or a paragraph opening in bold is a
    // document, not a sentence somebody wrapped, and the indentation is a
    // list's own margin.
    const opt = line.match(OPTION_RE);
    if (opt && removedStepOption(opt[2])) {
      const step = steps.at(-1);
      if (step) {
        const field = opt[2];
        const value = unquote(opt[3]);
        const inner = field === "model" ? /^\[(.*)\]$/.exec(value)?.[1] : undefined;
        const models = inner?.split(",").map(m => unquote(m.trim()));
        if (field !== REMOVED_OUTPUT_FIELD) {
          const old = step[REMOVED_SETTINGS] ??= {};
          if (field === "effort") old.effort = value;
          else {
            const model = old.model ??= {};
            const problem = (message: string) => (model.problems ??= []).push(`model: ${value} — ${message}`);
            // Older API pins still use the old model parser's values and diagnostics.
            if (value.startsWith("[") && (!models || models.some(m => !m || /[\s[\]"']/.test(m)))) {
              problem("one model, or a list of them, one per attempt: [haiku, sonnet, opus]");
            } else {
              const retired = (models ?? [value]).find(m => retiredModelWord(m));
              if (retired !== undefined) problem(retiredModelMessage(retired));
              model.value = models?.[0] ?? value;
              model.list = models && models.length > 1 ? models : undefined;
            }
          }
        }
        onRemovedOption?.(lineNo + offset, field, models);
      }
      open = null;
      continue;
    }
    const isOption = !!opt && STEP_OPTION_KEYS.has(opt[2]);
    if (open && /^\s+\S/.test(line) && !isOption) {
      if (MARKDOWN_BLOCK_RE.test(line.trim())) {
        open = null;
      } else {
        open.instruction = `${open.instruction} ${line.trim()}`.trim();
        open.wrapped = true;
        continue;
      }
    }
    // Anything that is not a continuation closes the step to further ones.
    open = null;
    // Indented options belong to the step above them.
    if (opt && steps.length) {
      const step = steps[steps.length - 1];
      const [, indentText, key, rawValue] = opt;
      if (isOption) onOption?.(step, key, lineNo + offset);
      const value = unquote(rawValue);
      // A value the key cannot read is recorded, never guessed at. Every
      // one of these used to be coerced — Number("abc") || 0, clamped —
      // and the run went ahead with a number the author never wrote.
      const problem = (text: string) => {
        const values = STEP_OPTIONS.find((f) => f.key === key)?.values;
        const meant = values && nearestField(value, values);
        (step.problems ??= []).push(`${key}: ${value} — ${text}${meant ? `; did you mean ${meant}?` : ""}`);
      };
      if (key === "approve") step.approve = value !== "false";
      else if (key === "when") step.when = value;
      else if (key === "case") step.case = value;
      else if (key === "else") step.else = value !== "false";
      else if (key === "retry") {
        const read = parseRetry(value);
        step.retryLine = lineNo + offset;
        if (read.problem) {
          problem(read.problem.message);
          onRetryProblem?.(step.retryLine, read.problem);
        }
        step.retry = read.retry;
        if (read.retryModels) step.retryModels = read.retryModels;
        else delete step.retryModels;
        if (read.retryEffort) step.retryEffort = read.retryEffort;
        else delete step.retryEffort;
      }
      else if (key === "timeout") {
        const secs = parseTimeout(value);
        if (secs === undefined) problem("not a duration; write seconds (900) or 15m, 4h, 3d");
        else step.timeout = secs;
      }
      else if (key === "verify") step.verify = value;
      else if (key === "run") {
        // The raw text, not `value`: unquoting would change what a quoted path means to the shell.
        const command = rawValue.trim();
        // Kept as "" when empty: the step is still a command step, which the runner refuses — never a model turn
        // (Codex r1: an empty run: dropped the option and the step ran on the model).
        if (!command) (step.problems ??= []).push("run: — the command is empty");
        step.run = command;
      }
      else if (key === "context") {
        if (value === "all" || value === "inputs") step.context = value;
        else problem("all (the default) or inputs");
      }
      else if (key === "reuse") {
        if (/^(true|yes)$/i.test(value)) step.reuse = true;
        else if (!/^(false|no)$/i.test(value)) problem("true or false");
      }
      else if (key === "inputs") {
        if (/^none$/i.test(value)) step.inputs = [];
        else {
          const list = splitInputs(value);
          const bad = list.filter((p) => inputPathProblem(p));
          if (!list.length) problem("a list of project/… paths or globs, or none");
          else if (bad.length) problem(`each entry is a path in the project written project/…, with no empty, . or .. part (${bad.join(", ")})`);
          step.inputs = list.filter((p) => !bad.includes(p)).map((p) => p.replace(/^(?:project|workspace)\//, ""));
        }
      }
      else if (key === "output") {
        if (/^json$/i.test(value)) step.output = "json";
        else problem("the only shape is json");
      }
      else if (key === "loop") {
        const n = parseCount(value, 1, 5);
        if (n === undefined) problem("a whole number of extra cycles, 1 to 5");
        step.loop = n ?? (Math.min(5, Math.max(1, Math.floor(Number(value)) || 0)) || undefined);
      }
      else if (key === "until") step.until = value;
      else if (key === "each") {
        if (value === "lines") step.each = "lines";
        else if (value === "items") step.each = "items";
        else if (/^rows\b/.test(value)) {
          step.each = "rows";
          // "rows of project/storage/leads.csv" — the path is the part after "of".
          step.eachPath = value.replace(/^rows(\s+of)?\s*/, "").trim() || undefined;
          if (!step.eachPath) problem("rows needs a file: each: rows of project/storage/leads.csv");
        }
        else problem("lines, items, or rows of <path>");
      }
      else if (key === "on-fail" || key === "onfail") step.onFail = refNames(value)[0] ?? undefined;
      else if (key === "wait") {
        if (/^event$/i.test(value)) step.waitFor = "event";
        else {
          step.waitSecs = parseWait(value);
          if (step.waitSecs === undefined) problem("event, or a duration: 90s, 30m, 4h, 3d");
        }
      }
      else if (key === "ask") { step.ask = value; }
      else if (key === "preview") {
        step.preview = value.split(",").map((p) => p.trim().replace(/^(\.\.\/\.\.\/|(?:project|workspace)\/)?storage\//, "")).filter(Boolean);
      }
      else if (key === "delegate") step.delegate = refNames(value).slice(0, MAX_DELEGATES);
      else if (key === "max") {
        const n = parseCount(value, 1, 20);
        if (n === undefined) problem("a whole number of items, 1 to 20");
        step.max = n ?? (Math.min(20, Math.max(1, Math.floor(Number(value)) || 0)) || undefined);
      }
      else if (key === "parallel") {
        const n = parseCount(value, 1, PARALLEL_CAP);
        if (n === undefined) problem(`a whole number of instances to run at once, 1 to ${PARALLEL_CAP}`);
        else step.parallel = n;
      }
      else if (key === "max_turns") {
        const n = parseCount(value, 1, MAX_TURNS_CAP);
        if (n === undefined) problem(`a whole number of turns, 1 to ${MAX_TURNS_CAP}`);
        else step.maxTurns = n;
      }
      else if (key === "limits") {
        const read = parseStepLimits(value);
        for (const p of read.problems) problem(p);
        if (Object.keys(read.limits).length) step.limits = read.limits;
      }
      else if (key === "schema") {
        if (!value) block = { step, indent: indentText.length, lines: [] };
        else if (/^[{[]/.test(value)) {
          const parsed = parseSchemaText(value);
          if ("problem" in parsed) problem(parsed.problem);
          else step.schema = parsed.schema;
        }
        else if ((!/\s/.test(value) || rawValue.trim() !== value) && (/\.(json|ya?ml)$/i.test(value) || value.includes("/"))) step.schemaPath = value;
        else problem("a JSON object, a path under the project (schemas/lead.json), or a YAML block on the lines below");
      }
    }
  }
  endBlock();
  for (const step of steps) {
    for (const p of runStepProblems(step)) (step.problems ??= []).push(p);
    if (step.run !== undefined && (step.retryModels || step.retryEffort)) {
      onRetryProblem?.(step.retryLine!, { rule: "config/invalid-value", message: COMMAND_RETRY_PROBLEM });
    }
  }
  for (const step of steps) for (const p of reuseStepProblems(step)) (step.problems ??= []).push(p);
  for (const step of steps) for (const p of contextStepProblems(step)) (step.problems ??= []).push(p);
  // A frontmatter enum written with a typo — `overlap: que` — read as null
  // and ran with the silent default. flows.md promises otherwise ("a value
  // the option cannot read is a check error, never a guess"); make it true
  // for these too, not only for step options.
  for (const key of ["overlap", "issues", "priority", "catchup", "on", "signature"]) {
    const values = FRONTMATTER.flow.find((f) => f.key === key)!.values!;
    const val = data[key];
    if (typeof val === "string" && val.trim() && !values.includes(val.trim())) {
      const meant = nearestField(val.trim(), values);
      frontProblems.push(`${key}: ${val} — the values are ${values.join(", ")}.${meant ? ` Did you mean ${meant}?` : ""}`);
    }
  }
  for (const p of checkFilter(data.filter)) frontProblems.push(p);
  // trigger: websocket (FOL-686): its address, headers, query and send:, as
  // the platform will open them; a problem refuses the deploy.
  for (const p of socketTriggerProblems(data)) frontProblems.push(p);
  const socket = socketTriggerOf(data);

  steps.sort((a, b) => a.group - b.group);
  return {
    name: readToolName(data.name, path.basename(file, ".md")),
    file,
    trigger: data.trigger ?? "manual",
    schedule: data.schedule ?? null,
    timezone: data.timezone ?? null,
    model: data.model ?? null,
    effort: data.effort ?? null,
    overlap: data.overlap === "skip" || data.overlap === "queue" ? data.overlap : null,
    ...(data.issues === "auto-close" || data.issues === "stay-open" ? { issues: data.issues } : {}),
    live: data.live === true,
    priority: data.priority === "high" || data.priority === "low" || data.priority === "normal" ? data.priority : null,
    ...(() => {
      const caps = Object.fromEntries(Object.entries(data).filter(([key]) =>
        ["limits", "network", "timeout", "max_turns", "size", "compute"].includes(key)));
      return Object.keys(caps).length ? { caps } : {};
    })(),
    budget: runBudget(data.budget),
    budgetProblem: budgetProblem(data.budget, ["run"]),
    compute: (() => {
      const c = readCompute(data.compute).value;
      return Object.keys(c).length ? c : null;
    })(),
    // `after: [[flow:publish]]` — a link or a bare name, read the same way
    // as every other file-naming field (refs.ts).
    after: (refNames(data.after)[0] ?? "").replace(/^flow:/, "").trim() || null,
    on: data.on === "failed" || data.on === "blocked" || data.on === "any" ? data.on : "completed",
    at: parseInstant(data.at),
    url: typeof data.url === "string" ? data.url.trim() : null,
    every: typeof data.every === "string" || typeof data.every === "number" ? (parseWait(String(data.every)) ?? null) : null,
    signature: ["github", "stripe", "slack", "hmac", "standard"].includes(String(data.signature))
      ? (String(data.signature) as FlowInfo["signature"])
      : null,
    signingSecret:
      typeof data.signing_secret === "string"
        ? data.signing_secret.trim().replace(/^\$\{|\}$/g, "")
        : null,
    ...(data.delivery === "file" ? { delivery: "file" as const } : {}),
    ...(refNames(data.hooks).length ? { hooks: refNames(data.hooks) } : {}),
    path: typeof data.path === "string" ? data.path.trim().replace(/^\/+/, "") : null,
    filter: data.filter === undefined || data.filter === null ? null : data.filter,
    ...(socket ? { socket } : {}),
    // A header name is case-insensitive on the wire; a JSON field is not.
    // `body:eventId` lower-cased to `body:eventid` matched nothing, and a
    // dedupe that matches nothing admits everything.
    idempotency: idempotencyOf(data.idempotency, data.trigger, data.signature),
    debounce: durationOf(data.debounce),
    throttle: durationOf(data.throttle),
    catchup: data.catchup === "none" || data.catchup === "last" ? data.catchup : null,
    disableAfter: Number.isFinite(Number(data.disable_after)) && Number(data.disable_after) > 0
      ? Math.min(100, Math.floor(Number(data.disable_after)))
      : null,
    pauseWhen: typeof data.pause_when === "string" && data.pause_when.trim() && data.pause_when.trim().length <= 60
      ? data.pause_when.trim()
      : null,
    sla: durationOf(data.sla),
    approvers: approverList(data.approvers),
    approveWithin: durationOf(data.approve_within),
    description: typeof data.description === "string" ? data.description.trim() || null : null,
    ...resolveOwner(data.owner, undefined, undefined, "flow"),
    ...documentMetadata(data.metadata),
    a2a: parseA2aPublish(data.a2a),
    frontProblems,
    ...(frontError ? { frontUnreadable: true as const } : {}),
    steps,
  };
}

/** A schema written out: JSON, or YAML (parsed as frontmatter is, by the
 *  same engine). The result must be an object — a schema is a document,
 *  and `schema: 3` or `schema: [a, b]` describes nothing. */
export function parseSchemaText(text: string): { schema: Record<string, unknown> | boolean } | { problem: string } {
  let value: unknown;
  try {
    value = /^\s*[{[]/.test(text) ? JSON.parse(text) : matter(`---\n${text}\n---\n`).data;
  } catch (err) {
    return { problem: `cannot read the schema — ${err instanceof Error ? err.message.split("\n")[0] : String(err)}` };
  }
  if (typeof value === "boolean") return { schema: value };
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length === 0) {
    return { problem: "a schema is a JSON object (type, properties, required, …)" };
  }
  return { schema: value as Record<string, unknown> };
}

/**
 * The flow's `idempotency:`, or its default. A GitHub-signed webhook dedupes
 * on `x-github-delivery` unless it says otherwise: GitHub's signature has no
 * timestamp, so a delivery captured once could be replayed for ever, and
 * every GitHub delivery carries that id (FOL-94). Any `idempotency:` the
 * file sets wins; `none` (or `false`, `off`) turns dedupe off.
 */
/**
 * A flow that both dedupes deliveries (`idempotency:`, or a GitHub-signed
 * webhook's default) and debounces them (`debounce:`). Refused by check, the
 * deploy and the trigger gate alike (FOL-686, config/idempotency-with-debounce):
 * a delivery folded into a burst has no run of its own to be its claim, and
 * every way of remembering it beside the run left a case where it ran twice
 * or never.
 */
export function debouncesKeyedDeliveries(data: { idempotency?: unknown; trigger?: unknown; signature?: unknown; debounce?: unknown }): boolean {
  return idempotencyOf(data.idempotency, data.trigger, data.signature) !== null && durationOf(data.debounce) !== null;
}

/** The sentence every surface says for config/idempotency-with-debounce. */
export const KEYED_DEBOUNCE_PROBLEM =
  "`idempotency:` and `debounce:` cannot be combined — a delivery folded into a burst has no run of its own to dedupe on. Drop `debounce:` (each delivery runs once), or set `idempotency: none` to debounce (a GitHub-signed webhook dedupes on x-github-delivery unless told so)";

function idempotencyOf(raw: unknown, trigger: unknown, signature: unknown): string | null {
  if (raw === false || (typeof raw === "string" && /^(none|off|false)$/i.test(raw.trim()))) return null;
  if (typeof raw === "string") return idempotencyName(raw);
  return trigger === "webhook" && String(signature) === "github" ? "x-github-delivery" : null;
}

function idempotencyName(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  return v.toLowerCase().startsWith("body:") ? `body:${v.slice(5).trim()}` : v.toLowerCase();
}

/** A duration frontmatter value — "30m", "2d", or bare seconds — or null.
 *  Shares parseWait's units and its thirty-day ceiling, so every duration in
 *  the format is written and bounded the same way. */
function durationOf(raw: unknown): number | null {
  if (typeof raw === "number") {
    const secs = wholeSeconds(raw);
    return secs === undefined ? null : Math.min(secs, 30 * 86400);
  }
  if (typeof raw !== "string") return null;
  return parseWait(raw) ?? null;
}

/** `approvers:` — a YAML list, or one address, or "admins". Lower-cased,
 *  because an email address that differs only in case is the same person and
 *  a gate that refuses them is a support ticket. */
function approverList(raw: unknown): string[] | null {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const out = items.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  return out.length ? [...new Set(out)] : null;
}

/** May this person decide a gate of this flow? `approvers:` is an allowlist
 *  of addresses plus the word "admins"; an empty list defers to whatever
 *  permission the caller already needed to reach the route.
 *
 *  Self-approval is refused separately (see approvals.ts): who STARTED a run
 *  is a property of the run, not of the flow file. */
export function mayApprove(
  flow: Pick<FlowInfo, "approvers"> | null | undefined,
  who: { email?: string | null; role?: string | null },
): boolean {
  const list = flow?.approvers;
  if (!list || list.length === 0) return true;
  const email = (who.email ?? "").trim().toLowerCase();
  if (email && list.includes(email)) return true;
  return list.includes("admins") && (who.role === "admin" || who.role === "owner");
}

/** A live run of this flow — the fact overlap: decisions are made on. */
export function flowHasLiveRun(tenant: string, workspace: string, flowName: string): boolean {
  const id = callbackIdentity(tenant, workspace, flowName);
  return listRunSummaries(tenant, workspace).some(
    (r) => (r.flowIdentity ?? r.flow) === id && (r.status === "running" || r.status === "queued" || r.status === "awaiting-approval"),
  );
}

// Rearranging a flow from the dashboard rewrites the numbers in the markdown
// and nothing else. Working on raw text blocks rather than re-serialising the
// parsed FlowInfo means instructions, option lines, frontmatter and any prose
// survive a drag exactly as the author wrote them — the file stays theirs.
//
// `groups` is the new arrangement: an array of groups, each holding indices
// into the flow's parsed `steps`. Steps sharing a group run in parallel.
interface FlowBlock {
  group: number;
  lines: string[]; // the step line, plus its indented options and notes
}

// Split a flow file into its frontmatter, any prose before the first step,
// and one block per step. Blocks come back in the same order as parseFlow's
// steps, so a block index and a step index mean the same thing.
function splitFlowBlocks(raw: string) {
  const head = raw.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/)?.[1] ?? "";
  const preamble: string[] = [];
  const blocks: FlowBlock[] = [];
  for (const line of raw.slice(head.length).split("\n")) {
    if (STEP_RE.test(line)) blocks.push({ group: Number(line.match(STEP_RE)![1]), lines: [line] });
    else if (blocks.length) blocks[blocks.length - 1].lines.push(line);
    else preamble.push(line);
  }
  // parseFlow sorts by group, and Array.prototype.sort is stable, so the same
  // sort here keeps block i aligned with steps[i].
  const ordered = blocks.map((b, i) => ({ ...b, i })).sort((a, b) => a.group - b.group || a.i - b.i);
  while (preamble.length && preamble[preamble.length - 1].trim() === "") preamble.pop();
  return { head, preamble, blocks: ordered as FlowBlock[] };
}

function emitFlow(head: string, preamble: string[], groups: FlowBlock[][]): string {
  const out: string[] = [];
  groups.forEach((group, g) => {
    for (const block of group) {
      const [stepLine, ...rest] = block.lines;
      const m = stepLine.match(STEP_RE)!;
      const [, , marker = "", flowPrefix = "", target, instruction] = m;
      out.push(
        `${g + 1}${marker}. [[${flowPrefix}${target}]]${instruction.trim() ? ` — ${instruction.trim()}` : ""}`,
      );
      while (rest.length && rest[rest.length - 1].trim() === "") rest.pop();
      out.push(...rest);
    }
  });
  // Keep the blank line that conventionally follows frontmatter.
  const gap = preamble.length ? `${preamble.join("\n")}\n\n` : head ? "\n" : "";
  return `${head}${gap}${out.join("\n")}\n`;
}

/**
 * Rewrite a flow's trigger in place — the dashboard's trigger picker.
 *
 * Line-level surgery on the frontmatter, not a YAML round-trip: everything
 * the author wrote (comments, key order, unrelated keys) survives verbatim,
 * and the diff is exactly the lines that changed. A flow with no
 * frontmatter gains the smallest one that can carry the trigger.
 */
function setFlowTriggerLF(
  raw: string,
  opts: { trigger: FlowTrigger; schedule?: string; timezone?: string },
): string {
  if (!(FLOW_TRIGGERS as readonly string[]).includes(opts.trigger)) {
    throw new Error(`unknown trigger "${opts.trigger}" — one of ${FLOW_TRIGGERS.join(", ")}`);
  }
  const wanted = new Map<string, string | null>();
  wanted.set("trigger", opts.trigger === "manual" ? null : opts.trigger); // manual is the default — say nothing
  if (opts.trigger === "schedule") {
    const cron = (opts.schedule ?? "").trim();
    // Shape only — the scheduler's parseCron is the authority, and the API
    // route runs it; importing it here would cycle store ↔ scheduler.
    const shaped = /^@\w+$/.test(cron) || cron.split(/\s+/).length === 5;
    if (!cron || !shaped) {
      throw new Error(`"${cron}" is not a cron expression (5 fields, or @daily-style)`);
    }
    wanted.set("schedule", `"${cron}"`);
    wanted.set("timezone", opts.timezone?.trim() ? opts.timezone.trim() : null);
  } else {
    wanted.set("schedule", null);
    wanted.set("timezone", null);
  }

  const lines = raw.split("\n");
  const hasFront = lines[0]?.trim() === "---";
  const close = hasFront ? lines.indexOf("---", 1) : -1;
  const front = hasFront && close > 0 ? lines.slice(1, close) : [];
  const body = hasFront && close > 0 ? lines.slice(close + 1) : lines;

  const kept = front.filter((line) => {
    const key = line.match(/^(\w+):/)?.[1];
    return !(key && wanted.has(key));
  });
  for (const [key, value] of wanted) {
    if (value !== null) kept.push(`${key}: ${value}`);
  }

  if (kept.length === 0) return body.join("\n").replace(/^\n+/, "");
  return ["---", ...kept, "---", ...body].join("\n");
}

/**
 * Rewrite one step's option lines — the board's step editor. Surgical, like
 * every flow rewrite: only the managed option lines of block `index` change;
 * the step line, its unmanaged options (approve stays the `!` marker's
 * business), other steps, comments and frontmatter survive verbatim.
 * `null` clears an option; values are clamped exactly as parseFlow reads
 * them, so what the editor writes is what the runner will do.
 */
/**
 * Rewrite one step's instruction, and nothing else.
 *
 * The step line carries four things — the group number, the optional/approve
 * marker, the wikilink, and the instruction — and only the last is being
 * edited. Rebuilding the line from the parsed step would silently normalise
 * the other three (a "2?" becoming "2.", an en dash becoming an em dash), so
 * the prefix is taken verbatim from the file and only the tail replaced. A
 * flow's markdown stays the author's.
 */
function updateFlowStepInstructionLF(raw: string, index: number, instruction: string): string {
  const { head, preamble, blocks } = splitFlowBlocks(raw);
  if (!Number.isInteger(index) || index < 0 || index >= blocks.length) {
    throw new Error(`no agent line ${index} in the flow`);
  }
  const block = blocks[index];
  const line = block.lines[0];
  const m = line.match(STEP_RE);
  if (!m) throw new Error(`line ${index} is not an agent line`);
  // Everything up to where the instruction starts, exactly as written.
  const prefix = m[5] ? line.slice(0, line.length - m[5].length) : `${line.trimEnd()} — `;
  const next = instruction.trim().replace(/\s*\n\s*/g, " ");
  block.lines = [`${prefix}${next}`.trimEnd(), ...block.lines.slice(1)];
  // Same regrouping as updateFlowStep: consecutive blocks sharing a number
  // are one parallel group, and emitFlow puts the file back together.
  const groups: FlowBlock[][] = [];
  for (const b of blocks) {
    const last = groups[groups.length - 1];
    if (last && last[0].group === b.group) last.push(b);
    else groups.push([b]);
  }
  return emitFlow(head, preamble, groups);
}

function updateFlowStepLF(
  raw: string,
  index: number,
  options: Partial<Record<"retry" | "timeout" | "verify" | "when" | "case" | "else" | "loop" | "until" | "each" | "max" | "limits", string | number | null>>,
  legacyRetryCount: boolean,
): string {
  const { head, preamble, blocks } = splitFlowBlocks(raw);
  if (!Number.isInteger(index) || index < 0 || index >= blocks.length) {
    throw new Error(`no agent line ${index} in the flow`);
  }

  const clamp: Record<string, (v: string) => string | null> = {
    verify: (v) => v || null,
    when: (v) => v || null,
    case: (v) => v || null,
    else: (v) => (v === "true" || v === "1" ? "true" : null),
    until: (v) => v || null,
    retry: (v) => {
      if (legacyRetryCount) return String(Math.min(5, Math.max(0, Number(v) || 0)));
      const { problem } = parseRetry(v);
      if (problem) throw new Error(`retry: ${problem.message}`);
      return v;
    },
    timeout: (v) => (Number(v) > 0 ? String(Math.max(1, Math.floor(Number(v)))) : null),
    loop: (v) => (Number(v) > 0 ? String(Math.min(5, Math.max(1, Math.floor(Number(v))))) : null),
    max: (v) => (Number(v) > 0 ? String(Math.min(20, Math.max(1, Math.floor(Number(v))))) : null),
    each: (v) => (v === "lines" ? "lines" : null),
    // `{web.search: 10, calls: 300}` — one line, read the way parseFlow
    // reads it; a value it would flag is refused rather than written.
    limits: (v) => {
      if (!v || v === "{}") return null;
      const read = parseStepLimits(v);
      if (read.problems.length) throw new Error(`limits: ${read.problems[0]}`);
      const pairs = Object.entries(read.limits);
      return pairs.length ? `{${pairs.map(([k, n]) => `${k}: ${n}`).join(", ")}}` : null;
    },
  };

  const block = blocks[index];
  const managed = new Set(Object.keys(options).filter(key => Object.hasOwn(clamp, key)));
  const kept = block.lines.slice(1).filter((line) => {
    const key = line.match(OPTION_RE)?.[2];
    return !(key && managed.has(key));
  });
  const added: string[] = [];
  for (const [key, value] of Object.entries(options)) {
    if (value === null || value === undefined || !(key in clamp)) continue;
    const cleaned = clamp[key](String(value).trim());
    if (cleaned === null) continue;
    added.push(`   ${key}: ${cleaned}`);
  }
  block.lines = [block.lines[0], ...added, ...kept];
  if (!legacyRetryCount && added.some(line => line.startsWith("   retry:"))) {
    parseFlow("flow.md", block.lines.join("\n"), undefined, (_line, problem) => {
      throw new Error(`retry: ${problem.message}`);
    });
  }

  // Reassemble the original grouping: consecutive blocks sharing a group.
  const groups: FlowBlock[][] = [];
  for (const b of blocks) {
    const last = groups[groups.length - 1];
    if (last && last[0].group === b.group) last.push(b);
    else groups.push([b]);
  }
  return emitFlow(head, preamble, groups);
}

function reorderFlowStepsLF(raw: string, groups: number[][]): string {
  const { head, preamble, blocks: ordered } = splitFlowBlocks(raw);

  const seen = new Set<number>();
  for (const group of groups) {
    if (group.length === 0) throw new Error("a group must contain at least one agent");
    for (const i of group) {
      if (!Number.isInteger(i) || i < 0 || i >= ordered.length) throw new Error(`no agent line ${i} in the flow`);
      if (seen.has(i)) throw new Error(`agent line ${i} appears twice`);
      seen.add(i);
    }
  }
  if (seen.size !== ordered.length) {
    throw new Error(`expected all ${ordered.length} agent lines, got ${seen.size}`);
  }

  return emitFlow(head, preamble, groups.map((g) => g.map((i) => ordered[i])));
}

/** Append a step as its own group at the end of the flow. */
function addFlowStepLF(
  raw: string,
  step: { target: string; subflow?: boolean; instruction?: string },
): string {
  assertSafeName(step.target, "agent or flow name");
  const { head, preamble, blocks } = splitFlowBlocks(raw);
  const instruction = (step.instruction ?? "").replace(/[\r\n]+/g, " ").trim();
  const line = `0. [[${step.subflow ? "flow:" : ""}${step.target}]]${instruction ? ` — ${instruction}` : ""}`;
  if (!STEP_RE.test(line)) throw new Error("could not build a valid agent line");
  const groups = groupBlocks(blocks);
  groups.push([{ group: 0, lines: [line] }]);
  return emitFlow(head, preamble, groups);
}

/** Drop one step, by its index in the flow's parsed steps. */
function removeFlowStepLF(raw: string, index: number): string {
  const { head, preamble, blocks } = splitFlowBlocks(raw);
  if (!Number.isInteger(index) || index < 0 || index >= blocks.length) {
    throw new Error(`no agent line ${index} in the flow`);
  }
  const kept = blocks.filter((_, i) => i !== index);
  return emitFlow(head, preamble, groupBlocks(kept));
}

// The rewriters above work on LF (eol.ts); the web route calls these with
// the file as saved, so a CRLF flow is read as LF and written back as CRLF.
export const setFlowTrigger = (raw: string, opts: Parameters<typeof setFlowTriggerLF>[1]): string =>
  asRaw(raw, setFlowTriggerLF(toLF(raw), opts));
export const updateFlowStepInstruction = (raw: string, index: number, instruction: string): string =>
  asRaw(raw, updateFlowStepInstructionLF(toLF(raw), index, instruction));
export const updateFlowStep = (raw: string, index: number, options: Parameters<typeof updateFlowStepLF>[2], { legacyRetryCount = false } = {}): string =>
  asRaw(raw, updateFlowStepLF(toLF(raw), index, options, legacyRetryCount));
export const reorderFlowSteps = (raw: string, groups: number[][]): string =>
  asRaw(raw, reorderFlowStepsLF(toLF(raw), groups));
export const addFlowStep = (raw: string, step: Parameters<typeof addFlowStepLF>[1]): string =>
  asRaw(raw, addFlowStepLF(toLF(raw), step));
export const removeFlowStep = (raw: string, index: number): string => asRaw(raw, removeFlowStepLF(toLF(raw), index));

/** Blocks → the group structure they currently describe. */
function groupBlocks(blocks: FlowBlock[]): FlowBlock[][] {
  const map = new Map<number, FlowBlock[]>();
  for (const b of blocks) map.set(b.group, [...(map.get(b.group) ?? []), b]);
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

export function projectFlowFiles(root: string): string[] {
  const dir = path.join(root, "flows");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => {
    if (!entry.name.endsWith(".md")) return false;
    if (!entry.isSymbolicLink()) return entry.isFile();
    try {
      return fs.statSync(path.join(dir, entry.name)).isFile();
    } catch {
      return false;
    }
  }).map((entry) => entry.name).sort();
}

export function listFlows(tenant: string, workspace: string): FlowInfo[] {
  const dir = path.join(workspaceDir(tenant, workspace), "flows");
  if (!fs.existsSync(dir)) return [];
  const owned = flowOwner(tenant, workspace);
  return projectFlowFiles(workspaceDir(tenant, workspace))
    .map((f) => owned(parseFlow(f, fs.readFileSync(path.join(dir, f), "utf8"))));
}

export { resolveOwner, type OwnerSource } from "./document-header.ts";

/** Parse an edited project flow with the same owner as the stored view. */
export function parseProjectFlow(tenant: string, workspace: string, file: string, raw: string): FlowInfo {
  return flowOwner(tenant, workspace)(parseFlow(file, raw));
}

/** A flow with its owner filled from the workspace and account when its own
 *  file names none. */
function flowOwner(tenant: string, workspace: string): (flow: FlowInfo) => FlowInfo {
  let above: { workspace: unknown; account: unknown } | null = null;
  return (flow) => {
    if (flow.owner) return flow;
    above ??= {
      workspace: readAgentsMdKeys(workspaceDir(tenant, workspace)).owner,
      account: readAgentsMdKeys(accountDir(tenant)).owner,
    };
    return { ...flow, ...resolveOwner(undefined, above.workspace, above.account) };
  };
}

/** One flow of a workspace by name, or null. The same read listFlows makes,
 *  named so callers that want a single flow — the approval rules, the
 *  runner's budget stamp — do not each re-implement the directory walk. */
export function readFlow(tenant: string, workspace: string, flowName: string): FlowInfo | null {
  const dir = path.join(workspaceDir(tenant, workspace), "flows");
  if (!fs.existsSync(dir)) return null;
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md"))) {
    const flow = parseFlow(f, fs.readFileSync(path.join(dir, f), "utf8"));
    if (flow.name === flowName) return flowOwner(tenant, workspace)(flow);
  }
  return null;
}

export function readRunFlow(tenant: string, workspace: string, run: RunRecord, policy = false) {
  const dir = workspaceDir(tenant, workspace);
  const generation = deployGeneration(dir);
  const name = recordedFlowName(tenant, workspace, run, policy);
  const flow = name === null ? null : readFlow(tenant, workspace, name);
  if (deployGeneration(dir) !== generation) throw Object.assign(new Error("Project source changed. Retry shortly."), {status: 503});
  return flow;
}

export interface WorkspaceSummary {
  name: string;
  description: string;
  owner?: string | null;
  metadata?: Record<string, unknown>;
  agents: number;
  flows: number;
  deployedAt: string;
  runCount: number;
  /** The workspace's picture, as a URL, when the page that lists it looked
   *  one up (avatars.ts) — the store itself does not. */
  avatar?: string | null;
}

/**
 * Every account this installation holds.
 *
 * A tenant is a directory under the data root, but not every directory there
 * is one — `.runtimes/` sits beside them, and so do keys.json and the secret
 * key. What makes a tenant is that it holds workspaces, so that is the test.
 *
 * Single-workspace mode has no accounts at all: the workspace *is* the whole
 * installation, and there is nothing above it to enumerate.
 */
export function listTenants(): string[] {
  if (singleWorkspace()) return [];
  const root = dataRoot();
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter(isSafeName)
    .filter((name) => {
      const dir = path.join(root, name);
      try {
        if (!fs.statSync(dir).isDirectory()) return false;
      } catch {
        return false;
      }
      return [WORKSPACES, LEGACY_WORKSPACES].some((w) => fs.existsSync(path.join(dir, w)));
    })
    .sort();
}

/** Project names without reading project contents or record indexes. */
export function listWorkspaceNames(tenant: string, bothLayouts = false): string[] {
  assertSafeName(tenant, "tenant");
  const dirs = bothLayouts
    ? [WORKSPACES, LEGACY_WORKSPACES].map((layout) => path.join(/*turbopackIgnore: true*/ dataRoot(), tenant, layout))
    : [workspacesRoot(tenant)];
  const names = new Set<string>();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    if (bothLayouts && !fs.lstatSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(".deploy-")) continue;
      const entry = path.join(dir, name);
      if ((bothLayouts ? fs.lstatSync(entry, { throwIfNoEntry: false }) : fs.statSync(entry))?.isDirectory()) names.add(name);
    }
  }
  return [...names];
}

export function listWorkspaces(tenant: string): WorkspaceSummary[] {
  assertSafeName(tenant, "tenant");
  const dir = workspacesRoot(tenant);
  if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) return [];
  const recordCounts = records()?.runCounts(tenant) ?? null;
  const teamOwner = readAgentsMdKeys(accountDir(tenant)).owner;
  return fs
    .readdirSync(/*turbopackIgnore: true*/ dir)
    .filter((n) => !n.startsWith(".deploy-") && fs.statSync(path.join(dir, n)).isDirectory())
    .map((name) => {
      const pDir = path.join(dir, name);
      // AGENTS.md is the workspace's config file; project.md is the name it
      // had before. Take the first NON-EMPTY description across both — not the
      // first file that merely exists. A workspace with both files but a
      // description only in project.md (AGENTS.md carrying just `notify:`, say)
      // otherwise shows blank, because the old code broke on file-exists.
      let description = "";
      for (const file of ["AGENTS.md", "project.md"]) {
        const p = path.join(/*turbopackIgnore: true*/ pDir, file);
        if (!fs.existsSync(/*turbopackIgnore: true*/ p)) continue;
        try {
          const d = matter(fs.readFileSync(/*turbopackIgnore: true*/ p, "utf8")).data.description ?? "";
          if (d) { description = d; break; }
        } catch {
          // an unreadable file is not a description; try the next
        }
      }
      const projectHeader = readAgentsMdKeys(pDir);
      const runsDir = path.join(pDir, "runs");
      return {
        name,
        description,
        ...resolveOwner(projectHeader.owner, undefined, teamOwner, "workspace"),
        ...documentMetadata(projectHeader.metadata),
        agents: listAgents(tenant, name).length,
        flows: listFlows(tenant, name).length,
        deployedAt: fs.statSync(pDir).mtime.toISOString(),
        runCount: recordCounts && records(tenant, name) ? (recordCounts[name] ?? 0) : (fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).length : 0),
      };
    })
    .sort((a, b) => b.deployedAt.localeCompare(a.deployedAt));
}

// ---------- file management (dashboard editing) ----------

/**
 * May this path be edited — and therefore, must it be listed?
 *
 * The listing and the writer used to answer this separately, and drifted
 * twice. First `state/notes.md` could be written and never appeared; that was
 * fixed by adding a state rule to the listing. Then folder tools arrived and
 * `tools/x/run.mjs` — the program half of every script tool — was writable,
 * readable, and invisible in the file tree, so the code you were told to edit
 * could not be found.
 *
 * Writable and invisible is the worst of both. One rule decides now: the
 * listing asks the writer, so a path that can be saved is a path that shows.
 */
export function isEditablePath(rel: string): boolean {
  return isAllowedSourcePath(rel, false);
}

function isAllowedSourcePath(rel: string, existing: boolean): boolean {
  try {
    validateSourcePath(rel, existing);
    return true;
  } catch {
    return false;
  }
}

/** One name holds 255 bytes on a disk; a longer one failed in the filesystem call, as a 500. */
function assertNameLengths(norm: string, rel: string) {
  if (norm.split("/").some((s) => Buffer.byteLength(s) > 255)) throw new Error(`illegal path (a name is over 255 bytes): ${rel.slice(0, 80)}`);
}

export function assertEditablePath(rel: string) {
  return validateSourcePath(rel, false);
}

export function assertReadableSourcePath(rel: string) {
  return validateSourcePath(rel, true);
}

function validateSourcePath(rel: string, existing: boolean) {
  // A NUL or other control character passed every check below and only failed
  // deep in the filesystem calls (a 500 from PUT /source, with the real cause in the log).
  if (/[\u0000-\u001f\u007f]/.test(rel)) throw new Error(`illegal path: ${rel.replace(/[\u0000-\u001f\u007f]/g, "?")}`);
  const norm = path.normalize(rel);
  if (norm.startsWith("..") || path.isAbsolute(norm)) throw new Error(`illegal path: ${rel}`);
  assertNameLengths(norm, rel);
  assertCanonicalCase(norm);
  if (norm === "project.md" || norm === "AGENTS.md") return norm;
  if (norm.includes("outputs/")) throw new Error(`not an editable path: ${rel}`);
  // storage/ is read through the file store's checked reader (FOL-808: a
  // file a run saved holding a secret), never as source.
  if (/^storage(\/|$)/.test(norm.replaceAll("\\", "/"))) throw new Error(`not an editable path: ${rel}`);
  // What the listing and a deploy leave out (runs/, .results/ — generated) the
  // writer refuses too: knowledge/runs/x.md could be saved, was never shown,
  // and an agent still read it.
  if (/(^|\/)(runs|\.results)\//.test(norm.replaceAll("\\", "/"))) throw new Error(`not an editable path: ${rel}`);
  if (existing && /^(?:agents\/[^/]+\/)?scripts\//.test(norm) && SCRIPT_EXT.test(norm)) return norm;
  if (/^agents\/[^/]+\/scripts\//.test(norm)) throw new Error(`retired scripts path: ${rel}`);
  if (/^agents\/[^/]+\/.+\/scripts\//.test(norm) && SCRIPT_EXT.test(norm)) return norm;
  if (/^agents\/[^/]+\/skills\/[^/]+\//.test(norm) && SCRIPT_EXT.test(norm)) return norm;
  // hooks/<name>/hook.md and run.mjs (FOL-739 follow-up): the dashboard's New hook and its editor write here, as a deploy does.
  if (/^(skills|memory|knowledge|tools|state|hooks)\//.test(norm) && SCRIPT_EXT.test(norm)) return norm;
  if (/^(agents|flows|evals)\//.test(norm) && norm.endsWith(".md")) return norm;
  throw new Error(`not an editable path: ${rel}`);
}


/** Files under the account directory that exist, are worth showing, and must
 *  never be served. Listing them is honest — hiding them is what makes a file
 *  tree disagree with the filesystem it claims to show — but their contents
 *  are the vault and the money, so a reader gets the reason instead. */
// billing.json, oauth-connections.json and secret-health.json were listed and
// served until 2026-09-24: any member of the account, a viewer included, could
// open the Stripe customer id and billing email, and which connections exist.
const ACCOUNT_SEALED: Record<string, string> = {
  "secrets.json": "the vault — encrypted, and never served to a browser. Manage secrets in Settings.",
  "oauth-clients.json": "OAuth client credentials — never served to a browser.",
  "ledger.jsonl": "the billing ledger — append-only, read it through Usage and Wallet.",
  "billing.json": "the organization's billing settings — read and change them in Wallet.",
  "oauth-connections.json": "connected apps and their health — see Settings → Secrets & connections → Connections.",
  "secret-health.json": "secret usage bookkeeping — see Settings → Secrets & connections.",
};

export function accountFileSealed(rel: string): string | null {
  const norm = rel.replaceAll("\\", "/");
  if (/(^|\/)secrets\.json\.[^/]+$/.test(norm)) return "the vault's lock or a save in flight — never served.";
  // The billing files' locks and in-flight copies (ledger.jsonl.sqlite, a
  // temp copy of the whole ledger, billing.json.crossing.sqlite, …): the
  // same contents or bookkeeping, so the same seal.
  const billing = /^(ledger\.jsonl|billing\.json|reservations\.json|stripe-cycle)[.-][^/]+$/.exec(norm);
  if (billing) return ACCOUNT_SEALED[billing[1]] ?? "billing bookkeeping — never served.";
  if (Object.hasOwn(ACCOUNT_SEALED, norm)) return ACCOUNT_SEALED[norm];
  // What a move into the database leaves behind: billing.json.imported-<date>,
  // ledger.jsonl.imported-<date> (FOL-595: its lines name who paid) and the
  // like, kept for a rollback — the same contents, so the same seal.
  const moved = /^(.+\.jsonl?)\.imported-[\d-]+$/.exec(norm);
  if (moved && Object.hasOwn(ACCOUNT_SEALED, moved[1])) return ACCOUNT_SEALED[moved[1]];
  // The ledger import sets once/ and billed/ aside too (once.imported-<date>/).
  if (/^(billed|once|topups)(\.imported-[\d-]+)?\//.test(norm) || /^workspaces\/[^/]+\/runs\//.test(norm)) {
    return "generated bookkeeping, not an authored file.";
  }
  if (/^workspaces\/[^/]+\/secrets\.json$/.test(norm)) {
    return "the project vault — encrypted, and never served to a browser.";
  }
  return null;
}

/** Generated bookkeeping: nobody authored it, no agent reads it, and each has
 *  a page that presents it properly. Listing it would add rows whose only
 *  function is to refuse the person who clicked them, which is noise wearing
 *  honesty's clothes. `accountFileSealed` still refuses these if a path is
 *  constructed directly — the listing hides them, the reader guards them. */
const ACCOUNT_BOOKKEEPING =
  /^(billed\/|once\/|topups\/|ledger\.jsonl$|oauth-clients\.json$|billing\.json$|oauth-connections\.json$|secret-health\.json$|[^/]+\.jsonl?\.imported-[\d-]+$|(billed|once|topups)\.imported-[\d-]+\/)|(^|\/)runs\/|(^|\/)secrets\.json(\.[^/]+)?$|\.mirror-tmp$/;

/**
 * The account directory as it actually is on disk.
 *
 * A faithful walk, with one rule for what it leaves out: show what a person
 * authors or an agent reads. That keeps the path you see the path an agent
 * types, which is the whole point of the tree — while sparing you rows that
 * exist only to be refused.
 *
 * The vault is not an exception to that rule. Secrets are authored in Settings
 * and reach an agent as environment variables — never as a file, deliberately,
 * so that no single read can carry them all off. `secrets.json` is therefore
 * neither authored here nor read by an agent, and a row that can only refuse
 * the person who clicks it teaches nothing. The reader still guards it.
 */
export function listAccountFiles(tenant: string, cap = 4000): string[] {
  const root = accountDir(tenant);
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (abs: string, rel: string, depth: number) => {
    if (out.length >= cap || depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= cap) return;
      const next = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      // Content-addressed blobs and a run's copied outputs are bytes under a
      // hash — thousands of names that mean nothing to a reader. The
      // revision store (.history), the runtime cache (.runtimes, with npm's
      // _cacache under it) and the file-store indexes (storage/) are the
      // platform's own bookkeeping: real paths, but not files anyone reads
      // here, and between them most of what the page used to list.
      if (/(^|\/)(blobs|outputs|\.results|node_modules|\.git|\.history|\.runtimes|\.npm-cache|_cacache|storage|previews|avatars)$/.test(next)) continue;
      if (ACCOUNT_BOOKKEEPING.test(next)) continue;
      if (e.isDirectory()) walk(path.join(abs, e.name), next, depth + 1);
      else out.push(next);
    }
  };
  walk(root, "", 0);
  return out;
}

/** One file under the account directory, or the reason it will not be served. */
export function readAccountFile(tenant: string, rel: string): { content: string } | { sealed: string } {
  const sealed = accountFileSealed(rel);
  if (sealed) return { sealed };
  const norm = rel.replaceAll("\\", "/");
  if (norm.includes("..")) return { sealed: "path escapes the organization directory." };
  const account = accountDir(tenant);
  const file = path.join(account, norm);
  try {
    const workspace = /^(?:workspaces|projects)\/[^/]+(?=\/)/.exec(norm)?.[0];
    if (workspace) {
      // Use the exact workspace tree the listing showed, including legacy projects/.
      const root = path.join(fs.realpathSync(account), workspace);
      if (fs.realpathSync(root) !== root) return { sealed: "could not be read." };
      const content = readPlain(path.join(root, norm.slice(workspace.length + 1)), { root, noParentLinks: true, maxBytes: MAX_EDITABLE_FILE });
      if (fs.realpathSync(root) !== root) return { sealed: "could not be read." };
      return { content: content.toString("utf8") };
    }
    return { content: readPlain(file, { root: account, noParentLinks: true, maxBytes: MAX_EDITABLE_FILE }).toString("utf8") };
  } catch (err) {
    if (err instanceof UnsafeFileError && err.message.endsWith(`larger than ${MAX_EDITABLE_FILE} bytes`)) return { sealed: "too large to show here — download it instead." };
    return { sealed: "could not be read." };
  }
}

export function listWorkspaceFiles(tenant: string, workspace: string, opts: { skillAssets?: boolean; retiredScripts?: boolean | "readable" } = {}): string[] {
  const dir = workspaceDir(tenant, workspace);
  if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) return [];
  const out: string[] = [];
  for (const entry of entriesNoFollow(dir)) {
    const rel = String(entry);
    if (/(^|\/)(runs|outputs)\//.test(rel)) continue;
    // Skip anything reached through a symlink — a stray link would otherwise
    // pull another workspace (or the whole library) into this listing.
    try {
      if (fs.lstatSync(path.join(dir, rel)).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    // Generated, not authored — the same reason runs/ is hidden above.
    if (/(^|\/)\.results\//.test(rel)) continue;

    // Directories are entries too, and a directory is not an editable file.
    try {
      if (!fs.statSync(path.join(dir, rel)).isFile()) continue;
    } catch {
      continue;
    }
    // One rule, asked of the writer — see isEditablePath. The four separate
    // predicates that used to live here disagreed with it twice, and both
    // times the symptom was a file you could save and could not see.
    if (isAllowedSourcePath(rel, opts.retiredScripts === "readable") || (opts.skillAssets && isSkillAsset(rel)) || (opts.retiredScripts === true && /^(?:agents\/[^/]+\/)?scripts\//.test(rel))) out.push(rel);
  }
  return out.sort();
}

/**
 * Where a path really lands once every symlink on the way is followed — for
 * one not there yet, its nearest existing ancestor's real path with the rest
 * appended. null when a link on the way points nowhere. `followLast: false`
 * stops short of the last part: the link itself is what is removed or moved.
 */
function realLanding(full: string, followLast = true): string | null {
  const tail: string[] = followLast ? [] : [path.basename(full)];
  let probe = followLast ? full : path.dirname(full);
  for (;;) {
    try {
      fs.lstatSync(probe);
    } catch {
      const up = path.dirname(probe);
      if (up === probe) return null;
      tail.unshift(path.basename(probe));
      probe = up;
      continue;
    }
    try {
      return path.join(fs.realpathSync(probe), ...tail);
    } catch {
      return null; // a dangling link: where it would write is not knowable
    }
  }
}

/** Whether `full` stays in the workspace `dir` with symlinks followed (FOL-83).
 *  The string checks (assertEditablePath, runOutputPath's prefix) read the
 *  path as written; a link planted inside the workspace — `knowledge/x.md` →
 *  /etc/passwd, or a folder → / — passed them, and reads, writes and the run
 *  archive followed it out. */
export function landsInside(dir: string, full: string, followLast = true): boolean {
  // Canonical the same way as the path: a workspace not made yet under a
  // linked ancestor (macOS /tmp → /private/tmp) is its nearest real
  // ancestor plus the rest, or a first write into it would read as leaving.
  const root = realLanding(dir) ?? path.resolve(dir);
  const at = realLanding(full, followLast);
  return at !== null && (at === root || at.startsWith(root + path.sep));
}

export function assertLandsInside(dir: string, full: string, rel: string, followLast = true) {
  if (!landsInside(dir, full, followLast)) throw new Error(`illegal path: ${rel} leads out of the project through a symlink`);
}

export function readWorkspaceFile(tenant: string, workspace: string, rel: string): string {
  return readWorkspaceBytes(tenant, workspace, rel, assertReadableSourcePath(rel)).toString("utf8");
}

export function readWorkspaceFileSent(tenant: string, workspace: string, rel: string): SentFile {
  return isSkillAsset(rel)
    ? attachmentSent(readWorkspaceBytes(tenant, workspace, rel, rel))
    : { content: readWorkspaceFile(tenant, workspace, rel) };
}

function readWorkspaceBytes(tenant: string, workspace: string, rel: string, norm: string): Buffer {
  const dir = workspaceDir(tenant, workspace);
  const p = path.join(dir, norm);
  try {
    fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw Object.assign(new Error(`file not found: ${rel}`), { status: 404 });
    }
    throw err;
  }
  assertLandsInside(dir, p, rel);
  // The check above is by path. A link that stays inside the workspace is
  // allowed, so the read goes to where it really lands, opened without
  // following a link and found still inside the workspace: a file or folder
  // swapped for a link out since the check is refused (SYMRACE).
  try {
    return readPlain(realLanding(p) ?? p, { root: dir });
  } catch (err) {
    if (err instanceof UnsafeFileError) throw new Error(`illegal path: ${rel} leads out of the project through a symlink`);
    throw err;
  }
}

/** Who made a change and why — recorded on its revision. */
export interface ChangeMeta {
  by?: string;
  message?: string;
}

/** Apply an editor change set and journal it once. Folder publications supply
 * exact bytes and modes. Individual editor calls normalize their own input. */
export function writeSourceFiles(
  tenant: string, scope: string, dir: string,
  files: (RevisionFile & { mode?: number })[],
  meta: ChangeMeta & { rollbackWrites?: boolean; forceRevision?: boolean; sourceEntries?: ReadonlyMap<string, string | null> },
  pruneUnder?: string,
) {
  for (const f of files) {
    if (path.normalize(f.path) !== f.path || path.isAbsolute(f.path) || f.path.split("/").includes("..")) throw new Error("invalid source path");
    assertLandsInside(dir, path.join(dir, f.path), f.path);
  }
  const root = scope === "@library" ? accountDir(tenant) : workspaceDir(tenant, scope);
  const remove: string[] = [];
  const prune: string[] = [];
  const writes = new Map<string, { bytes: Buffer; executable: boolean; mode: number }>();
  for (const f of files) {
    const target = path.join(dir, f.path);
    if (f.after === null) {
      if (f.before !== null) remove.push(path.relative(root, target));
      continue;
    }
    const dest = realLanding(target) ?? target;
    const rel = path.relative(realLanding(root) ?? root, dest);
    if (!rel || rel.startsWith("../") || path.isAbsolute(rel)) throw new Error("Source destination outside Project");
    const st = fs.statSync(/*turbopackIgnore: true*/ dest, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error("Source file destination is not a regular file");
    const mode = f.mode ?? (st ? st.mode & 0o777 : 0o644);
    writes.set(rel, { bytes: Buffer.from(f.after, f.enc), executable: !!(mode & 0o111), mode });
  }
  const issue = replacementProblem(new Set(writes.keys()), []);
  if (issue) throw new Error(issue.message);
  if (pruneUnder) {
    const folder = path.join(dir, pruneUnder);
    if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      for (const rel of entriesNoFollow(folder).reverse()) {
        const sub = path.join(folder, rel);
        if (fs.lstatSync(sub).isDirectory()) prune.push(path.relative(root, sub));
      }
      prune.push(path.relative(root, folder));
    }
  }
  const at = new Date().toISOString();
  const bundleEdits = pruneUnder ? [] : files.filter(f => f.after !== null && /(?:^|\/)(?:memory|knowledge)\//.test(f.path) && !(scope === "@library" ? f.path.startsWith("skills/") : SKILL_MEMBER.test(f.path))).map(f => ({
    path: path.relative(root, path.join(dir, f.path)), change: f.before === null ? "Creation" as const : "Update" as const, at,
  }));
  const revisionId = newRevisionId();
  replaceSource(root, remove, prune, writes, { tenant, scope, files, bundleEdits, rollbackWrites: meta.rollbackWrites,
    sourceEntries: meta.sourceEntries && [...meta.sourceEntries], meta: {
      operationId: randomBytes(12).toString("hex"), id: revisionId, commit: null,
      by: meta.by ?? "system", message: meta.message, forceRevision: meta.forceRevision,
    },
  });
  if (scope !== "@library") workspaceChanged(tenant, scope, "write");
  return revisionId;
}

function assertCurrentDefinition(rel: string, content: string) {
  if (/^agents\/[^/]+\/agent\.md$/.test(rel)) {
    const data = configMatter(content).data;
    const issue = Object.hasOwn(data, "scripts") ? "run foldrun extract to convert scripts: into folder tools" : retiredInlineMcpPaths(data.mcpServers)[0];
    if (issue) throw Object.assign(new Error(`${rel}: tool/scripts-field — ${issue}`), { status: 400 });
  } else if (/^tools\/(?:[^/]+\/tool|[^/]+)\.md$/.test(rel)) {
    assertCurrentToolPath(rel, matter(content).data, content);
  } else if (/^flows\/[^/]+\.md$/.test(rel) && content.includes("scripts")) {
    const target = parseFlow(rel, content).steps.flatMap(retiredFlowPaths)[0];
    if (target) throw Object.assign(new Error(`${rel}: tool/scripts-field — update the retired path ${target}`), { status: 400 });
  }
}

export function writeWorkspaceFile(
  tenant: string,
  workspace: string,
  rel: string,
  content: string | Buffer,
  meta: ChangeMeta = {},
) {
  const { file, after } = workspaceEdit(tenant, workspace, rel, content);
  writeSourceFiles(tenant, workspace, workspaceDir(tenant, workspace), [file], meta);
  return after;
}

export function workspaceEdit(tenant: string, workspace: string, rel: string, content: string | Buffer) {
  // 512 KB: a folder tool's program is one file, and the gallery browser's is
  // past 256 KB. Still a file a person edits, not a store for data.
  if (typeof content === "string") {
    if (content.length > MAX_EDITABLE_FILE) throw new Error("file too large");
    matter(content); // Reject unreadable frontmatter before saving an edit.
    assertCurrentDefinition(path.normalize(rel), content);
  } else if (!isSkillAsset(rel)) throw new Error(`${rel} must be text`);
  const dir = workspaceDir(tenant, workspace);
  // A write goes INTO a workspace; it never makes one. The mkdir below is
  // recursive, so until 30 Oct 2026 a write to a name that did not exist
  // created that workspace — with project:write alone, past the
  // project:manage role and the plan's workspace count that POST
  // /v1/projects, deploy and import apply. Those create through
  // saveWorkspace / applyImport, not through here.
  if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) throw Object.assign(new Error(`project ${workspace} not found`), { status: 404 });
  const p = path.join(dir, typeof content === "string" ? assertEditablePath(rel) : rel);
  // Before anything is created: mkdir below would otherwise make folders
  // through a linked directory too.
  assertLandsInside(dir, p, rel);
  const existed = fs.existsSync(p);
  const before = existed ? fs.readFileSync(p) : null;
  const norm = rel.replaceAll("\\", "/");
  const code = /(^|\/)scripts\//.test(norm) || (/^tools\//.test(norm) && !norm.endsWith(".md"));
  const after = typeof content === "string" ? Buffer.from(`${content.trimEnd()}\n`) : content;
  return { file: { ...revisionFile(path.normalize(rel), before, after), mode: code ? 0o755 : undefined }, after };
}

/** Tell the platform, and never let its listener fail a write. */
function workspaceChanged(tenant: string, workspace: string, why: "write" | "deploy" | "delete") {
  try {
    platform.workspaceChanged(tenant, workspace, why);
  } catch {
    // a scheduler that could not be told will find out on its next rescan
  }
}
export { workspaceChanged as notifyWorkspaceChanged };

// memory/ and knowledge/ are OKF bundles, so index.md has to stay current —
// a generated index that drifts is the same class of bug as a memory index
// naming files that don't exist.
export function syncBundleFor(file: string, change?: "Creation" | "Update", at?: Date) {
  // Walk up to the bundle root — a concept may sit in a nested section.
  let dir = path.dirname(file);
  let hops = 0;
  while (hops < 6) {
    const base = path.basename(dir);
    if (base === "memory" || base === "knowledge") break;
    dir = path.dirname(dir);
    hops++;
  }
  const kind = path.basename(dir);
  if (kind !== "memory" && kind !== "knowledge") return;

  // A workspace- or account-level bundle is a root; an agent's own is nested
  // inside one, and the spec permits okf_version only at a bundle root.
  const isRoot = path.basename(path.resolve(dir, "..", "..")) !== "agents";
  syncIndex(dir, kind === "memory" ? "Memory" : "Knowledge", isRoot);
  if (change) {
    appendLog(dir, path.relative(dir, file).split(path.sep).join("/"), change, at);
  }
}

/**
 * Rename one editable file. Both ends pass the same gate as a write — a
 * rename must not be able to move a file somewhere a write couldn't create
 * it — and an existing target refuses rather than silently replacing
 * someone's work. Bundle indexes on both sides are re-synced, because a
 * memory file leaving a bundle is as much a change to its index as one
 * arriving.
 */
/**
 * Why a path can never be moved or renamed, in a sentence — or null when it
 * can. One vocabulary for the tree, the API and the tests, because "not an
 * editable path" told the person *that* they were refused and made them
 * guess at *why*, when the why is the whole lesson: in this format,
 * location is meaning.
 */
export function anchoredReason(rel: string): string | null {
  const norm = rel.replaceAll("\\", "/");
  const base = norm.split("/").pop()!;
  if (norm === "AGENTS.md" || norm === "project.md") {
    return `${base} is the project's own identity — it cannot move; rename or delete the project instead`;
  }
  if (base === "agent.md") {
    return "agent.md is the agent because of where it sits — to rename the agent, rename its folder";
  }
  if (base === "SKILL.md") {
    return "SKILL.md names its skill — to rename the skill, rename its folder";
  }
  if (base === "hook.md") return "hook.md names its hook — to rename the hook, rename its folder";
  if (base === "tool.md") {
    return "tool.md names its tool — to rename the tool, rename its folder";
  }
  if (/(^|\/)(knowledge|memory)\/(.*\/)?(index|log)\.md$/.test(norm)) {
    return `${base} is generated from the files around it — it is rebuilt in place on the next write`;
  }
  return null;
}

export function renameWorkspaceFile(tenant: string, workspace: string, from: string, to: string, meta: ChangeMeta & {updateReferences?: boolean} = {}) {
  const dir = workspaceDir(tenant, workspace);
  if (pendingFlowRename(dir)) recoverDeploy(dir);
  const plan = planWorkspaceRename(tenant, workspace, from, to, meta.updateReferences);
  plan.commit(meta);
  return {moves: plan.moves, changed: plan.changed};
}

/**
 * What deleteWorkspacePath(rel) would delete, or the refusal it would throw —
 * without deleting anything. A whole-folder unit (an agent, a skill, a folder
 * tool) is `folder: true`. For a caller that must know a delete will go
 * through before it changes something else (moveToLibrary: the library is
 * written first, the original deleted after).
 */
export function assertDeletable(tenant: string, workspace: string, rel: string): { norm: string; folder: boolean } {
  const norm = path.normalize(rel).split(path.sep).join("/");
  if (norm.startsWith("..") || path.isAbsolute(norm)) throw new Error(`illegal path: ${rel}`);
  assertNameLengths(norm, rel);
  const dir = workspaceDir(tenant, workspace);
  // The two files a workspace cannot exist without. assertEditablePath lets
  // them through — they are editable — but editable and deletable are
  // different claims, and deleting AGENTS.md is deleting the workspace's
  // own name.
  // The same sentences the tree and the rename path use — one vocabulary
  // for "this file is structure, not content". An identity file is only
  // deletable as its whole folder: agent.md alone leaves a folder that is
  // no longer an agent but still shadows the name.
  const anchored = anchoredReason(norm);
  if (anchored) {
    if (/(agent|SKILL|tool)\.md$/.test(norm)) {
      throw new Error(`${norm.split("/").pop()} is its folder's identity — delete the whole folder instead`);
    }
    throw new Error(anchored);
  }
  // Whole-folder units: an agent, a skill, a folder tool, a hook. Each is one thing
  // to its reader, so each is one thing to delete.
  // An underscore is allowed in the folder's name: a tool called
  // `my_tool` is one thing too, and its tool.md is refused alone above.
  if (/^agents\/[a-z0-9_-]+$/.test(norm) ||
      /^(skills|tools|hooks)\/[a-z0-9_-]+$/.test(norm) ||
      /^agents\/[a-z0-9_-]+\/skills\/[a-z0-9_-]+$/.test(norm)) {
    // The last part may be a link — rmSync removes the link, not what it
    // names — but a linked folder ABOVE it would delete outside.
    assertLandsInside(dir, path.join(dir, norm), norm, false);
    return { norm, folder: true };
  }
  const p = path.join(dir, isSkillAsset(rel) ? rel : assertReadableSourcePath(norm));
  assertLandsInside(dir, p, norm, false);
  if (isSkillAsset(rel) && fs.existsSync(p) && !fs.lstatSync(p).isFile()) throw new Error("a skill attachment must be a file");
  return { norm, folder: false };
}

/** Delete the named entries without following links. A folder, its revision
 * and the ordered removals are a single recoverable source operation. False: nothing was there. */
export function journalSourceDeletion(tenant: string, scope: string, root: string, rel: string, meta: ChangeMeta): boolean {
  const absolute = path.join(root, rel);
  const st = fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!st) return false;
  const remove: string[] = [];
  const prune: string[] = [];
  const files: RevisionFile[] = [];
  const paths = st.isDirectory() ? [rel, ...entriesNoFollow(absolute).map(p => path.join(rel, p))] : [rel];
  for (const entry of paths) {
    const full = path.join(root, entry);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) prune.push(entry);
    else {
      remove.push(entry);
      if (stat.isFile()) files.push(revisionFile(scope === "@library" ? entry.replace(/^library\//, "") : entry, readPlain(full, { root, noParentLinks: true })));
    }
  }
  const writes = new Map<string, RenameWrite>();
  if (scope !== "@library") planBundleFiles(root, rel, null, files, writes, path => path);
  replaceSource(root, remove, prune.reverse(), writes, { tenant, scope, files, meta: {
    operationId: randomBytes(12).toString("hex"), id: newRevisionId(), commit: null,
    by: meta.by ?? "system", message: meta.message,
  } });
  return true;
}

/** False when there was nothing at that path. */
export function deleteWorkspacePath(tenant: string, workspace: string, rel: string, meta: ChangeMeta = {}): boolean {
  const { norm, folder } = assertDeletable(tenant, workspace, rel);
  const dir = workspaceDir(tenant, workspace);
  if (!journalSourceDeletion(tenant, workspace, dir, norm, folder ? { message: `deleted ${norm}/`, ...meta } : meta)) return false;
  workspaceChanged(tenant, workspace, "write");
  return true;
}

export function deleteWorkspace(tenant: string, workspace: string, resuming = false) {
  const dir = workspaceDir(tenant, workspace);
  if (!resuming && !fs.existsSync(/*turbopackIgnore: true*/ dir)) throw new Error(`project ${workspace} not found`);
  // Its records in the database (runs, trigger log, file index) go BEFORE the
  // folder: if that throws, nothing was removed and the delete can be retried;
  // after the folder is gone a retry would answer "not found" with rows left.
  records()?.workspaceDrop(tenant, workspace);
  fs.rmSync(dir, { recursive: true, force: true });
  // Its revision journal: queued changes must not commit (or replay at the
  // next boot) for a workspace that is gone (FOL-126 phase 4).
  workspaceGone(tenant, workspace);
  dropLocalHistory(tenant, workspace);
  // Its file store too, kept by name beside the folder (storage.ts). Until
  // 30 Oct 2026 the store outlived the delete: its files stayed downloadable
  // and shared, and the next workspace given this name inherited them. The
  // index going is what makes them unreachable; the API route first calls
  // purgeWorkspaceStorage, which also removes the objects from a bucket
  // (async, so it cannot live in here).
  if (!singleWorkspace()) {
    fs.rmSync(path.join(dataRoot(), tenant, STORAGE_DIR, workspace), { recursive: true, force: true });
  }
  workspaceChanged(tenant, workspace, "delete");
}

/**
 * deleteWorkspace, with the workspace's revisions: its history is dropped
 * BEFORE the folder goes (a store that cannot be reached refuses the delete
 * while it can still be retried) and once more after, for whatever a racing
 * write made in between. A new workspace of the same name starts empty.
 * Where nothing records revisions this is deleteWorkspace.
 */
export async function deleteWorkspaceAsync(tenant: string, workspace: string, resuming = false): Promise<void> {
  const lc = workspaceLifecycle();
  if (!lc) return deleteWorkspace(tenant, workspace, resuming);
  if (!resuming && !fs.existsSync(/*turbopackIgnore: true*/ workspaceDir(tenant, workspace))) throw new Error(`project ${workspace} not found`);
  await lc.drop(tenant, workspace, () => deleteWorkspace(tenant, workspace, resuming));
}

/**
 * What a rename would break, so the caller can say so before doing it.
 *
 * The workspace name is not just a directory: it is in every webhook URL *and*
 * in the token those URLs carry, which is derived from `tenant/workspace/flow`.
 * So a rename invalidates both halves — an old hook doesn't 404, it fails the
 * signature check, which reads like an attack rather than a rename. Anything
 * calling those URLs has to be re-pointed by hand.
 */
export function renameImpact(tenant: string, workspace: string): { webhookFlows: string[] } {
  return {
    webhookFlows: listFlows(tenant, workspace)
      .filter((f) => f.trigger === "webhook")
      .map((f) => f.name),
  };
}

/**
 * Rename a workspace: move the directory, then update the `name:` in AGENTS.md
 * so the file and its folder don't disagree.
 *
 * Runs, state and secrets travel with it — they live inside the directory, so
 * there is nothing to migrate and nothing to lose.
 */
export function renameWorkspace(tenant: string, from: string, to: string, prepared = false) {
  assertSafeName(to, "workspace");
  if (from === to) return;

  const src = workspaceDir(tenant, from);
  if (!prepared && !fs.existsSync(/*turbopackIgnore: true*/ src)) throw new Error(`project ${from} not found`);

  // Deliberately not workspaceDir(): that returns the *legacy* path when one
  // exists, and renaming into `projects/` would resurrect the old layout.
  const dest = singleWorkspace()
    ? (() => { throw new Error("cannot rename in single-project mode"); })()
    : path.join(dataRoot(), tenant, WORKSPACES, to);
  if (fs.existsSync(dest) && (!prepared || fs.existsSync(/*turbopackIgnore: true*/ src))) throw new Error(`project ${to} already exists`);

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!prepared || !fs.existsSync(dest)) fs.renameSync(src, dest);
  // Its runs and trigger log in the database follow the name; if they cannot,
  // the folder goes back, so the two never disagree about where the workspace is.
  try {
    moveLocalHistory(tenant, from, to, () => records()?.workspaceMove(tenant, from, to, prepared), prepared);
  } catch (err) {
    if (!prepared) fs.renameSync(dest, src);
    throw err;
  }
  // Its queued revisions and its history follow the name (workspace-revisions.ts).
  workspaceMoved(tenant, from, to);

  const agentsMd = path.join(dest, "AGENTS.md");
  if (fs.existsSync(agentsMd)) {
    const raw = fs.readFileSync(agentsMd, "utf8");
    const updated = raw.replace(/^name:.*$/m, `name: ${to}`);
    if (updated !== raw) {
      const tmp = path.join(dest, ".rename-" + randomBytes(12).toString("hex"));
      try {
        fs.writeFileSync(tmp, updated, { mode: fs.statSync(agentsMd).mode & 0o777, flag: "wx", flush: true });
        fs.renameSync(tmp, agentsMd);
      } finally { fs.rmSync(tmp, { force: true }); }
    }
  }
}

/**
 * renameWorkspace, with the workspace's revisions: queued changes are held
 * while its history is re-keyed to the new name, then the folder moves; if the
 * folder cannot move the history goes back. A store that cannot be reached
 * refuses the rename before anything moved. Where nothing records revisions
 * this is renameWorkspace.
 */
export async function renameWorkspaceAsync(tenant: string, from: string, to: string, prepared = false): Promise<void> {
  const lc = workspaceLifecycle();
  if (!lc || from === to) return renameWorkspace(tenant, from, to, prepared);
  assertSafeName(to, "workspace");
  if (!prepared && !fs.existsSync(/*turbopackIgnore: true*/ workspaceDir(tenant, from))) throw new Error(`project ${from} not found`);
  // The checks renameWorkspace makes, BEFORE the history moves: a name that is
  // taken must never have its history replaced by this one's.
  if (singleWorkspace()) return renameWorkspace(tenant, from, to); // throws
  if (!prepared && (fs.existsSync(/*turbopackIgnore: true*/ workspaceDir(tenant, to)) || fs.existsSync(path.join(dataRoot(), tenant, WORKSPACES, to)))) throw new Error(`project ${to} already exists`);
  await lc.move(tenant, from, to, () => renameWorkspace(tenant, from, to, prepared), prepared);
}

/** Set a workspace's description, in AGENTS.md, without touching anything else.
 *
 *  30 Oct 2026: the value was spliced in as `description: ${text}`, so a
 *  newline in it wrote any other key (notify:, network_enforce:, past the
 *  settings' allowed list), and String.replace read `$'` / `$&` in it as
 *  patterns; the write went around writeWorkspaceFile, so History never saw
 *  it. Now the key is written as YAML (patchFrontmatter, which reads the
 *  result back and refuses an edit that changed any other key) and saved
 *  through writeWorkspaceFile, as a revision. */
export function setWorkspaceDescription(tenant: string, workspace: string, description: string, meta: ChangeMeta = {}) {
  const file = path.join(workspaceDir(tenant, workspace), "AGENTS.md");
  if (!fs.existsSync(file)) throw new Error("this project has no AGENTS.md");

  const raw = fs.readFileSync(file, "utf8");
  if (!/^---\r?\n[\s\S]*?\r?\n---/.test(raw)) throw new Error("AGENTS.md has no frontmatter");

  writeWorkspaceFile(tenant, workspace, "AGENTS.md", patchFrontmatter(raw, { description }), {
    message: "settings: description",
    ...meta,
  });
}

/**
 * Starter files for "+ New workspace" in the dashboard.
 *
 * Kept as a name because the API route and its callers use it; the content
 * lives in starter.ts so this and `foldrun init` cannot drift. They did:
 * this copy still said `type: Agent` after the CLI's had moved to `kind:`,
 * so every workspace made from the dashboard was born in the old format.
 */
/** What the dashboard's "Create workspace" makes: blank (blankWorkspaceFiles),
 *  minus the laptop-only files, for the same reason as templateFiles. */
export function blankTemplateFiles(workspace: string): DeployFile[] {
  return blankWorkspaceFiles(workspace).filter((f) => f.path === "AGENTS.md" || IN_WORKSPACE_DIR.test(f.path));
}

export function templateFiles(workspace: string): DeployFile[] {
  // The starter minus what only matters on a laptop's disk: .gitignore
  // guards a local clone's secrets, but the hosted store never keeps
  // secrets in the tree and saveWorkspace rightly refuses files outside
  // the workspace's own vocabulary.
  return starterFiles(workspace).filter((f) => f.path === "AGENTS.md" || IN_WORKSPACE_DIR.test(f.path));
}

// Kept as names because routes import them; the content lives in KINDS, which
// is the single table every creation path reads.
export const AGENT_TEMPLATE = (name: string) => KINDS.agents.template(name);
export const FLOW_TEMPLATE = (name: string, firstAgent: string) =>
  KINDS.flows.template(name, { firstAgent });

// The orchestration patterns a new flow can start from. Each template ships
// the pattern's syntax filled in with real agent names, because a working
// example in your own workspace teaches loop:/until:/each: better than any
// reference page — you rename the instructions, not learn the shape.
export const FLOW_PATTERNS = ["pipeline", "review-loop", "fan-out", "debate", "router"] as const;
export type FlowPattern = (typeof FLOW_PATTERNS)[number];

export function flowPatternTemplate(pattern: FlowPattern, name: string, agents: string[]): string {
  // Real agents where they exist, honest placeholders where they don't —
  // `foldrun check` will point at any placeholder left unrenamed.
  const a = (i: number, fallback: string) => agents[i] ?? agents[0] ?? fallback;
  const head = `---\nname: ${name}\n---\n\n`;
  switch (pattern) {
    case "review-loop":
      return (
        head +
        `1. [[${a(0, "writer")}]] — draft the deliverable\n` +
        `2. [[${a(1, "reviewer")}]] — review it against the brief; end your reply with APPROVED when it is ready\n` +
        `   loop: 3\n` +
        `   until: APPROVED\n`
      );
    case "fan-out":
      return (
        head +
        `1. [[${a(0, "lister")}]] — list the items to process, one per line\n` +
        `2. [[${a(1, "worker")}]] — handle this one item\n` +
        `   each: lines\n` +
        `   max: 10\n` +
        `3. [[${a(2, "summariser")}]] — pull every result into one summary\n`
      );
    case "router":
      return (
        head +
        `1. [[${a(0, "classifier")}]] — classify the request: reply with exactly one word, BUG or QUESTION\n` +
        `2. [[${a(1, "debugger")}]] — investigate and fix the bug\n` +
        `   case: BUG\n` +
        `2. [[${a(2, "writer")}]] — answer the question clearly\n` +
        `   case: QUESTION\n` +
        `2. [[${a(3, "triager")}]] — neither label fit; say what is missing\n` +
        `   else: true\n`
      );
    case "debate":
      return (
        head +
        `1. [[${a(0, "researcher")}]] — gather the facts\n` +
        `2. [[${a(1, "advocate")}]] — argue the strongest case for, from the facts\n` +
        `2. [[${a(2, "skeptic")}]] — argue the strongest case against, from the facts\n` +
        `3. [[${a(3, "judge")}]] — weigh both cases and give a verdict\n`
      );
    default:
      return FLOW_TEMPLATE(name, a(0, "my-agent"));
  }
}

export interface RunEvent {
  browser?: import("./browser-events.ts").BrowserEvent;
  t: string;
  type: "text" | "tool" | "error" | "info";
  text: string;
  /** Tool events come in pairs: the call, and its completion. Both carry
   *  the provider's tool_use id so a reader can pair them; the completion
   *  also carries how long the tool ran and whether it errored. The
   *  timeline draws a span from the pair; the trace shows one line. Absent
   *  on records from before this existed — then a tool is a tick, not a bar. */
  call?: string;
  ms?: number;
  err?: boolean;
  /** On a tool completion: the result's length in characters — what it put
   *  into the conversation, which every later turn sends again. Absent before
   *  18 Oct 2026. */
  bytes?: number;
  /** run: (FOL-667) — on the line that handed the command to the shell: it may have acted from here on. */
  commandStarted?: true;
  /** run: — on foldrun's own refusal before the shell started: proof the command did not run. */
  commandNotRun?: true;
  /** run: — how the command ended: its exit code (null when a signal ended it) and that signal. */
  exitCode?: number | null;
  exitSignal?: string;
  /** Set on a test run's event that reports what the platform did instead
   *  of the real thing — a refused send, a redirected email, a diverted
   *  state write, a withheld secret. The run page lists these; the text is
   *  still the trace's line. See test-mode.ts. */
  effect?: TestEffect;
  /** Set when a person was involved mid-step: a question the agent asked
   *  (ask_person), its answer, or a message a person sent in (operator.ts). */
  operator?: OperatorEvent;
  /** Set on a tool event a SUB-AGENT made (`subagents:`): its name. The
   *  trace labels the call with it; cost stays the step's. */
  subagent?: string;
  /** Set on the error a platform security control wrote (failure.ts
   *  securityStopEvent) — host-side only, never from a sandbox's output.
   *  The customer is told the generic sentence and nothing else. */
  security?: true;
  /** Set on an error a failed check wrote — `verify:` (its headline and its
   *  detail), `output: json`, a schema. What the runner reads to decline a
   *  retry of an outward step whose tools already ran. */
  check?: boolean;
  /** Set on the line a hook wrote — a deny, a rewrite, context, a failure
   *  (hooks.ts). The run page and the Hooks page read these. */
  hook?: { hook: string; event: string; did: string; tool?: string; reason?: string; ms: number };
  /** Set on a tool event whose content was recorded (FOL-54 step 4): the
   *  call's input, on the call; its output, on the completion. The content is
   *  under runs/<run>/calls/<call>.json, secrets masked — readCapturedCall.
   *  Absent when the workspace says `capture: metadata`, and before 19 Oct
   *  2026. */
  captured?: boolean;
  /** On a tool call: the id of the model call that asked for it (a
   *  ModelCall's `id`), so the trace can nest it. Since 19 Oct 2026. */
  inCall?: string;
  /** On a tool call: { id, variant, params } from the title resolver (tool-titles.ts), so a screen titles the
   *  call without its input. Short names only. Since 1 Dec 2026. */
  display?: { id: string; variant: string; params: Record<string, string> };
}

/** One model call in a step (FOL-54 step 4): what the model was sent back
 *  for and what came of it. A step's turns, one by one, where the step
 *  record had only their sum. */
export interface ModelCall {
  /** The provider's message id. */
  id: string;
  /** 1, 2, 3 … in the order they came back. */
  n: number;
  /** When the response arrived. */
  at: string;
  /** From the request going out (the step's start, or the last tool result
   *  coming back) to the response arriving. */
  ms: number;
  model?: string;
  /** Why the model stopped: end_turn, tool_use, max_tokens, … */
  stop?: string;
  /** All input (fresh + cache), as the step's own `tokens` counts it. */
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** How many tools it called in this turn. */
  tools: number;
  /** Set when a sub-agent (`subagents:`) made the call. */
  subagent?: string;
  /** Which attempt of the step made it, from the second on. */
  attempt?: number;
}

/** The most of one tool input or output a run records (FOL-54 step 4). */
export const CAPTURE_CAP = 64 * 1024;

/** What a recorded tool call took and gave, secrets masked, each part capped. */
export interface CapturedCall {
  id: string;
  tool: string;
  input?: string;
  output?: string;
  /** The whole input's / output's length in characters, before masking and
   *  the cap; `truncated` says whether the text was cut. */
  inputChars?: number;
  outputChars?: number;
  /** Either part cut; and which. */
  truncated?: boolean;
  inputCut?: boolean;
  outputCut?: boolean;
}

/** A question an agent asked a person while its step ran (tools: [ask]). */
export interface BrowserAsk {
  sessionId: string;
  generation: number;
  deadlineAt: string;
}

export interface StepQuestion {
  browser?: BrowserAsk;
  id: string;
  question: string;
  options?: string[];
  askedAt: string;
  answer?: string;
  answeredAt?: string;
  by?: string | null;
  /** true when the wait ran out with no answer. */
  unanswered?: boolean;
  /** FOL-167: a tool.before hook asked a person to approve a call — this is
   *  that gate (its id is the question's), not a question to type an answer
   *  to. Decided only by naming it on POST …/approve. */
  approval?: { tool: string; hooks: string[] };
  /** FOL-167: what the person decided on an approval. */
  decision?: "approve" | "reject";
}

/** A message a person sent into a running step, and when the agent got it —
 *  or, with `from`, one a colleague in the same parallel group sent it
 *  (tools: [peers]); with `to`, one this step sent its colleagues. */
export interface StepMessage {
  text: string;
  by?: string | null;
  at: string;
  deliveredAt: string;
  /** The sibling agent that sent it (`by` is `peer:<agent>` then). */
  from?: string;
  /** The sibling agents this step sent it to. */
  to?: string[];
}

/** One attempt of a step — see StepRecord.tries. */
export interface StepAttempt {
  /** Fixed reason observed by the host. Never accepted from the driver. */
  ours?: string;
  /** The provider this attempt's calls went to (FOL-661: a retry on another model may use another). */
  provider?: string;
  modelSource?: StepRecord["modelSource"];
  effortSource?: StepRecord["effortSource"];
  /** The level sent to the model after fitting, and the setting that asked for it. */
  effort?: string;
  requestedEffort?: string;
  /** The model this attempt ran on (FOL-661); absent on one refused before it ran, and on rows from before. */
  model?: string;
  /** Which try, 1-based, in the order they ran: a retry is the next try,
   *  and so is the full re-run after a slim go the browser pod was lost
   *  under. Equal to the step's attempt (`attempts` at the time) unless
   *  `attempt` says otherwise. */
  n: number;
  /** The step's attempt this try belongs to, written only when it is not
   *  `n` — after a lost slim go, its full re-run is try 2 of attempt 1. */
  attempt?: number;
  /** `lost`: a slim go the account's browser pod went away under, which
   *  the step ran again on the full image within the same attempt — a row
   *  of its own (image slim), before the full go's. `asked` (FOL-794): the
   *  agent.before hooks asked a person, so the agent did not start and the
   *  run parked — no failure and no try used up; the row holds only what
   *  asking cost (the sandbox's start). */
  status: "completed" | "failed" | "lost" | "asked";
  costUsd: number | null;
  /** costUsd is the Agent SDK's estimate: no list price was known for a model it used. */
  costEstimated?: true;
  tokens: TokenUsage | null;
  /** Whose key this attempt ran on (StepRecord.supply): a retry may run on
   *  another, and the meter bills each attempt by its own. */
  supply?: StepSupply;
  /** Its model calls went through foldrun's door, which metered and billed
   *  each one (one door, 23 Nov 2026): its own tokens are not billed again. */
  meteredAtDoor?: boolean;
  /** Model turns this attempt took; absent before 18 Oct 2026. */
  turns?: number | null;
  computeSecs: number | null;
  startedAt: string;
  finishedAt: string;
  /** The last error event this attempt wrote, when it failed. */
  error?: string;
  /** The runner image this attempt ended on, and — when it browsed through
   *  the account's pod from slim — what happened to the pod: reconnects,
   *  the re-run on full, or why it was not re-run. */
  image?: "full" | "slim";
  browserPod?: string;
  /** The step execution this try belongs to (FOL-713 B3b): the id a
   *  platform funds and closes. Absent on rows from before. */
  execution?: string;
  /** FOL-713 B3b: the model id the attempt's go was funded for, as sent. */
  wire?: string;
  /** What this try's sandbox was given (the step's `reserved` then): a
   *  retry may run at another size, and each try is billed at its own. */
  reserved?: { cpus: number; memGiB: number; diskGiB?: number } | null;
  /** Bytes this try's sandbox moved (its share of the step's `traffic`). */
  rxBytes?: number;
  txBytes?: number;
  /** FOL-713 B3b-4: the go (sandbox) this row is, by its attempt id: a go is
   *  one row, whichever driver writes it. */
  go?: string;
}

/** A go of a billed execution while its attempt runs (StepRecord.goes): a
 *  row in waiting. `open` until the go returns (its figures unknown, its
 *  start, key, wire and size known); `priceWire` is the model id its tokens
 *  are priced at (the funded `wire` may be a tier's wire id for another
 *  supply's map). */
export type GoRow = Omit<StepAttempt, "n" | "attempt"> & {
  go: string;
  open?: boolean;
  priceWire?: string;
  /** Whose gateway's price list its tokens are priced on: the step's own
   *  supply's or its fallback's (never the address itself: a record is
   *  read by the project's members). */
  priceAt?: "primary" | "fallback";
  /** Its model's rates (USD per token) as that list gave them when it
   *  started: what its tokens are priced at whatever the list says later.
   *  Null: none listed (the provider's own figure stands). */
  rate?: { promptPrice: number; completionPrice: number; cacheReadPrice?: number; cacheWritePrice?: number } | null;
  /** When its sandbox began to hold its size (the executor's first
   *  checkpoint, or the call where none is made): the go started. */
  rentFrom?: string;
};

/** The step's totals across its attempts, from the rows. Null where no
 *  attempt reported the figure — an in-process step rents no sandbox, and
 *  billing reads null as zero, not as "unknown, charge something". */
export function sumAttempts(tries: StepAttempt[]): Pick<StepAttempt, "costUsd" | "costEstimated" | "tokens" | "computeSecs" | "turns"> {
  const costs = tries.map((t) => t.costUsd).filter((c): c is number => typeof c === "number");
  const turns = tries.map((t) => t.turns).filter((c): c is number => typeof c === "number");
  const toks = tries.map((t) => t.tokens).filter((t): t is TokenUsage => !!t);
  const secs = tries.map((t) => t.computeSecs).filter((c): c is number => typeof c === "number");
  return {
    costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    ...(tries.some((t) => t.costEstimated) ? { costEstimated: true as const } : {}),
    tokens: toks.length ? sumTokens(toks) : null,
    computeSecs: secs.length ? secs.reduce((a, b) => a + b, 0) : null,
    ...(turns.length ? { turns: turns.reduce((a, b) => a + b, 0) } : {}),
  };
}

export { type TokenUsage, type PromptLayerRecord, tokensOf, sumTokens, cacheHitRate, measuredHitRate, runTokens, promptLayersChanged, promptCacheNote } from "./tokens.ts";
import { sumTokens, type TokenUsage, type PromptLayerRecord } from "./tokens.ts";
import { isRunHook } from "./hooks.ts";

/** One job a step handed to an isolated sub-agent. `id` is the job's own
 *  record's `delegation` — not an index, which moves when records are
 *  spliced in before it. */
export interface StepDelegation {
  id: string;
  agent: string;
  status: "running" | "completed" | "failed" | "skipped";
  costUsd?: number | null;
  ms?: number | null;
}

/** The marker rescueStep puts in a rescue's instruction; how a rescue record
 *  written before `rescueOf` existed is still recognised. */
export const RESCUE_MARKER = "<rescue>\nYou are taking over from ";
/** The marker's wording before 13 Dec 2026 (no "step" in what a model
 *  reads now): records written with it are still rescues. */
const RESCUE_MARKER_OLD = "<rescue>\nYou are taking this step over:";

/** Is this record an on-fail rescue rather than a step of the flow? */
export function isRescueRecord(step: { rescueOf?: string; instruction?: string | null }): boolean {
  const text = step.instruction ?? "";
  return !!step.rescueOf || text.includes(RESCUE_MARKER) || text.includes(RESCUE_MARKER_OLD);
}

/** Is this record put in by the runner rather than by the flow — an on-fail
 *  rescue, or an isolated sub-agent's run (`subagentOf`)? Neither is launched
 *  with a group, handed on as a group's output, reset by a loop, or copied by
 *  a re-run as work. */
export function isSplicedRecord(step: { rescueOf?: string; subagentOf?: string; instruction?: string | null }): boolean {
  return !!step.subagentOf || isRescueRecord(step);
}

/** Decide after retries and rescue. Carried work belongs to another run,
 * and a rescue's outcome is settled on the original flow step. */
export function failsRun(step: StepRecord): boolean {
  return step.status === "failed" && !step.carriedFrom && !isSplicedRecord(step)
    && (!step.optional || !!step.failRun || !!platformStepFailure(step));
}

export function failingStep(run: RunRecord): StepRecord | undefined {
  return run.steps.find(failsRun) ?? run.steps.find((s) => s.status === "failed");
}

/** Which cap holds a step back from starting (27 Oct 2026): its run's,
 *  its workspace's, its account's, or the node's budget for runs. */
export type RoomLevel = "run" | "workspace" | "account" | "node";
/** What holds a sandbox that exists but is not placed on a machine yet (StepRecord.placementWait). */
export type PlacementKind = "placement" | "machine" | "capacity";

/** FOL-669: a run's budget pausing one step before it starts (StepRecord.budgetGate). */
export interface BudgetGate {
  /** The gate's id: one per group held together, the same on each of its
   *  steps. A decision names it (`gate` on POST …/approve), so an answer
   *  given to one opening never lands on another. */
  id: string;
  /** When the gate opened. */
  at: string;
  /** How many steps it holds (and a continue releases). */
  steps: number;
  /** What the run had spent (platform.runSpend) when it opened, USD. */
  spentUsd: number;
  /** The run's ceiling then, USD. */
  ceilingUsd: number;
  /** The console's credits-per-USD when it opened, for every surface to
   *  show the gate in credits (and read a typed raise back); absent: dollars. */
  creditsPerUsd?: number;
  /** When a person said continue. */
  answeredAt?: string;
  /** Who, as the decision reads ("by a human", "in the terminal"). */
  by?: string;
  /** The ceiling a raise set, USD; absent: continue once. */
  raisedTo?: number;
  /** The id of the one answer claimed for this gate (budget-answer.ts). */
  answer?: string;
}

/**
 * FOL-793: one opening of an approval gate (`approve`, `!`, `ask:`) on a
 * step — a new id each time the step parks there. A decision may name it
 * (`gate` on POST …/approve), and its one answer is claimed before it is
 * shown here (gate-answer.ts), so two people (or a person and the
 * approve_within: clock) can never both decide it. `wait: event` keeps its
 * own path and gets none; a budget gate is `budgetGate`.
 *
 * `kind: "hook"` (FOL-794, id `hg-…`): agent.before hooks asked a person
 * before this agent starts. The same opening and the same one answer, with
 * stricter rules: decided only by naming it, by a person foldrun can name,
 * never by an emailed link — and its yes is a StartReceipt, not `approvedAt`.
 */
export interface StepGate {
  id: string;
  kind: "step" | "hook";
  /** A hook gate's: each hook that asked, why, and what the hook was then (hooks.ts hookDigest). */
  asks?: { hook: string; reason: string; digest: string }[];
  /** A hook gate's own deadline (`approve_within:`), stamped the first time the run parks at it. */
  dueAt?: string;
  /** When the step parked at this gate. */
  openedAt: string;
  /** The id of the answer claimed for it, once one was shown. */
  answer?: string;
  /** When it was answered, and how. */
  answeredAt?: string;
  decision?: "approve" | "reject";
  /** Who, as the decision reads ("by a human", "via emailed link"). */
  by?: string;
}

/** This step waits for a person at its agent.before hooks' gate (FOL-794). */
export function hookGateOpen(s: { status: string; gate?: StepGate } | undefined): boolean {
  return !!s && s.status === "awaiting-approval" && s.gate?.kind === "hook" && !s.gate.answer;
}

/** FOL-794: a person's yes to the agent.before hooks that asked about this
 *  start. It holds for this go of the agent in this run — a retry, a worker
 *  that restarted — while the hook is what it was; a loop's next round and a
 *  re-run ask again. */
export interface StartReceipt {
  gate: string;
  run: string;
  hooks: { hook: string; digest: string }[];
  by: string;
  at: string;
  /** What they added for the agent. */
  note?: string;
}

export interface StepRecord {
  /** The step execution running now or last (FOL-713 B3b): one admitted
   *  run of the step, kept through a re-attach, a room deferral and an
   *  interrupted backoff; new for a fresh start, a loop's next cycle and a
   *  rerun. A platform funds it before it starts and closes it after. */
  executionId?: string;
  /** The execution the platform has closed (its close hook returned). */
  executionClosed?: string;
  /** The execution the platform admitted (its admit hook said go): one
   *  with an id but not this is admitted again, never assumed funded. */
  executionAdmitted?: string;
  /** The execution that ended while its close could not be made: never
   *  resumed by a later launch, which closes it first. */
  executionEnded?: string;
  /** The model the execution was last admitted for (a retry on another
   *  asks again). */
  executionModel?: string;
  /** The attempt running now whose row is not on the record yet: a driver
   *  that dies after the step's figures were saved writes it on resume. */
  attemptPending?: number;
  attemptOurs?: string;
  /** The pending row is a rescue's or a delegated job's: written without
   *  re-totalling the step. */
  attemptPendingSolo?: boolean;
  /** The model this execution was funded for, pinned until the next admission. */
  executionAgentModel?: string;
  executionModelSource?: StepRecord["modelSource"];
  /** The model an admission asked for, saved with its intent (a replay on
   *  another model is a model change). */
  executionIntentModel?: string;
  /** The supply (whose key) the execution's goes were funded on. */
  executionSupply?: "own" | "operator" | "foldrun";
  /** The executions this run made of the step (executionRun's run). */
  executionsHere?: string[];
  /** The pending attempt that wrote usage of its own (crash recovery). */
  attemptUsageOf?: number;
  /** The step's traffic when the pending attempt began: its row's bytes are
   *  what came after. */
  trafficMark?: { rxBytes: number; txBytes: number };
  /** The run the execution was admitted in: a re-run's copy is never resumed. */
  executionRun?: string;
  /** This step's own admission was refused (FOL-713 B3b). */
  billingRefusedHere?: boolean;
  /** Frontmatter caps from expanded subflows, outside first. */
  nestedCaps?: Record<string, unknown>[];
  agent: string;
  instruction: string;
  /** Questions the agent asked a person mid-step (tools: [ask]), newest
   *  last. One without an answer (and not `unanswered`) is still open. */
  questions?: StepQuestion[];
  /** Messages a person sent into the running step, as delivered. */
  messages?: StepMessage[];
  group: number;
  optional: boolean;
  /** Programmatic settings that survive retries and loop cycles. */
  requestModel?: string;
  requestEffort?: string;
  /** What actually ran. The first entry in models is the normal model, then one per retry. */
  model?: string;
  models?: string[];
  effort?: string;
  requestedEffort?: string;
  modelSource?: "agent" | "flow" | "project" | "team" | "default" | "retry" | "request";
  effortSource?: StepRecord["modelSource"];
  retryModels?: string[];
  retryEffort?: string;
  flowModel?: string;
  flowEffort?: string;
  ignoredSettings?: string[];
  approve?: boolean;
  when?: string;
  case?: string;
  else?: boolean;
  retry?: number;
  timeout?: number;
  verify?: string;
  /** `run:` (FOL-667), snapshotted when the run is made: this step runs the command, not the agent's model. */
  run?: string;
  /** `context:`, `reuse:` and `inputs:` (FOL-668), snapshotted when the run is made. */
  context?: "all" | "inputs";
  reuse?: boolean;
  inputs?: string[];
  /** FOL-668: this step's answer was taken from an earlier run whose step was given exactly the same — no
   *  model call, no sandbox, no charge. Skipped by every meter, as `carriedFrom` is. */
  reusedFrom?: { run: string; step: number; attempt?: string; at: string };
  /** FOL-668: what this attempt's answer may be kept under — its key, attempt and the reply's digest, taken when
   *  it succeeded. Kept at the end of the run only if all three still hold. */
  reuseEvidence?: { key: string; attempt: string; digest: string };
  /** FOL-668: why this step's answer is not kept (a fallback route, a message read, a reuse refusal). */
  reuseSpoiled?: string;
  /** FOL-668: the step already had its one chance to reuse in this run (a loop rewind must run it for real). */
  reuseTried?: boolean;
  /** Attempts made so far, for the run trace. */
  attempts?: number;
  /**
   * One row per attempt, oldest first: what each cost and how it ended.
   * `costUsd`, `tokens` and `computeSecs` on the step are the SUM of these
   * rows — a retried step spent every attempt's money, and the run's spend,
   * the flow's `budget:` and the platform's bill all read the step's
   * figure, so the figure is the total. Before this the step carried only
   * the last attempt's cost and a `retry: 2` step could spend three shares
   * of the budget while reporting one. A loop cycle that re-runs the step
   * appends here too, so its earlier cycles are not lost from the bill.
   */
  tries?: StepAttempt[];
  /** The standalone launch budget assigned to the live attempt. A reattach keeps that reservation. */
  launchBudgetReservationUsd?: number;
  /** Spend before the current model execution, kept when its sandbox is reattached. */
  launchBudgetEarlierSpend?: { modelUsd: number; sideUsd: number };
  /** The sandbox this step is executing in, while it is: which executor,
   *  its handle (a pod name), and how many of its output lines the driver
   *  has already applied to this record. What a driver that inherits the
   *  run — after a deploy rolled the last one, or it crashed — needs to
   *  re-attach and carry on rather than run the step again. Cleared when
   *  the step settles. */
  sandbox?: { kind: string; ref: string; consumed: number; since: string; /** first step event for this sandbox go */ eventsFrom?: number; /** what `consumed` counts: "seq" the driver's line numbers (FOL-717), "line" or unsaid the log's lines */ cursor?: "line" | "seq" } | null;
  /** A size class a retry moved the step up to (an evicted or OOM-killed
   *  attempt), overriding the agent's own `size:` for the attempts after. */
  sizeUp?: "large" | "heavy";
  /** The size class this step's sandbox was running at when the executor
   *  said it ended for want of memory or disk (OOMKilled, Evicted): the
   *  executor's own word, never read back from an error's text. What a
   *  delegated job's next ask is sized from (FOL-438). */
  roomEndedAt?: "small" | "large" | "heavy";
  /** Its shell `verify:` said no further attempt can mend this, and why: it
   *  wrote the reason to $FOLDRUN_FAIL_RUN_FILE and exited non-zero
   *  (FOL-450). The run ends failed: the step is not retried, not handed to
   *  `on-fail:`, and being optional does not let the run go on. */
  failRun?: string;
  /** The id of the attempt in hand, or of the last one: what its scripts,
   *  shell and `verify:` read as FOLDRUN_STEP_ATTEMPT_ID (FOL-449). New each
   *  time the step's work starts over; kept when a drive re-attaches. */
  attemptId?: string;
  /** Which runner image the step's sandbox ran: `full` (browsers in it) or
   *  `slim`, why, and `pod` when a browsing step ran slim and browsed
   *  through the account's browser pod. The last attempt's; absent where
   *  the executor has one image (docker, in-process). */
  image?: { variant: "full" | "slim"; why?: string; pod?: boolean } | null;
  /** Which model credential the step ran on, by its variable — "API key
   *  (ANTHROPIC_API_KEY)", "Claude login token (CLAUDE_CODE_OAUTH_TOKEN)",
   *  "provider: …" — or "none set" (model-credential.ts). */
  credential?: string;
  /** Whose key paid for the step's model calls (3 Nov 2026): "own" — the
   *  account's (a provider: block, Settings → Models), billed by its
   *  provider; "operator" — the platform's own credential, billed from the
   *  step's tokens; "foldrun" — foldrun's models, billed per call by the
   *  model gateway, never from the step. Absent on older records. */
  supply?: StepSupply;
  /** Its model calls went through foldrun's door, which metered and billed
   *  each one (one door, 23 Nov 2026): its own tokens are not billed again. */
  meteredAtDoor?: boolean;
  /** costUsd (list price × tokens, before the margin) is at least partly the
   *  Agent SDK's estimate: no list price was known for a model it used. */
  costEstimated?: true;
  /** With supply "foldrun": which provider's key. */
  supplyProvider?: string;
  /** Slim browsing through the account's pod (browser-pod.ts): reconnect
   *  tries and how many got through; when the pod was lost, why and what
   *  the step had written by then; and what happened — `fallback` (the
   *  step had only read and ran again on the full image) or `failure` (it
   *  had written, so it was not re-run). */
  browserPod?: (BrowserPodOutcome & { fallback?: string; failure?: string }) | null;
  /** The slim go a lost browser pod ended, set aside while the step re-runs
   *  on full; recordAttempt makes it a `lost` row of `tries` and clears it. */
  podLostTry?: Omit<StepAttempt, "n" | "attempt" | "startedAt"> | null;
  /** FOL-713 B3b-4 (amendments 17–17d): a billed execution's goes in the
   *  attempt now running, each written when its sandbox is asked for — its
   *  id, whose key, the model id it sends and is priced at, the size it
   *  holds — and given its own cost, tokens, seconds and bytes when it
   *  returns. recordAttempt makes each its own row of `tries` and clears
   *  this; until then the meters read them (executionTries), so a go that a
   *  retry, an overload, a rotated credential or a fallback replaced is
   *  billed by its own supply and wire, and a driver that re-attaches to a
   *  go prices and sizes it by what it started with. Absent on a step no
   *  billing hook sees (its record is exactly as before). */
  goes?: GoRow[] | null;
  /** When the step actually started and finished executing — not when the
   *  run reached it. A step's events approximate this (first and last), but
   *  a model can think for minutes before its first tool call, and a step
   *  parked at a gate has events long before it runs. Kept across retries:
   *  startedAt is the first attempt's, finishedAt the last's. Absent on
   *  records from before this existed; readers fall back to the events. */
  startedAt?: string;
  finishedAt?: string;
  /** Every model call the step made, in order (FOL-54 step 4). Absent before
   *  19 Oct 2026. */
  calls?: ModelCall[];
  /** Why a step was skipped, shown in the trace. */
  skipReason?: string;
  /** Evaluator loop, carried from the flow — see FlowStep. `loopRemaining`
   *  counts down on the record so a resumed run knows how many cycles are
   *  left rather than starting the budget over. */
  loop?: number;
  until?: string;
  loopRemaining?: number;
  /** The latest review that sent this step back, kept across worker restarts. */
  loopNotes?: {
    from: string;
    reply: string;
    round: number;
    of: number;
    draft?: string;
    sourceRun?: string;
    criticGroup?: number;
  };
  /** Fan-out, carried from the flow — see FlowStep. */
  each?: "lines" | "rows" | "items";
  eachPath?: string;
  max?: number;
  /** Carried from the flow — see FlowStep. */
  output?: "json";
  schema?: Record<string, unknown> | boolean;
  schemaPath?: string;
  parallel?: number;
  maxTurns?: number;
  limits?: Record<string, number>;
  /** The parsed JSON an `output: json` step returned. Kept beside the prose
   *  result rather than instead of it: the reply is still what a person
   *  reads on the run page, and the data is what the next step computes on. */
  data?: unknown;
  /** Set on the instances a fan-out step expanded into: the item this one
   *  works on. The template step itself becomes status "expanded". */
  item?: string;
  /** `each: items` only: the element as JSON, always — `item` is a string element as it is, so "42" and 42
   *  read alike there (a command step's FOLDRUN_ITEM_JSON_FILE, FOL-708). */
  itemJson?: string;
  /** Carried from the flow — see FlowStep for each. */
  onFail?: string;
  waitSecs?: number;
  /** Stamped when the run reaches the step; the queue holds it until then.
   *  On the record so a restart resumes the same deadline, not a new one. */
  waitUntil?: string;
  /** Carried from the flow — see FlowStep. */
  waitFor?: "event";
  /** What the outside world POSTed to release a `wait: event` step. Rides
   *  into the step's prompt the way an approval note does. */
  eventPayload?: string;
  ask?: string;
  /** Carried from the flow — see FlowStep. */
  preview?: string[];
  /** `preview:` resolved against storage/ at the moment the run parked —
   *  the files the gate renders, relative to storage/. */
  previewFiles?: string[];
  delegate?: string[];
  /** Set once a delegate step's picks have been expanded — the guard that
   *  a loop rewind cannot fan the same choice out twice. */
  delegated?: boolean;
  /** A delegate pick: the runner added it for this chooser (an agent name); not a step of the flow file. */
  pickOf?: string;
  /** A delegate: chooser that picked nobody (FOL-668): a re-run lets it choose again. */
  pickedNone?: boolean;
  /** FOL-668: this step was launched pinned (reuse:); a driver that re-attaches keeps it pinned. */
  pinnedRun?: boolean;
  /**
   * When a person approved this step. Set by the approval API and never
   * cleared, because approval is a fact about the past.
   *
   * Status alone cannot carry it: approving flips the step back to `pending`,
   * which is indistinguishable from never having been asked. A run that was
   * approved and then abandoned could not be resumed without asking the same
   * person the same question again.
   */
  approvedAt?: string;
  /** What the approver said while approving — carried into the step's prompt
   *  as operator guidance. This turns the gate from a yes/no button into a
   *  place to steer: "approve, but skip the Sydney batch". */
  approvalNote?: string;
  /** FOL-669: the run's budget held this step before it started — the run
   *  had spent `spentUsd` against its `ceilingUsd` (RunRecord.budgetUsd)
   *  when the gate opened at `at`. Its answer is kept apart from an
   *  `approve:` gate's (`approvedAt`): a step that is both is asked twice.
   *  `answeredAt` set: continue was chosen; `raisedTo` set: the ceiling
   *  became that many USD, absent: once. A stop fails the step instead. */
  budgetGate?: BudgetGate;
  /** FOL-793: the approval gate this step last parked at (StepGate). */
  gate?: StepGate;
  /** FOL-794: the approvals of this go's agent.before asks. */
  startApprovals?: StartReceipt[];
  status:
    | "pending"
    | "awaiting-approval"
    | "running"
    | "completed"
    | "failed"
    | "skipped";
  events: RunEvent[];
  result: string | null;
  /** The model's final text block — its answer, without the narration that
   *  preceded the tool calls. Absent on steps recorded before this existed,
   *  which is why every reader falls back to `result`. */
  conclusion?: string | null;
  costUsd: number | null;
  /** What the second model's calls cost (tools: [debate, review], FOL-444). Metered where they were made, so
   *  never billed from here; counted against budgets beside costUsd. */
  sideCostUsd?: number;
  /** Set on steps copied into a re-run from an earlier run: the run they
   *  actually executed in. Carried steps provide context and are never
   *  billed again — the original run's ledger line already paid for them. */
  carriedFrom?: string;
  /** Set on an on-fail rescue record (runner.ts rescueStep): the agent of the
   *  failed step it took over. A rescue is not a step of the flow: a resumed
   *  drive must not launch it as one of its group, and a re-run must not
   *  copy it as work (21 Oct 2026: one rerun carried 77 fixers as pending
   *  steps). Records written before this field are recognised by their
   *  instruction's `<rescue>` block instead — see isRescueRecord. */
  rescueOf?: string;
  /** Set on an isolated sub-agent's run (`sandbox: own`, delegate-tools.ts):
   *  the agent of the step that delegated to it. It ran in its own sandbox
   *  inside that step; only its reply went back. Like a rescue it is not a
   *  step of the flow — see isSplicedRecord. */
  subagentOf?: string;
  /** On an isolated sub-agent's run: its job's id, as the delegating step's
   *  `delegations[].id` names it. */
  delegation?: string;
  /** On an isolated sub-agent's run: the delegate door's id for the job (the
   *  queue record the parent's long-poll waits on), which `delegation` is
   *  not. A worker taking the parent over finds the running child by it
   *  and re-attaches to the child's sandbox (FOL-457). */
  jobId?: string;
  /** On a step that delegated to isolated sub-agents: each job, in order. */
  delegations?: StepDelegation[];
  /** FOL-162: this step reads the run's conversation — the earlier runs of
   *  its `context` — before its instruction. Set when the run is made on
   *  the step the run's task reaches (its fan-out instances and an on-fail
   *  rescue of it inherit it; a re-run sets it on the first step it runs). */
  conversationTurn?: boolean;
  /** What that step was given, written when it starts: which runs, how many
   *  did not fit, and a hash of the block (conversation.ts). Never the text. */
  history?: ConversationRecord;
  /** FOL-163: this step is handed the run's `inputs`, staged at
   *  agents/<name>/inputs/. Set when the run is made on the step the task
   *  reaches; fan-out instances and an on-fail rescue inherit it; a re-run
   *  sets it on the first step it runs. */
  inputsTurn?: boolean;
  /** On an isolated sub-agent's run: the workspace paths its sandbox's
   *  changes were applied to — what its delegating step is told it wrote. */
  wrote?: string[];
  /** What this step's sandbox changed that was not taken back to the
   *  workspace: configuration and code, which a step proposes and a person
   *  applies (copy-back.ts, FOL-96). */
  refused?: { path: string; kind: "config" | "code" }[];
  /** FOL-496: a snapshot step's outputs its run's store would not keep, from
   *  its last go (at most 100 named; outputsRefusedCount is the whole number). */
  outputsRefused?: RefusedOutput[];
  outputsRefusedCount?: number;
  /** What the host handed back into this step's sandbox mid-step — its
   *  `sandbox: own` jobs' files, path → sha256 — recorded HERE, on the host,
   *  so the copy-out never has to take the sandbox's word for it (FOL-96). */
  handedBack?: Record<string, string | string[]>;
  /**
   * Sandbox seconds this step rented, and how many of them were cold start.
   * Set only on the isolated path — an in-process step rents nothing, so
   * `null` is the honest value and billing must read it as zero, not as
   * "unknown, charge something".
   *
   * Wall time is deliberately not a substitute: a step parked at an approval
   * gate has no pod, and billing a customer for a person taking the weekend
   * to click approve is charging them for their own deliberation.
   */
  computeSecs?: number | null;
  startupSecs?: number | null;
  /** When each start-up phase ended, in seconds since the executor began
   *  the step — `services`, `applied`, `ready`, `files`, `go`, `shim`,
   *  `system`, `driver`, `imports`, `tools`, `model` (run-container.ts
   *  #STARTUP_PHASES). Only the phases this step went through; null from
   *  an executor that marks none, absent on steps from before 17 Oct 2026. */
  startup?: Record<string, number> | null;
  /** When the executor began the attempt those marks belong to — what they
   *  count from, so a mark is an instant (FOL-122's run funnel). Set beside
   *  `startup`; null where it is; absent before 5 Nov 2026, when readers
   *  fall back to the attempt's own start, an estimate. */
  startupAt?: string | null;
  /** Which reservation class the sandbox held (small | large), and the
   *  actual limits it held, as numbers. Facts of the step: a price is per
   *  core-second, so what was reserved must come from the record, never
   *  from what the config says when the bill is computed. Absent on steps
   *  from before sizes existed — billing falls back to the flat rate. */
  size?: "small" | "large" | "heavy";
  /** The largest class the next attempt can use. */
  sizeCeiling?: "small" | "large" | "heavy";
  reserved?: { cpus: number; memGiB: number; diskGiB?: number } | null;
  /** Only on a record rebuilt from the runs index (runFromSummary), for a
   *  failed step: the figures and refused sites its failure message names,
   *  which a full record carries in `reserved`, `actual` and its events. */
  failureFacts?: FailureFacts;
  /** The agent's `resources:` as applied (resources.ts), when it set any:
   *  why `reserved` differs from the class's figures. Absent before 26 Oct
   *  2026 and on steps of an agent that wrote none. */
  resources?: { cpu?: number; memory?: string; disk?: string };
  /** The agent’s own sandbox compute, as configured when it ran. */
  compute?: { vcpu?: number; memory?: string; disk?: string };
  /** What the step's sandbox holds while it exists — set once it is past
   *  the room gate, cleared when the attempt ends. What an account's
   *  compute in use sums; `reserved` is the bill's record of the same. */
  holding?: { cpus: number; memGiB: number; diskGiB?: number } | null;
  /** Waiting for room to start (27 Oct 2026): since when — the first time
   *  the room gate said no, kept across re-drives so its place in line is
   *  its age — what it asked for, and why there was none. Set while it
   *  waits in its driver and while its run waits in the queue; cleared the
   *  moment its sandbox exists. A wait for room never fails the step. */
  roomWait?: { since: string; why: string; cpus: number; memGiB: number; diskGiB?: number; level?: RoomLevel } | null;
  /** Its sandbox exists but waits for a machine to be placed on (9 Dec
   *  2026, the burst test: runs waited up to 191 s and said nothing for the
   *  first 180). Since when, and what is known of the wait: `placement` —
   *  no machine has room for it yet; `machine` — a machine is being started
   *  for it; `capacity` — the shared machines are at their size limit.
   *  Set the moment the cluster says so, cleared once it is placed.
   *  Unlike `roomWait`, the sandbox is already counted: this is never a
   *  place in the room gate's line. */
  placementWait?: { since: string; kind: PlacementKind } | null;
  /** The attempt a step sent back to the queue for room resumes on — a
   *  wait is not a try, so it spends none of its `retry:`. */
  resumeAttempt?: number | null;
  /** Seconds this step has spent, in all its attempts, waiting for people's
   *  answers with its sandbox held (FOL-654): what its paid waiting
   *  allowance (its timeout:, or 30 min) has used. */
  waitedSec?: number;
  browserWaitAt?: string;
  /** Browser request posts and a takeover can overlap. */
  browserWaitCount?: number;
  /** The last moment `waitedSec` counted to: overlapping questions count once. */
  waitMark?: string;
  /** When the running attempt started, and how many events the step had
   *  then (FOL-657): a driver that re-attaches to its sandbox after a restart
   *  keeps them, so the try's row and its failure read the whole attempt,
   *  not only what came after the restart. */
  tryStartedAt?: string;
  tryEventsFrom?: number;
  /** Token counts behind costUsd, kept so usage reports can say "how many"
   *  and not only "how much" — the price of a token changes, the count is
   *  the fact. Absent on steps recorded before this existed. */
  tokens?: TokenUsage | null;
  /** Model turns, summed across attempts, and the system prompt's length in
   *  characters — every turn sends it again. With the tool events' `bytes`,
   *  what says where a step's input tokens went. Absent before 18 Oct 2026. */
  turns?: number | null;
  systemPromptChars?: number;
  /** The system prompt's layers — name, length and hash of each, stable
   *  ones first, the ones that change between runs marked. Two steps of
   *  one agent compared layer by layer say why the model's cache missed
   *  (prompt-layers.ts). Absent before 20 Oct 2026. */
  promptLayers?: PromptLayerRecord[];
  /** Why the model's last turn ended (end_turn, max_tokens, tool_use…), as
   *  the SDK's closing result says. */
  stopReason?: string | null;
  /** What the sandbox actually touched, against what it reserved: CPU
   *  busy-seconds and peak memory from the pod's own cgroup, bytes on the
   *  wire from /proc/net/dev. Null per-field where the kernel interface
   *  wasn't readable in the sandbox — never estimated. */
  actual?: {
    busyCpuSecs: number | null;
    peakMemBytes: number | null;
    /** Seconds the CPU cap (the class's cores) held the sandbox back, from
     *  cpu.stat. Absent before 26 Oct 2026. */
    throttledSecs?: number | null;
    rxBytes: number | null;
    txBytes: number | null;
  } | null;
  /** Bytes every sandbox of this step received and sent, all its goes
   *  together: a retry in a fresh sandbox, a lost browser pod's slim go, a
   *  retry: attempt, each loop cycle (3 Dec 2026). `actual` is the last
   *  sandbox's alone. Added as each sandbox returns; a re-run starts afresh.
   *  Absent before 3 Dec 2026: read `actual` then (stepTraffic); null on a
   *  step carried into a re-run (its bytes are the source run's). `goes`
   *  names the sandbox goes already counted, so a driver that recovers a
   *  go after a restart does not count it again. */
  traffic?: { rxBytes: number; txBytes: number; goes?: string[] } | null;
  /** The same step's traffic as the egress proxy counted it: wire bytes
   *  through the proxy, every lease and go together, billable and exempt
   *  apart, as last read (`at`). A shadow meter beside `traffic` (traffic
   *  plan, slice 2): nothing is priced from it yet. Set from the proxy's
   *  receipt, never added to, so a second read cannot double it. */
  proxyTraffic?: { rxBytes: number; txBytes: number; exemptRxBytes: number; exemptTxBytes: number; at: string } | null;
  /** The step's own name for its traffic receipt at the proxy: random, set
   *  once, kept across its leases, goes and loop cycles (an index moves when
   *  a fan-out splices steps in). Not secret. A re-run's step gets its own. */
  meterId?: string;
}

/** What a step moved each way: every sandbox's (traffic), or for a record
 *  from before that was kept, its last sandbox's (actual). */
export function stepTraffic(s: Pick<StepRecord, "traffic" | "actual">): { rxBytes: number; txBytes: number } {
  if (s.traffic) return { rxBytes: s.traffic.rxBytes, txBytes: s.traffic.txBytes };
  if (s.traffic === null) return { rxBytes: 0, txBytes: 0 };
  return { rxBytes: s.actual?.rxBytes ?? 0, txBytes: s.actual?.txBytes ?? 0 };
}

/** Add one sandbox go's counters to its step's running total, once per go
 *  (`go`: its attempt id). A step from before 3 Dec 2026 that measured a
 *  go into `actual` starts from those bytes, so an upgrade mid-run loses
 *  none (Codex). */
export function addStepTraffic(s: Pick<StepRecord, "traffic" | "actual" | "carriedFrom">, res: { rxBytes?: number | null; txBytes?: number | null } | null | undefined, go?: string): void {
  // The seed is taken before anything else, even for a go that read no
  // counters: the runner overwrites actual with this go's next (Codex). A
  // carried step's actual is the source run's, never seeded.
  if (s.traffic === undefined && s.actual && !s.carriedFrom && (s.actual.rxBytes != null || s.actual.txBytes != null)) {
    s.traffic = { rxBytes: s.actual.rxBytes ?? 0, txBytes: s.actual.txBytes ?? 0 };
  }
  if (!res || (res.rxBytes == null && res.txBytes == null)) return;
  if (go && s.traffic?.goes?.includes(go)) return;
  const t = s.traffic ?? { rxBytes: 0, txBytes: 0 };
  s.traffic = {
    rxBytes: t.rxBytes + (res.rxBytes ?? 0),
    txBytes: t.txBytes + (res.txBytes ?? 0),
    ...(go || t.goes ? { goes: [...(t.goes ?? []), ...(go ? [go] : [])].slice(-50) } : {}),
  };
}

/** A run's prices as they stood when it was admitted: the operator
 *  settings' version and the figures themselves, by name. */
export interface PriceSnapshot {
  version: number;
  at: string;
  values: Record<string, number>;
}

export interface RefusedOutput {
  agent: string;
  /** Relative to that agent's outputs/. */
  path: string;
  bytes: number;
  reason: "file-cap" | "run-cap" | "name" | "count" | "unsafe";
  /** The cap in bytes that was exceeded (the count for "count"). */
  limit?: number;
  /** For "name": the rule that refused it, in words with no part of the name (FOL-394). Absent on older rows. */
  why?: string;
}

export interface RunRecord {
  flowIdentity?: string;
  policyFlowIdentity?: string;
  /** A platform refused to fund a step (FOL-713 B3b): nothing new starts —
   *  no next group, rescue, retry or fan-out copy — and the run fails with
   *  this text once the steps already started finish. */
  billingRefused?: string;
  /** That refusal was of new steps only (platform.stepMayStart): one already
   *  under way keeps the attempts it has left. */
  billingRefusedNew?: true;
  /** The agent whose step that refusal was (FOL-713 B3b). */
  billingRefusedBy?: string;
  /** The platform's admission hold this run was started on. */
  reservationId?: string;
  /** A digest of the queue claim of the drive that last saved this run
   *  (the claim fence). A stop deletes the claim's queue row, so after one
   *  only this says which drive the run was: the one whose digest it is
   *  goes on recording its running steps; a stale drive is superseded. */
  driverClaim?: string;
  id: string;
  flow: string; // flow name, or "adhoc:<agent>" for direct agent runs
  /** Tags supplied when the run started — skills can require one. */
  tags?: string[];
  status: "queued" | "running" | "awaiting-approval" | "completed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  /** The prices the run was admitted under — the platform's run-start
   *  snapshot of its operator settings (30 Oct 2026). Its settlement and
   *  its `budget:` read these, never a price changed while it ran. Opaque
   *  to core; absent on a laptop, and on runs from before snapshots (those
   *  price at the live figures). */
  pricing?: PriceSnapshot | null;
  /** Set when a worker parked this run at an approval gate and returned its
   *  slot to the queue. The approval API re-enqueues exactly when this is
   *  set — without the marker it would also re-enqueue runs whose starting
   *  process is still alive and polling, and two drivers would race. */
  parkedAt?: string | null;
  /** Set when a person stopped this run. Kept on the record rather than
   *  expressed only as a status, because "failed" and "someone stopped it"
   *  are different facts and the trace should not conflate them. */
  stopRequested?: boolean;
  /** Who stopped it, as the trail says it, when that was not a person
   *  stopping it from the dashboard, the CLI or the API: "A2A caller
   *  <key label>" for an A2A CancelTask (1 Nov 2026). Absent: a person.
   *  Written by stopRun beside stopRequested, carried the same way. */
  stoppedBy?: string;
  /**
   * What this run concluded, in one line — the first line of the last step
   * that produced a result, captured when the run finishes.
   *
   * A run has always recorded its status and its cost but never its outcome,
   * so "what did this actually do" could only be answered by opening it and
   * reading. That does not scale past a couple of flows, and the sentence was
   * already sitting in the record: agents are asked to lead with it.
   *
   * Deliberately NOT a schema the author has to fill in. Nothing new goes in
   * the folder, nothing new is learned, and an agent that writes no headline
   * simply gets its first line — which is still better than a status.
   */
  summary?: string | null;
  /**
   * What the run's work concluded, when its summary leads with one of the
   * four verdict words every desk ends on: GOOD, BAD, QUIET, BLOCKED.
   *
   * `status` says whether the machine ran — a step crashed, a budget ran
   * out. The verdict says what the agents found when it did. They are
   * different facts: a publisher that checks, sees the wrong change in
   * front of it and refuses to push has run perfectly, and its run is
   * `completed`. Until this field, that run was a green tick beside a line
   * reading BLOCKED (run-mu4sdg8z-1otr, 2026-09-17) — the one outcome a
   * person most needed to see, drawn as success. Null: the summary does
   * not lead with a verdict, and the run reads exactly as it always did.
   */
  verdict?: Verdict | null;
  /** The launch ceiling, kept separately from later budget gate answers. */
  launchBudgetUsd?: number | null;
  /** The flow an eval case runs under despite its separate run label. */
  policyFlow?: string;
  /** The per-attempt ceilings read with the flow at launch. */
  flowCaps?: Record<string, unknown>;
  /** Earlier flow ceilings still held by a rerun. */
  inheritedFlowCaps?: Record<string, unknown>[];
  /** Launch overrides checked against every targeted step. */
  runCaps?: Record<string, unknown>;
  /** The budget now, after any approval at a budget gate. Null means none. */
  budgetUsd?: number | null;
  /** FOL-669: where `budgetUsd` came from — the flow's `budget:` ("flow"),
   *  or the start's own `budget` ("run", POST …/flows/<f>/run, `--budget`).
   *  A raise at a budget gate moves `budgetUsd` and keeps this. */
  budgetFrom?: "flow" | "run";
  /** FOL-669: what the start asked for (`budget` on POST …/flows/<f>/run):
   *  the amount applied at launch. Null persists on older runs that asked
   *  to remove a budget. Gate approvals never change this value. */
  budgetAsked?: number | null;
  /** FOL-669: a person (or `approve_within:`) stopped the run at a budget
   *  gate. Terminal: the runner launches and rescues nothing after it. */
  budgetStop?: { at: string; by: string; spentUsd: number; ceilingUsd: number };
  /** The budget answers this run has shown (budget-answer.ts ids): kept when
   *  a loop winds a gate's group back, so the answer's writer can tell its
   *  answer held from a run stopped before it was shown (FOL-669). */
  budgetAnswers?: string[];
  /** The flow's `compute:` when this run was first driven — what its steps
   *  may hold together at once, its own pool (27 Oct 2026). Null: none. */
  compute?: { vcpu?: number; memGiB?: number; diskGiB?: number } | null;
  /** Memory files this run created or changed, workspace-relative — what
   *  the agents decided was worth remembering, listed so a person can review
   *  the lesson without diffing the folder. */
  memoryWrites?: string[];
  /** Files a run's agents left in outputs/ that were NOT kept, and why (FOL-126
   *  phase 5): over the per-file or per-run size cap, a name the store cannot
   *  hold, or too many files. Shown on the run page and listed by /files. At
   *  most 100 are named; `outputsRefusedCount` is the whole number. */
  outputsRefused?: RefusedOutput[];
  outputsRefusedCount?: number;
  /** The workspace's deployed commit when the run was created — which
   *  version of the files it ran (FOL-54 step 4). Absent for a workspace
   *  never deployed, and before 19 Oct 2026. */
  revision?: string | null;
  /** When a worker first picked the run up: startedAt is when it was
   *  created, so the gap is its time in the queue. */
  drivenAt?: string | null;
  /** How long this run may be active (a plan's run length, FOL-713 step 6
   *  slice 4), fixed when it is first driven from the platform's answer
   *  (PlatformHooks.runLength): `minutes`, who set it (`by`: "the Pro
   *  plan"), and `until`, the moment it ends — moved later by every span
   *  the run spends parked (waiting for a person, a `wait:` or room), when
   *  a driver picks it back up. Past `until` the driver stops the run as a
   *  person's stop would. Absent: no such limit. Never changed by a plan
   *  change after the first drive. */
  runLength?: { minutes: number; until: string; by: string };
  /** A re-run's source (FOL-72 step 6): which run, the 1-based step it
   *  started from, and the instruction it was given there when a person
   *  edited it for this re-run alone. */
  rerunOf?: { run: string; step: number; instruction?: string };
  /** Who asked for this run, when a person did: their email address. A
   *  schedule, a webhook and a chained flow have no one, and leave it unset.
   *  Kept so a gate can refuse the one approval nobody should be able to
   *  give — your own. */
  startedBy?: string | null;
  /** When this run's gate stops waiting, stamped the moment it parks from
   *  the flow's `approve_within:`. A gate nobody answers by then is rejected
   *  and the run fails, rather than holding a concurrency slot forever. */
  approveBy?: string | null;
  /** A test run: every step runs for real, against the real files and the
   *  real read APIs, but nothing outward happens — sends are refused or
   *  sunk at the egress proxy, send-capable secrets never enter the
   *  sandbox, and state/ and storage/ writes land under this run's own
   *  directory. On the record, not in an env var, so a script cannot turn
   *  it off; carried onto every rerun of this run. See test-mode.ts. */
  test?: boolean;
  /** Digests of the emailed approval links that have already decided a
   *  step of this run — never the tokens. A link is good once; the second
   *  click is a 409, not a second approval. Written by approvals.ts. */
  approvalLinksUsed?: string[];
  /** What started it, when that is not a person, a schedule or an event the
   *  flow's own trigger names: "a2a" — an outside agent, over A2A (1 Nov
   *  2026). Absent for every other run. */
  trigger?: "a2a";
  /** For an A2A run: the A2A task it serves and the id of the A2A key (its
   *  first id, kept across rotations) that asked. A correlation only — the
   *  protocol's own state lives in the platform's a2a_tasks. */
  a2a?: { task: string; key: string };
  /** Flow defaults carried through recovery or resume (FOL-729). The agent
   *  can set either independently. Older queued jobs fill these on first drive. */
  modelOverride?: string | null;
  effortOverride?: string | null;
  /** FOL-482: the id the caller gave this start before sending it (a cloud
   *  turn or cloud job): one start per id in a project, so a retry after a
   *  lost answer gets this run back. Set when the run is made, never after. */
  request?: string;
  /** A snapshot run (Part B3): the folder a person sent (its sha256), staged
   *  for the step at agents/<name>/snapshot/; the patch of what the step
   *  changed is outputs/snapshot.patch. Set when the run is made, never by a
   *  step. */
  snapshot?: { id: string };
  /** FOL-668: run every reuse: step fresh this time (`fresh: true`, `foldrun run --fresh`). Its answers are kept. */
  fresh?: boolean;
  /** FOL-162: the conversation this run belongs to — the id its caller
   *  gave and the key it is found by (conversation.ts). Set when the run
   *  is made, carried onto a re-run. */
  context?: RunContext;
  /** What the run was asked, as given: the task of an agent or flow run,
   *  an A2A message's text and data. Kept on a run with a `context`, so a
   *  later turn reads the question, never a step's decorated instruction. */
  input?: RunInput;
  /** Messages other sessions sent this conversation that the person chose
   *  to include in this turn (session messages, 19 Nov 2026). Claimed for
   *  this run when it was made, so a retry, a resume or a rescue reads the
   *  same ones; read by the step the run's task reaches, beside the
   *  earlier turns (conversation.ts messagesBlock). */
  sessionMessages?: SessionMessage[];
  /** FOL-163: the files the run was handed — storage paths and the blob each
   *  named when the run was made (held for it; storage.ts holdRunInputs). */
  inputs?: RunInputFile[];
  /** FOL-168: which of the partner's own users this run is for — an opaque
   *  id the partner maps (customer.ts). Limits, blocks and the provider's
   *  end-user id follow it. Set when the run is made, carried on a re-run. */
  customer?: string;
  /** FOL-695: the hosts the run was started with — every step's network is
   *  narrowed to them (egress.ts EgressGrant.runAllow). `[]`: no host. Set
   *  when the run is made, carried on a re-run; never widened. */
  allowedHosts?: string[];
  /** FOL-703: the run features a worker must know to drive this run
   *  (runner.ts RUN_FEATURES), set when the record is built from what the
   *  run carries (such as "run-hosts" or "model-settings"). A worker that finds one it
   *  does not know fails the run before any step starts, never runs it as if
   *  the field were not there. A worker from before this field reads nothing
   *  here: a feature that needs one more release keeps its console switch. */
  needs?: string[];
  /** FOL-595: the member who pays for this run — their user id in the
   *  account (users.id, never an email: emails change). Fixed when the run
   *  is admitted: the person who started it, in the browser or with their
   *  own `foldrun login` key; for a re-run, whoever asked for the re-run.
   *  Absent for work no person started (a schedule, a webhook, a key not
   *  minted for a person) and on runs from before: "unattributed". Written
   *  on the run's charges (model_usage, the ledger); nothing reads it to
   *  decide anything yet. */
  payer?: string;
  /** Original billing organization for a terminal run imported by a project move. */
  billingOrigin?: string;
  steps: StepRecord[];
}

/** Keep the requirements of a rerun's source and include those of its current settings. */
export function runNeedsOf(fields: Pick<RunRecord, "allowedHosts" | "needs" | "modelOverride" | "effortOverride"> & Partial<Pick<RunRecord, "steps" | "runCaps" | "flowCaps" | "inheritedFlowCaps" | "policyFlow" | "budgetFrom" | "flow">>): string[] {
  const needs = new Set(Array.isArray(fields.needs) ? fields.needs : []);
  if (fields.allowedHosts !== undefined) needs.add("run-hosts");
  if (fields.runCaps || fields.flowCaps || fields.inheritedFlowCaps?.length || fields.policyFlow || fields.steps?.some(step => step.nestedCaps) ||
      (fields.budgetFrom === "run" && fields.flow && /^(adhoc|cli|eval):/.test(fields.flow))) needs.add("tightened-caps");
  // Run-level defaults use the new precedence too, even on a run with plain steps.
  if (fields.modelOverride || fields.effortOverride || fields.steps?.some(
    s => s.requestModel || s.requestEffort || s.retryModels !== undefined || s.retryEffort || s.flowModel || s.flowEffort,
  )) needs.add("model-settings");
  return [...needs].sort();
}

type OrderedStep = Pick<FlowStep, "group" | "instruction"> & Pick<StepRecord, "pickOf" | "rescueOf" | "subagentOf">;

/** Picks keep their chooser's authored number, but execute in separate groups. */
export function orderedRunGroups<T extends OrderedStep>(steps: readonly T[]): T[][] {
  const groups = new Map<number, T[]>();
  for (const step of steps) {
    const group = groups.get(step.group);
    if (group) group.push(step);
    else groups.set(step.group, [step]);
  }
  return [...groups.entries()].sort(([a], [b]) => a - b).flatMap(([, records]) => {
    const authored: T[] = [];
    const batches: T[][] = [];
    let picks: T[] | undefined;
    for (const step of records) {
      if (step.pickOf) {
        if (!picks) {
          picks = [];
          batches.unshift(picks);
        }
        picks.push(step);
      } else if (picks && isSplicedRecord(step) && !step.subagentOf) {
        picks.push(step);
      } else {
        authored.push(step);
        if (!isSplicedRecord(step)) picks = undefined;
      }
    }
    return authored.length ? [authored, ...batches] : batches;
  });
}

export function rewindReachableSteps<T extends OrderedStep & Pick<FlowStep, "loop" | "until">>(
  steps: readonly T[], starts: (step: T) => boolean,
): T[] {
  const reachable: T[] = [];
  let rewind = false;
  for (const group of orderedRunGroups(steps).reverse()) {
    const eligible = group.filter(step => !isSplicedRecord(step));
    const active: T[] = rewind ? eligible : eligible.filter(starts);
    reachable.unshift(...active);
    rewind = active.some(step => step.loop && step.until);
  }
  return reachable;
}

function hasFileCaps(tenant: string, workspace: string, run: RunRecord): boolean {
  const root = workspaceDir(tenant, workspace);
  const declares = (front: Record<string, unknown> | undefined, period: "run" | "month") => front &&
    (readNetwork(front.network).setting || Object.values(configCapLayer("", front, period).values).some(value => value !== undefined));
  if ([accountDir(tenant), root].some(dir => declares(readAgentsMdKeys(dir), "month"))) return true;

  const fronts = new Map<string, Record<string, unknown> | undefined>();
  const frontOf = (name: string) => {
    if (!isOneSegment(name)) return undefined;
    if (!fronts.has(name)) {
      let front: Record<string, unknown> | undefined;
      try { front = readFrontmatter(path.join(root, "agents", name, "agent.md")); } catch { /* Checked by the runner. */ }
      fronts.set(name, front);
    }
    return fronts.get(name);
  };
  return rewindReachableSteps(run.steps, step => !step.carriedFrom && step.status !== "skipped").some(step =>
    [step.agent, step.onFail, ...(step.delegate ?? [])].some(name => {
      if (!name) return false;
      const front = frontOf(name);
      return declares(front, "run") || refNames(front?.subagents).some(child => declares(frontOf(child), "run"));
    }));
}

export function stampRunNeeds(run: RunRecord, tenant?: string, workspace?: string): void {
  // Leave an unreadable requirement in place for the worker's refusal check.
  if (run.needs !== undefined && (!Array.isArray(run.needs) || run.needs.some(need => typeof need !== "string"))) return;
  const needs = runNeedsOf(run);
  if (tenant !== undefined && workspace !== undefined && !needs.includes("tightened-caps") && hasFileCaps(tenant, workspace, run)) {
    needs.push("tightened-caps");
    needs.sort();
  }
  if (needs.length) run.needs = needs;
}

// ---------------------------------------------------------------- captured calls
//
// What each tool call took and gave (FOL-54 step 4), beside the run under
// runs/<run>/calls/<call>.json — out of the run record, which every list
// and every page reads whole, and gone with the run (deleteRun removes
// runs/<run>/). The runner writes them, secrets already masked.

const SAFE_ID = /^[A-Za-z0-9_.-]{1,128}$/;
/** Captured calls kept as rows for one day on dev (13 Nov 2026); read and
 *  dropped with their run, never written again. */
const LEGACY_CALL_KIND = "call";

function capturedCallFile(workspaceRoot: string, runId: string, callId: string): string | null {
  if (!SAFE_ID.test(runId) || !SAFE_ID.test(callId) || callId.startsWith(".") || runId.startsWith(".")) return null;
  return path.join(workspaceRoot, "runs", runId, "calls", `${callId}.json`);
}

/** Merge one part (the input, on the call; the output, on its completion)
 *  into the call's file. */
export function writeCapturedCall(workspaceRoot: string, runId: string, part: CapturedCall): void {
  const file = capturedCallFile(workspaceRoot, runId, part.id);
  if (!file) return;
  let prev: Partial<CapturedCall> = {};
  try {
    prev = JSON.parse(fs.readFileSync(file, "utf8")) as CapturedCall;
  } catch {
    /* the first part */
  }
  const next: CapturedCall = { ...prev, ...part, truncated: Boolean(prev.truncated || part.truncated) || undefined };
  if (!next.truncated) delete next.truncated;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next));
  fs.renameSync(tmp, file);
}

/** One recorded call of a run, or null (not recorded, or not a call). */
export function readCapturedCall(tenant: string, workspace: string, runId: string, callId: string): CapturedCall | null {
  const file = capturedCallFile(workspaceDir(tenant, workspace), runId, callId);
  if (!file) return null;
  // A call kept as a workspace_docs row (records.docs_store, 13 Nov 2026,
  // before calls went to the blob store): still read until its run goes.
  const legacy = quietly(() => docRows(tenant, workspace)?.get(tenant, workspace, LEGACY_CALL_KIND, `${runId}/${callId}`), undefined) as CapturedCall | undefined;
  if (legacy) return legacy;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as CapturedCall;
  } catch {
    return null;
  }
}

export function runFilePath(tenant: string, workspace: string, runId: string) {
  assertSafeName(runId, "run id");
  return path.join(workspaceDir(tenant, workspace), "runs", `${runId}.json`);
}

/**
 * Erase a run from history: its record and the outputs archived under its
 * id.
 *
 * The ledger line stays, and that is settled rather than provisional: if
 * deleting a run voided its charge, deletion would be a refund button — run
 * the expensive extraction, read the result, delete, never pay. Money is
 * not deleted because a trace was.
 *
 * What deletion *does* owe the books is an explanation. A charge pointing
 * at a run that no longer exists reads as unexplained forever, so the
 * deletion writes itself down: a zero-value adjustment naming the run, on
 * the same append-only file the charge lives in. The balance is untouched;
 * the story is complete.
 */
/** `undone`: the queue taking back a run it never queued (a staging failure):
 *  a request id reserved for it is freed, not kept as a deleted run's (FOL-482). */
export function deleteRun(tenant: string, workspace: string, runId: string, opts: { pruned?: boolean; undone?: boolean } = {}): boolean {
  const file = runFilePath(tenant, workspace, runId);
  const dir = path.join(workspaceDir(tenant, workspace), "runs", runId);
  const port = records(tenant, workspace);
  let prior: RunRecord | null = null;
  try {
    prior = port ? port.runGet(tenant, workspace, runId) : fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as RunRecord) : null;
  } catch {
    prior = null; // a half-written record still goes
  }
  const had = port ? prior !== null : fs.existsSync(file);
  if (!had && !fs.existsSync(dir)) return false;
  // The folder first (archived outputs, captured calls), the record last:
  // a delete that fails halfway leaves the record, so a retry finds the run
  // and finishes — the other order left the content with nothing pointing
  // at it (Codex review, FOL-124).
  fs.rmSync(dir, { recursive: true, force: true });
  if (SAFE_ID.test(runId)) quietly(() => docRows(tenant, workspace)?.dropPrefix(tenant, workspace, LEGACY_CALL_KIND, `${runId}/`), undefined);
  if (port) port.runDelete(tenant, workspace, runId, opts.undone ? { undone: true } : undefined);
  else {
    // A run started under a request id leaves the id behind when it goes,
    // unless the queue took back a start that never ran (FOL-729): on a file
    // install the run records are the only answer to "was it made?", and a
    // deleted burst's or delivery's run was made again.
    if (prior?.request && !opts.undone) noteRequestDeleted(path.dirname(file), prior.request, runId);
    fs.rmSync(file, { force: true });
    noteRunDeleted(path.dirname(file), runId);
  }
  // Its held inputs go with it (FOL-163): a blob nothing else names is
  // collected. Asynchronous, and never the delete's failure — storage's own
  // sweep (sweepHeldInputs) finds any a crash left behind.
  if (prior?.inputs?.length) {
    void import("./storage.ts").then((m) => m.releaseRunInputs(tenant, workspace, runId)).catch(() => {});
  }
  // Outputs and captured calls published to the blob store (run-outputs.ts,
  // captured-calls.ts) are records and pins, not files under dir: they go in
  // the background, retried.
  for (const [name, hook] of RUN_HOOKS.removed) {
    try {
      hook(tenant, workspace, runId);
    } catch (err) {
      // One store's clean-up failing must not stop the next one's.
      opsError("run_removed_hook.failed", err, { hook: name, tenant, runId });
    }
  }
  if (!had) return true;
  // The retention window's prune (`pruned`) is policy, not a person erasing
  // history: no per-run ledger note. The charge stands either way.
  if (!opts.pruned) RUN_HOOKS.deleted?.(tenant, workspace, runId);
  return true;
}

/** run-outputs.ts and captured-calls.ts register here (they import this module). */
type RunHook = (tenant: string, workspace: string, runId: string) => void;
/** One per process (process-state.ts): a run deleted from a route handler must
 *  reach the hooks the boot registered. */
const RUN_HOOKS = processState("run-hooks", () => ({ removed: new Map<string, RunHook>(), deleted: undefined as RunHook | undefined }));
/** A run's content lives somewhere other than its folder: `name` says whose hook
 *  this is, so one registering (or clearing, with null) never replaces another's. */
export function registerRunRemovedHook(fn: RunHook | null, name = "run-outputs") {
  if (fn) RUN_HOOKS.removed.set(name, fn);
  else RUN_HOOKS.removed.delete(name);
}

/** ledger.ts registers here — store cannot import it without a cycle, and
 *  money must not depend on one. */
export function registerRunDeletionListener(fn: RunHook | undefined) {
  RUN_HOOKS.deleted = fn;
}

export interface RunOutputFile {
  agent: string;
  /** Relative to that agent's outputs/ — the name the agent wrote. */
  path: string;
  bytes: number;
}

/**
 * What a run archived ON THE VOLUME: every file its agents left in outputs/,
 * copied under runs/<id>/outputs/<agent>/ when the run finished (runner.ts,
 * archive()). Where run outputs are published to the blob store (FOL-126
 * phase 5, run-outputs.ts) this is only the fallback and the laptop's copy;
 * callers use run-outputs.ts listRunOutputs, which asks both.
 *
 * Per agent, not per step — the archive is a copy of each agent's folder,
 * and the record cannot say which step wrote which file. An agent that
 * steps twice in one run shows the same files against both steps.
 */
export function listRunOutputsOnVolume(tenant: string, workspace: string, runId: string): RunOutputFile[] {
  const root = path.join(workspaceDir(tenant, workspace), "runs", runId, "outputs");
  if (!fs.existsSync(root)) return [];
  const out: RunOutputFile[] = [];
  const walk = (agent: string, dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(agent, full, r);
      else if (e.isFile()) out.push({ agent, path: r, bytes: fs.statSync(full).size });
    }
  };
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory()) walk(e.name, path.join(root, e.name), "");
  }
  return out.sort((a, b) => a.agent.localeCompare(b.agent) || a.path.localeCompare(b.path));
}

/** The absolute path of one archived output, or null when the name escapes
 *  the archive or names nothing — the API serves only what this returns. */
export function runOutputPathOnVolume(
  tenant: string,
  workspace: string,
  runId: string,
  agent: string,
  rel: string,
): string | null {
  if (!rel) return null;
  const root = runOutputArchiveDir(workspaceDir(tenant, workspace), runId, agent);
  if (!root) return null;
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(/*turbopackIgnore: true*/ full) || !fs.statSync(/*turbopackIgnore: true*/ full).isFile()) return null;
  if (!landsInside(workspaceDir(tenant, workspace), full)) return null;
  // Inside THIS agent's archive, not only the project: no folder in it leads
  // out of it (FOL-552, Codex: a linked folder in an old archive served
  // another folder of the project).
  if (!landsInside(root, full)) return null;
  return full;
}

/**
 * One agent's archive of one run on the volume, or null when there is none
 * that is exactly it: the folder named EXACTLY `agent` (a case-folding or
 * normalising disk would answer `writer` with `Writer`'s), reached from the
 * project with no link on the way (runs/, the run, outputs/, the agent's
 * folder). Reads and the fresh attempt's clear go through it (FOL-552).
 */
export function runOutputArchiveDir(workspaceRoot: string, runId: string, agent: string): string | null {
  if (!isAgentName(agent) || !isOneSegment(runId)) return null;
  const outputs = path.resolve(workspaceRoot, "runs", runId, "outputs");
  const root = path.join(outputs, agent);
  try {
    if (!fs.readdirSync(outputs).includes(agent)) return null;
    if (fs.realpathSync(root) !== path.join(fs.realpathSync(workspaceRoot), "runs", runId, "outputs", agent)) return null;
    return fs.lstatSync(root).isDirectory() ? root : null;
  } catch (err) {
    // Not there is none; a disk that cannot answer is thrown (a clear that
    // could not look must not pass for done — Codex).
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

export function readRun(tenant: string, workspace: string, runId: string): RunRecord | null {
  const p = runFilePath(tenant, workspace, runId);
  const port = records(tenant, workspace);
  if (port) return port.runGet(tenant, workspace, runId);
  // EFS/NFS: writeRun() replaces this file by rename, so an open()+read()
  // here can land on the just-unlinked inode and come back ESTALE (errno
  // -116, surfaced by Node as "Unknown system error -116", syscall read).
  // That isn't corruption — the next open() by path sees the committed new
  // inode — so re-read a few times on ESTALE and rethrow anything else.
  // (On dev-aws this surfaced as a CLI `--wait` call returning HTTP 500
  // from waitForRun's poll while the run itself completed fine.)
  const attempts = 5;
  for (let i = 1; ; i++) {
    try {
      return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if ((err.code === "ESTALE" || err.errno === -116) && i < attempts) continue;
      throw e;
    }
  }
}

/** readRun without holding the event loop: asked of the database directly
 *  where the port has async reads, otherwise the synchronous read. */
export async function readRunAsync(tenant: string, workspace: string, runId: string): Promise<RunRecord | null> {
  runFilePath(tenant, workspace, runId); // the same name checks as readRun
  const port = records(tenant, workspace);
  return port?.async ? port.async.runGet(tenant, workspace, runId) : readRun(tenant, workspace, runId);
}

/** writeRun without holding the event loop (FOL-126 phase 4): for the callers
 *  that are async anyway. Where the port writes asynchronously the record is
 *  written when this resolves; everywhere else (files, a port without the
 *  async write) it IS writeRun. The sync callers (the runner's save) are
 *  untouched. */
/** A step's wait for a machine lives only while its sandbox can still be
 *  waiting: running, or pending with its sandbox kept to re-attach to. Any
 *  other step loses it on every write, whichever path ended it (9 Dec 2026,
 *  Codex r1-r3 found one recovery path after another that did not clear it). */
function dropEndedPlacementWaits(run: RunRecord): void {
  // A run that has ended waits for nothing, whatever a step still says (a run-length stop saves before its steps settle).
  const over = run.status === "completed" || run.status === "failed";
  for (const s of run.steps ?? []) {
    if (s.placementWait && (over || !(s.status === "running" || (s.status === "pending" && s.sandbox)))) s.placementWait = null;
  }
}

export async function writeRunAsync(tenant: string, workspace: string, run: RunRecord): Promise<void> {
  dropEndedPlacementWaits(run);
  const port = records(tenant, workspace);
  if (port?.async?.runPut) {
    // A caller can build and queue a rerun directly with changed settings.
    if (run.status === "queued") stampRunNeeds(run, tenant, workspace);
    runFilePath(tenant, workspace, run.id); // the same name checks as writeRun
    await port.async.runPut(tenant, workspace, run, summarizeRun(run), LIVE_STATUSES.has(run.status));
    return;
  }
  writeRun(tenant, workspace, run);
}

/** A run that has ended: what a driver's fenced write never writes over. */
/** The run record's driverClaim for a queue claim token: what a drive under
 *  that claim stamps on each save, and what the platform's claim puts on the
 *  record in the claim itself (so a takeover changes it at once). */
export const claimDigest = (claim: string): string => createHash("sha256").update(claim).digest("hex").slice(0, 16);
export const runHasEnded = (run: Pick<RunRecord, "status"> | null | undefined): boolean => run?.status === "completed" || run?.status === "failed";

/**
 * Write the run. True when it was written.
 *
 * `unlessEnded` is the driver's fence (22 Dec 2026, a finished run's record
 * written over by an older copy): the record is written only while the stored
 * one has not ended. A driver that lost its run — its claim went stale and
 * another worker drove it to the end, reconcile closed it as abandoned —
 * still holds a copy from before, and its next save would put that copy over
 * the ended record. Checked in the same write (the row's WHERE, the file's
 * lock), so nothing ends the run between the check and the write. False:
 * the stored run has ended, nothing was written. Every other writer
 * (approvals, stops, reconcile) writes as before.
 *
 * `claim` is the driver's claim fence: the record is written only while that
 * claim still holds the run (on Postgres, the queue row's claimed_by), in the
 * same write. Two live drivers — one whose claim went stale while it was
 * stalled, and the worker that took the run over — otherwise both write
 * until one of them ends the run. False: the claim is someone else's or
 * nobody's. A port without runPutClaimed, and the files, check no claim.
 */
export function writeRun(tenant: string, workspace: string, run: RunRecord, opts: { unlessEnded?: boolean; claim?: string } = {}): boolean {
  dropEndedPlacementWaits(run);
  if (run.status === "queued") stampRunNeeds(run, tenant, workspace);
  const p = runFilePath(tenant, workspace, run.id);
  const port = records(tenant, workspace);
  if (port) {
    const live = LIVE_STATUSES.has(run.status);
    if (opts.claim && port.runPutClaimed) return port.runPutClaimed(tenant, workspace, run, summarizeRun(run), live, opts.claim, !!opts.unlessEnded);
    if (!opts.unlessEnded) {
      port.runPut(tenant, workspace, run, summarizeRun(run), live);
      return true;
    }
    if (port.runPutUnlessEnded) return port.runPutUnlessEnded(tenant, workspace, run, summarizeRun(run), live);
    // A port without the fenced write: checked, then written (a narrow window, not none).
    if (runHasEnded(port.runGet(tenant, workspace, run.id))) return false;
    port.runPut(tenant, workspace, run, summarizeRun(run), live);
    return true;
  }
  // Every file writer takes the run's write lock (FOL-669): a conditional
  // write (writeRunIfUnchanged) compares and renames under it, so no other
  // write — a stop above all — can land between its check and its rename.
  const held = takeRunLockSync(p);
  try {
    if (opts.unlessEnded && runHasEnded(readRunFileForFence(p))) return false;
    return writeRunFile(p, run);
  } finally {
    releaseRunLock(held);
  }
}

/** The stored record for the fence, under the run's lock; null when there is none. */
function readRunFileForFence(p: string): RunRecord | null {
  for (let i = 1; ; i++) {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8")) as RunRecord;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") return null;
      if ((err.code === "ESTALE" || err.errno === -116) && i < 5) continue;
      throw e;
    }
  }
}

const runLockOf = (p: string) => `${p}.lock`;
const LOCK_STALE_MS = 10_000;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Try once; a lock its holder left behind past LOCK_STALE_MS is taken
 *  over. The lock file holds its holder's token: a holder releases only
 *  its own lock, and checks it still holds it before it replaces a record. */
function tryRunLock(lock: string, token: string): boolean {
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, token, { flag: "wx", mode: 0o600 });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    takeOverStaleLock(lock, token);
    return false;
  }
}

/**
 * A lock left past LOCK_STALE_MS by a holder that died is moved aside, never
 * unlinked by path: two processes recovering the same stale lock would
 * otherwise let the second unlink the lock a fresh writer had just taken.
 * The move is checked by inode; a fresh lock moved by mistake is linked
 * straight back (link refuses a path already taken).
 */
function takeOverStaleLock(lock: string, token: string): void {
  let seen: fs.Stats;
  try {
    seen = fs.statSync(lock);
  } catch {
    return;
  }
  if (Date.now() - seen.mtimeMs <= LOCK_STALE_MS) return;
  const grave = `${lock}.${token}.stale`;
  try {
    fs.renameSync(lock, grave);
  } catch {
    return; // someone else moved it first
  }
  try {
    if (fs.statSync(grave).ino !== seen.ino) {
      try {
        fs.linkSync(grave, lock);
      } catch {
        // the path was taken again meanwhile: that holder's lock stands
      }
    }
  } finally {
    fs.rmSync(grave, { force: true });
  }
}

const newLockToken = () => `${process.pid}.${randomBytes(8).toString("hex")}`;

/** Every holder keeps the lock for one synchronous turn — a stat, a write
 *  and a rename, milliseconds — and never across an await, so no writer in
 *  the same process can wait on a holder that cannot run. */
function takeRunLockSync(p: string): { lock: string; token: string } {
  const lock = runLockOf(p);
  const token = newLockToken();
  for (let i = 0; !tryRunLock(lock, token); i++) {
    if (i > 2_000) throw new Error(`run record ${path.basename(p)} stayed locked`);
    sleepSync(2);
  }
  return { lock, token };
}

/** Still ours? A holder stalled past LOCK_STALE_MS may have been taken over. */
const holdsRunLock = (h: { lock: string; token: string }): boolean => {
  try {
    return fs.readFileSync(h.lock, "utf8") === h.token;
  } catch {
    return false;
  }
};

/** Release only our own lock, never a successor's. */
const releaseRunLock = (h: { lock: string; token: string }) => {
  if (holdsRunLock(h)) fs.rmSync(h.lock, { force: true });
};

/** Write the record by rename. `stillMine`, when given, is asked last,
 *  after the bytes are down and just before the rename: false leaves the
 *  record as it was and answers false. */
function writeRunFile(p: string, run: RunRecord, stillMine?: () => boolean): boolean {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // Atomic write — runs are re-read while running (dashboard polls, CLI
  // tails), and a plain writeFileSync can be caught half-written.
  const tmp = `${p}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2));
    if (stillMine && !stillMine()) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.renameSync(tmp, p);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    throw err;
  }
  noteRunWritten(path.dirname(p), run, p);
  return true;
}

/** A run and the stamp it was read at, for writeRunIfUnchanged (FOL-669). */
export async function readRunStamped(tenant: string, workspace: string, runId: string): Promise<{ run: RunRecord; stamp: string } | null> {
  const port = records(tenant, workspace);
  if (port?.async?.runGetStamped) return port.async.runGetStamped(tenant, workspace, runId);
  if (port) {
    // An older port: the stamp first, then the record — a write between the
    // two shows as a changed stamp at the write, never as a lost one.
    const stamp = runStamp(tenant, workspace, runId);
    const run = port.runGet(tenant, workspace, runId);
    return run && stamp !== null ? { run, stamp } : null;
  }
  for (let i = 0; i < 5; i++) {
    const p = runFilePath(tenant, workspace, runId);
    try {
      const before = fileStamp(fs.statSync(p));
      const run = JSON.parse(fs.readFileSync(p, "utf8")) as RunRecord;
      if (fileStamp(fs.statSync(p)) === before) return { run, stamp: before };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      if ((e as NodeJS.ErrnoException).code !== "ESTALE" && (e as NodeJS.ErrnoException).errno !== -116) throw e;
    }
  }
  return null;
}

/**
 * Write the run only if nobody has written it since it was read at `stamp`
 * (FOL-669). False: it changed — read it again and decide again. A database
 * compares in the write itself; files compare under a lock file, which
 * covers every writer that takes it (this one) and narrows the rest to the
 * rename.
 */
export async function writeRunIfUnchanged(tenant: string, workspace: string, run: RunRecord, stamp: string): Promise<boolean> {
  dropEndedPlacementWaits(run);
  const port = records(tenant, workspace);
  if (port?.async?.runPutIf) return port.async.runPutIf(tenant, workspace, run, summarizeRun(run), LIVE_STATUSES.has(run.status), stamp);
  if (port) {
    if (runStamp(tenant, workspace, run.id) !== stamp) return false;
    await writeRunAsync(tenant, workspace, run);
    return true;
  }
  const p = runFilePath(tenant, workspace, run.id);
  const held = { lock: runLockOf(p), token: newLockToken() };
  for (let i = 0; ; i++) {
    // Taken, compared, written and released in one synchronous turn: the
    // lock is never held across an await (a writeRun in this process
    // waiting on it would block the turn that releases it).
    if (tryRunLock(held.lock, held.token)) {
      try {
        let now: string | null = null;
        try {
          now = fileStamp(fs.statSync(p));
        } catch {
          now = null;
        }
        if (now !== stamp) return false;
        return writeRunFile(p, run, () => holdsRunLock(held));
      } finally {
        releaseRunLock(held);
      }
    }
    if (i > 2_000) throw new Error(`run record ${path.basename(p)} stayed locked`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** When a run's record last changed, as a string that differs whenever it
 *  does — what a poller compares instead of a file's stat. Null: no such run
 *  (or, for a file, gone for a moment — read to find out). */
export function runStamp(tenant: string, workspace: string, runId: string): string | null {
  const port = records(tenant, workspace);
  if (port) {
    const at = port.runStamp(tenant, workspace, runId);
    return at === null ? null : String(at);
  }
  try {
    return fileStamp(fs.statSync(runFilePath(tenant, workspace, runId)));
  } catch {
    return null;
  }
}

/** When a run's record was last written (epoch ms), or null when there is none. */
export function runUpdatedMs(tenant: string, workspace: string, runId: string): number | null {
  const port = records(tenant, workspace);
  if (port) {
    const us = port.runStamp(tenant, workspace, runId);
    return us === null ? null : us / 1000;
  }
  try {
    return fs.statSync(runFilePath(tenant, workspace, runId)).mtimeMs;
  } catch {
    return null;
  }
}

/** A run's record as the JSON text a stream sends, or null when there is none. */
export function readRunText(tenant: string, workspace: string, runId: string): string | null {
  if (records(tenant, workspace)) {
    const run = readRun(tenant, workspace, runId);
    return run ? JSON.stringify(run, null, 2) : null;
  }
  try {
    return fs.readFileSync(runFilePath(tenant, workspace, runId), "utf8");
  } catch {
    return null;
  }
}

/** Runs of one workspace that started at or after `sinceMs`, whole, newest
 *  first. Off the records where there are any; the files otherwise read only
 *  the names that say when they began. */
export function runsStartedSince(tenant: string, workspace: string, sinceMs: number): RunRecord[] {
  const port = records(tenant, workspace);
  if (port) return port.runsSince(tenant, workspace, sinceMs);
  const dir = path.join(workspaceDir(tenant, workspace), "runs");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: RunRecord[] = [];
  for (const f of names) {
    if (!f.endsWith(".json") || f.startsWith(".")) continue;
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RunRecord;
      if (Date.parse(run.startedAt) >= sinceMs) out.push(run);
    } catch {
      // mid-write or foreign: not a run
    }
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * The workspace's live runs — queued, running, or parked at a gate — read
 * whole, newest first. Off the run index: only the live records are opened,
 * where listRuns parses every record the workspace ever kept. What the
 * periodic sweeps want (reconcile, the watchdog), and on a box that keeps
 * ninety days of runs that is a handful of files instead of thousands.
 */
/** liveRuns without holding the event loop (see readRunAsync). */
export async function liveRunsAsync(tenant: string, workspace: string): Promise<RunRecord[]> {
  const port = records(tenant, workspace);
  return port?.async ? port.async.runLive(tenant, workspace) : liveRuns(tenant, workspace);
}

export function liveRuns(tenant: string, workspace: string): RunRecord[] {
  const port = records(tenant, workspace);
  if (port) return port.runLive(tenant, workspace);
  const out: RunRecord[] = [];
  for (const s of listRunSummaries(tenant, workspace)) {
    if (!LIVE_STATUSES.has(s.status)) continue;
    const run = readRun(tenant, workspace, s.id);
    if (run) out.push(run);
  }
  return out;
}

// Every run in an account, each tagged with the workspace it belongs to —
// the observability surface.
export interface RunWithWorkspace extends RunRecord {
  workspace: string;
}

/**
 * Every run in the account, newest first, off the per-workspace index.
 *
 * A finished run comes back as the index knows it: id, flow, status,
 * summary, times, and each step's agent, group, status, cost, tokens,
 * seconds, skip reason and last error — with `instruction` empty, `events`
 * holding only that error, and `result` null. That is what every list and
 * every rollup reads (runCost, runFailure, runDurationSecs, the usage
 * window, the graph's stats). A run that is still live — queued, running,
 * or parked at a gate — is read whole, because the gate's question and its
 * events are what the approvals list shows. Anything wanting a finished
 * run's reply or trace opens it with readRun.
 *
 * This used to parse every run file of every workspace on every call, and
 * the dashboard calls it every twenty seconds per open tab.
 */
export function listAllRuns(tenant: string): RunWithWorkspace[] {
  return listWorkspaces(tenant)
    .flatMap((p) =>
      listRunSummaries(tenant, p.name).map((s) => {
        const whole = LIVE_STATUSES.has(s.status) ? readRun(tenant, p.name, s.id) : null;
        return { ...(whole ?? runFromSummary(s)), workspace: p.name };
      }),
    )
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// ------------------------------------------------------------ the run index
//
// runs/.index.json: one row per run with what a list needs — never a reply,
// never a trace — kept up to date by writeRun and deleteRun, and repaired
// from the directory by any reader that finds it missing or stale. Stale is
// decided per file: a row remembers the mtime of the record it was made
// from, and a record whose mtime moved (another process wrote it, a copy
// restored it) is re-read on its own. So the index is never trusted over the
// directory, and never costs more than the files that actually changed.
//
// Writers of one run are one process; two processes writing different runs
// of a workspace can each save a copy that lacks the other's newest row,
// and the next reader mends it by mtime. No lock beyond the atomic rename.

/** What a list knows about one step. */
export interface RunSummaryStep {
  agent: string;
  group: number;
  status: StepRecord["status"];
  costUsd: number | null;
  /** Some of costUsd is an estimate (StepRecord.costEstimated). Absent on rows written before 24 Dec 2026. */
  costEstimated?: true;
  tokens?: TokenUsage | null;
  computeSecs?: number | null;
  skipReason?: string;
  /** The last error event, for a failed step — what runFailure reads. */
  error?: string;
  /** For a failed step: the figures and refused sites runFailure's message
   *  names (failure.ts). Absent before 5 Nov 2026. */
  failureFacts?: FailureFacts;
  item?: string;
  waitFor?: "event";
  ask?: string;
  /** It asks for a second person's approval (`!`, `approve: true`). Absent on rows written before 25 Dec 2026. */
  approve?: boolean;
  /** The step's instruction, kept for a parked step so the approvals banner can show the question without the record. */
  instruction?: string;
  /** When a parked step last spoke — the moment the banner sorts by. */
  waitingSince?: string;
  /** FOL-669: the run's budget is what holds it (StepRecord.budgetGate). */
  budgetGate?: BudgetGate;
  /** FOL-793: the approval gate it waits at, or last waited at (StepRecord.gate). */
  gate?: StepGate;
  /** For search (FOL-72 step 9): the tools it called, how many of its calls
   *  errored, and its model. Absent on rows written before 19 Oct 2026. */
  tools?: string[];
  toolErrors?: number;
  model?: string;
  startedAt?: string;
  finishedAt?: string;
}

/** What a list knows about one run. */
export interface RunSummary {
  flowIdentity?: string;
  id: string;
  flow: string;
  status: RunRecord["status"];
  summary: string | null;
  startedAt: string;
  finishedAt: string | null;
  stopRequested?: boolean;
  /** Who stopped it (FOL-740): a person, or the run length limit. */
  stoppedBy?: string;
  test?: boolean;
  budgetUsd?: number | null;
  tags?: string[];
  startedBy?: string | null;
  parkedAt?: string | null;
  /** The revision it ran (RunRecord.revision), for issues' "since". */
  revision?: string | null;
  /** A step is parked for a person — what the approvals banner counts. */
  awaitingApproval: boolean;
  /** RunRecord.trigger and .a2a: an outside agent started it. */
  trigger?: "a2a";
  a2a?: { task: string; key: string };
  /** RunRecord.request (FOL-482). */
  request?: string;
  /** RunRecord.context: the conversation it belongs to (FOL-162). */
  context?: RunContext;
  /** The run is a conversation checkpoint a later turn starts from: a
   *  compaction run that completed, was not stopped, and whose compaction step
   *  completed with a summary (isCheckpointRun). Set when the run is
   *  summarised, so a lookup can find it without reading records. */
  checkpoint?: true;
  /** RunRecord.customer (FOL-168). */
  customer?: string;
  billingOrigin?: string;
  /** RunRecord.allowedHosts (FOL-695). */
  allowedHosts?: string[];
  steps: RunSummaryStep[];
}

interface RunIndexRow extends RunSummary {
  /** mtime of the record this row was made from; a moved mtime means re-read. */
  mtimeMs: number;
  /** mtime, inode and size together (fileStamp) — what freshness is decided
   *  on now. A row from before it has none and is re-read once. */
  stamp?: string;
}

/**
 * Which version of a file this is. mtime alone missed a rewrite inside one
 * mtime tick (coarse on some NFS servers), leaving a stale row that the
 * sweeps act on; every write here is a rename to a new file, so the inode
 * moves on each write whatever the clock says, and the size usually does.
 */
const fileStamp = (st: fs.Stats) => `${st.mtimeMs}:${st.ino}:${st.size}`;
interface RunIndex {
  /** 2 since FOL-657: failure facts and errors are the last try's. An index
   *  of another version is rebuilt from the records. */
  v: 2;
  runs: Record<string, RunIndexRow>;
}

const RUN_INDEX = ".index.json";
const LIVE_STATUSES = new Set<RunRecord["status"]>(["queued", "running", "awaiting-approval"]);

/** One run's row. */
/** The step a compaction run's checkpoint is: the one that was given the
 *  conversation (the agent run's only step), when it completed. */
export function compactionStepOf(r: RunRecord): StepRecord | null {
  const s = r.steps.find((x) => x.conversationTurn) ?? r.steps[0];
  return s && s.status === "completed" && !s.subagentOf ? s : null;
}

/** A finished, successful, not-stopped compaction run whose step completed and said something. */
export function isCheckpointRun(r: RunRecord): boolean {
  return r.context?.compaction === true && r.status === "completed" && r.stopRequested !== true && (compactionStepOf(r)?.result ?? "").trim() !== "" && compactionStepOf(r)?.history?.historyOk === true;
}

export function summarizeRun(run: RunRecord): RunSummary {
  return {
    id: run.id,
    flow: run.flow,
    ...(run.flowIdentity ? {flowIdentity: run.flowIdentity} : {}),
    status: run.status,
    summary: run.summary ?? null,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt ?? null,
    ...(run.stopRequested ? { stopRequested: true } : {}),
    ...(run.stoppedBy ? { stoppedBy: run.stoppedBy } : {}),
    ...(run.test ? { test: true } : {}),
    ...(run.budgetUsd !== undefined ? { budgetUsd: run.budgetUsd } : {}),
    ...(run.tags?.length ? { tags: run.tags } : {}),
    ...(run.startedBy ? { startedBy: run.startedBy } : {}),
    ...(run.parkedAt ? { parkedAt: run.parkedAt } : {}),
    ...(run.revision ? { revision: run.revision } : {}),
    ...(run.trigger ? { trigger: run.trigger } : {}),
    ...(run.a2a ? { a2a: run.a2a } : {}),
    ...(run.request ? { request: run.request } : {}),
    ...(run.context ? { context: run.context } : {}),
    ...(isCheckpointRun(run) ? { checkpoint: true as const } : {}),
    ...(run.customer ? { customer: run.customer } : {}),
    ...(run.billingOrigin ? { billingOrigin: run.billingOrigin } : {}),
    ...(run.allowedHosts ? { allowedHosts: run.allowedHosts } : {}),
    // A budget gate (FOL-669) is a person's question whatever else the step says.
    awaitingApproval: run.steps.some((s) => s.status === "awaiting-approval" && (s.waitFor !== "event" || (!!s.budgetGate && !s.budgetGate.answeredAt) || hookGateOpen(s))),
    steps: run.steps.map((s) => {
      // A failed step's last error — and, on a run that failed between
      // groups, the budget's error the runner wrote onto the step before
      // (runFailure reads it from there; FOL-124, Codex review).
      const last = s.events.filter((e) => e.type === "error").at(-1)?.text;
      // A failed step's: its last try's own error (FOL-657), as stepFailure reads it.
      const error = s.status === "failed" ? lastTryError(s) : run.status === "failed" && last !== undefined && /^over budget/.test(last) ? last : undefined;
      const scopedFacts = s.status === "failed" ? failureFactsOf(lastTryScope(s)) : undefined;
      // Cut at 500 below: the whole error is explained now, and kept with the facts.
      const failureFacts = s.status === "failed" && error && error.length > 500 ? { ...scopedFacts, explained: explainFailure(error, lastTryScope(s)) } : scopedFacts;
      return {
        agent: s.agent,
        group: s.group,
        status: s.status,
        costUsd: s.costUsd,
        ...(s.costEstimated ? { costEstimated: true as const } : {}),
        ...(s.tokens !== undefined ? { tokens: s.tokens } : {}),
        ...(s.computeSecs !== undefined ? { computeSecs: s.computeSecs } : {}),
        ...(s.skipReason ? { skipReason: s.skipReason } : {}),
        ...(error ? { error: error.slice(0, 500) } : {}),
        ...(failureFacts ? { failureFacts } : {}),
        ...(s.item ? { item: s.item } : {}),
        ...(s.waitFor ? { waitFor: s.waitFor } : {}),
        ...(s.ask ? { ask: s.ask } : {}),
        ...(s.approve ? { approve: true as const } : {}),
        ...(s.budgetGate ? { budgetGate: s.budgetGate } : {}),
        ...(s.gate ? { gate: s.gate } : {}),
        ...(s.status === "awaiting-approval" ? { instruction: s.instruction, waitingSince: hookGateOpen(s) ? s.gate!.openedAt : s.events.at(-1)?.t ?? run.startedAt } : {}),
        ...(s.startedAt ? { startedAt: s.startedAt } : {}),
        ...(s.finishedAt ? { finishedAt: s.finishedAt } : {}),
        ...searchFacts(s),
      };
    }),
  };
}

/** What a step's row carries for search: the tools it called (once each),
 *  how many tool calls errored, and its model. */
function searchFacts(s: StepRecord): { tools?: string[]; toolErrors?: number; model?: string } {
  const tools = new Set<string>();
  let errors = 0;
  const ranOn = [...new Set((s.tries ?? []).map((t) => t.model).filter((m): m is string => !!m))];
  for (const e of s.events) {
    if (e.type !== "tool") continue;
    if (e.ms == null) tools.add(e.text);
    else if (e.err) errors++;
  }
  return {
    ...(tools.size ? { tools: [...tools].slice(0, 40) } : {}),
    ...(errors ? { toolErrors: errors } : {}),
    ...(s.model ? { model: s.model } : {}),
    // Every model its attempts ran on, when more than the one it names (FOL-661), so a filter finds the run by any.
    ...(ranOn.length > 1 || (ranOn.length === 1 && ranOn[0] !== s.model) ? { ranModels: ranOn } : {}),
  };
}

/** A RunRecord with the shape a list reads and nothing else — see listAllRuns. */
export function runFromSummary(s: RunSummary): RunRecord {
  const { awaitingApproval: _awaiting, checkpoint: _checkpoint, ...run } = s;
  return {
    ...run,
    steps: s.steps.map((st) => {
      const { error, ...rest } = st;
      return {
        ...rest,
        instruction: "",
        optional: false,
        events: error ? [{ t: st.finishedAt ?? s.finishedAt ?? s.startedAt, type: "error" as const, text: error }] : [],
        result: null,
      };
    }),
  };
}

const runIndexCache = new Map<string, { index: RunIndex; stamp: string }>();

function readRunIndex(dir: string): RunIndex | null {
  const file = path.join(dir, RUN_INDEX);
  let stamp: string;
  try {
    stamp = fileStamp(fs.statSync(file));
  } catch {
    runIndexCache.delete(dir);
    return null;
  }
  const cached = runIndexCache.get(dir);
  if (cached && cached.stamp === stamp) return cached.index;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as RunIndex;
    if (parsed?.v !== 2 || typeof parsed.runs !== "object" || !parsed.runs) return null;
    runIndexCache.set(dir, { index: parsed, stamp });
    return parsed;
  } catch {
    return null;
  }
}

function writeRunIndex(dir: string, index: RunIndex) {
  const file = path.join(dir, RUN_INDEX);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(index));
  fs.renameSync(tmp, file);
  try {
    runIndexCache.set(dir, { index, stamp: fileStamp(fs.statSync(file)) });
  } catch {
    runIndexCache.delete(dir);
  }
}

const sameRow = (a: RunIndexRow | undefined, b: RunSummary) => {
  if (!a) return false;
  const { mtimeMs: _m, stamp: _s, ...row } = a;
  return JSON.stringify(row) === JSON.stringify(b);
};

/** writeRun just saved `run` at `file`: bring its row up to date. The file
 *  is rewritten only when the row's content moved — a live step appends an
 *  event several times a second, and the row does not change for that;
 *  the mtime it remembers goes stale instead, and a reader re-reads that
 *  one record, which is the cheap and correct thing. */
function noteRunWritten(dir: string, run: RunRecord, file: string) {
  try {
    const index = readRunIndex(dir);
    if (!index) return; // no index yet — the first reader builds it whole
    const row = summarizeRun(run);
    if (sameRow(index.runs[run.id], row)) return;
    const st = fs.statSync(file);
    index.runs[run.id] = { ...row, mtimeMs: st.mtimeMs, stamp: fileStamp(st) };
    writeRunIndex(dir, index);
  } catch {
    // the index is a cache; the record is the truth and it is already on disk
  }
}

/** File installs: request ids whose run was made and then deleted, one small
 *  file each under runs/.deleted-requests/ (named by the id's hash), kept for
 *  REQUEST_TOMBSTONE_MS and at most REQUEST_TOMBSTONE_MAX. One file per id,
 *  so two deletions at once never write over each other's note, and an id is
 *  never an object key (FOL-729, Codex r1). A database install keeps the same
 *  answer in run_requests. */
const REQUEST_TOMBSTONES = ".deleted-requests";
const REQUEST_TOMBSTONE_MS = 30 * 86400_000;
const REQUEST_TOMBSTONE_MAX = 10_000;
const REQUEST_TOMBSTONE_PRUNE_MS = 3600_000;
const tombstonesPruned = new Map<string, number>();
interface RequestTombstone { request: string; runId: string; at: number }

const tombstoneFile = (dir: string, request: string) =>
  path.join(dir, REQUEST_TOMBSTONES, `${createHash("sha256").update(request).digest("hex").slice(0, 40)}.json`);

function noteRequestDeleted(dir: string, request: string, runId: string): void {
  // Written before the record goes: a delete whose note failed leaves the run, and is tried again.
  const now = Date.now();
  const file = tombstoneFile(dir, request);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ request, runId, at: now } satisfies RequestTombstone));
  fs.renameSync(tmp, file);
  if (now - (tombstonesPruned.get(dir) ?? 0) > REQUEST_TOMBSTONE_PRUNE_MS) {
    tombstonesPruned.set(dir, now);
    quietly(() => pruneRequestTombstones(path.dirname(file), now), undefined);
  }
}

/** Notes past their 30 days go, and past the cap the oldest go. */
function pruneRequestTombstones(folder: string, now: number): void {
  const notes: { file: string; at: number }[] = [];
  for (const name of fs.readdirSync(folder)) {
    const file = path.join(folder, name);
    try {
      const at = fs.statSync(file).mtimeMs;
      // A temporary file is another writer's until it is old: only a crash leaves one.
      if (name.endsWith(".tmp")) {
        if (now - at > REQUEST_TOMBSTONE_PRUNE_MS) fs.rmSync(file, { force: true });
      } else if (now - at >= REQUEST_TOMBSTONE_MS) fs.rmSync(file, { force: true });
      else notes.push({ file, at });
    } catch {
      /* gone meanwhile */
    }
  }
  if (notes.length <= REQUEST_TOMBSTONE_MAX) return;
  notes.sort((a, b) => a.at - b.at);
  for (const n of notes.slice(0, notes.length - REQUEST_TOMBSTONE_MAX)) fs.rmSync(n.file, { force: true });
}

/** File installs: the run a request id made before it was deleted, or null
 *  (none, or longer ago than 30 days). Throws when the note cannot be read. */
export function deletedRequestRun(tenant: string, workspace: string, request: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(tombstoneFile(path.join(workspaceDir(tenant, workspace), "runs"), request), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw err;
  }
  const t = JSON.parse(text) as Partial<RequestTombstone>;
  return t.request === request && typeof t.runId === "string" && typeof t.at === "number" && Date.now() - t.at < REQUEST_TOMBSTONE_MS ? t.runId : null;
}

function noteRunDeleted(dir: string, runId: string) {
  try {
    const index = readRunIndex(dir);
    if (!index || !(runId in index.runs)) return;
    delete index.runs[runId];
    writeRunIndex(dir, index);
  } catch {
    // ditto
  }
}

/**
 * The workspace's runs as the index knows them, newest first — the call a
 * list makes. Reconciled against the directory on every read: rows for
 * records that are gone are dropped, records with no row or a moved mtime
 * are re-read, and the index is rewritten if anything changed. A missing
 * or unreadable index is a full scan that leaves one behind.
 */
/** listRunSummaries without holding the event loop (see readRunAsync). */
export async function listRunSummariesAsync(tenant: string, workspace: string): Promise<RunSummary[]> {
  const port = records(tenant, workspace);
  return port?.async ? port.async.runSummaries(tenant, workspace) : listRunSummaries(tenant, workspace);
}

export function listRunSummaries(tenant: string, workspace: string): RunSummary[] {
  const port = records(tenant, workspace);
  if (port) return port.runSummaries(tenant, workspace);
  const dir = path.join(workspaceDir(tenant, workspace), "runs");
  if (!fs.existsSync(dir)) return [];
  const index: RunIndex = readRunIndex(dir) ?? { v: 2, runs: {} };
  const present = new Set<string>();
  let changed = false;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json") || f.startsWith(".")) continue;
    const id = f.slice(0, -".json".length);
    present.add(id);
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(path.join(dir, f));
    } catch {
      st = undefined; // pruned between the listing and the stat
    }
    if (!st) continue;
    const stamp = fileStamp(st);
    const row = index.runs[id];
    if (row && row.stamp === stamp) continue;
    let text: string | undefined;
    try {
      text = fs.readFileSync(path.join(dir, f), "utf8");
    } catch {
      // unreadable: leave whatever row it had
    }
    if (text === undefined) continue;
    try {
      const run = JSON.parse(text) as RunRecord;
      index.runs[id] = { ...summarizeRun(run), mtimeMs: st.mtimeMs, stamp };
      changed = true;
    } catch {
      // a torn or foreign file is not a run; leave whatever row it had
    }
  }
  for (const id of Object.keys(index.runs)) {
    if (present.has(id)) continue;
    delete index.runs[id];
    changed = true;
  }
  if (changed) {
    try {
      writeRunIndex(dir, index);
    } catch {
      // a read-only or racing directory still gets its answer
    }
  }
  return Object.values(index.runs)
    .map(({ mtimeMs: _m, stamp: _s, ...row }) => row)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Every workspace's runs as summaries, tagged with the workspace. */
export function listAllRunSummaries(tenant: string): (RunSummary & { workspace: string })[] {
  return listWorkspaces(tenant)
    .flatMap((p) => listRunSummaries(tenant, p.name).map((s) => ({ ...s, workspace: p.name })))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Who stopped a run, for a trail line: "a person" unless stopRun was told
 *  otherwise (RunRecord.stoppedBy). */
export function stoppedByText(run: Pick<RunRecord, "stoppedBy"> | null | undefined): string {
  const by = run?.stoppedBy?.trim();
  return by ? by : "a person";
}

/**
 * The status a person should see. "failed" and "someone stopped it" are
 * different facts — the record keeps them apart (stopRequested), and the
 * display must too: a run a person chose to end is not a run that broke,
 * and showing it red teaches people that stopping things is dangerous.
 */
export function runDisplayStatus(run: Pick<RunRecord, "status" | "stopRequested">): string {
  return run.status === "failed" && run.stopRequested ? "stopped" : run.status;
}

/** A run's token cost at the models' list prices: its steps' costUsd, summed.
 *  The one figure the run's answer, its wait verdict and the runs list all
 *  give as costUsd (a run summary's steps carry it too). Not the bill. */
export function runCost(run: { steps: readonly { costUsd?: number | null }[] }): number {
  return run.steps.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
}

/** Whether a step's tokens are the platform's to bill: it ran on the
 *  platform's own model credential, not the account's key ("provider: …" —
 *  a provider: block, or Settings → Models), which the provider bills. The
 *  meter, the Usage page and the ledger split all ask this one question, so
 *  what a page shows is what was charged. */
export function stepBillsTokens(s: Pick<StepRecord, "credential" | "supply" | "meteredAtDoor">): boolean {
  if (s.meteredAtDoor) return false;
  if (s.supply) return supplyBillsTokens(s.supply);
  return !(s.credential ?? "").startsWith("provider:");
}

export type StepSupply = "own" | "operator" | "foldrun";

/** Only the operator's credential is billed from what a step reports. The
 *  account's own key is its provider's to bill; foldrun's models are billed
 *  per call by the gateway, so billing the step too would charge twice. */
export const supplyBillsTokens = (supply: StepSupply) => supply === "operator";

/** The step's tokens the platform bills, attempt by attempt where the
 *  attempts say whose key they ran on. */
export function billedTokenCost(s: { credential?: string; supply?: StepSupply; meteredAtDoor?: boolean; costUsd?: number | null; tries?: StepAttempt[] }): number {
  const rows = s.tries ?? [];
  const tries = rows.filter(chargeTry);
  if (tries.length !== rows.length && !rows.some(t => t.supply))
    return stepBillsTokens(s) ? sumAttempts(tries).costUsd ?? 0 : 0;
  if (!rows.some((t) => t.supply)) return stepBillsTokens(s) ? s.costUsd ?? 0 : 0;
  // A row from before supply was recorded uses the step credential.
  const legacy = !(s.credential ?? "").startsWith("provider:");
  return tries.reduce((n, t) => n + (!t.meteredAtDoor && (t.supply ? supplyBillsTokens(t.supply) : legacy) ? t.costUsd ?? 0 : 0), 0);
}

/**
 * What a finished run consumed, in the units the format itself has — the
 * shape ledger.ts prices. Structural, not an import, because ledger.ts
 * imports this module and money must not depend on a cycle.
 *
 * Only steps that actually ran count. A pending step never happened, a
 * skipped one was skipped by the flow's own `when`, and an `expanded`
 * fan-out template is a row in the trace rather than work — billing any of
 * them would charge for steps the customer can see never executed, which is
 * the fastest way to lose an argument about an invoice.
 *
 * Tokens count only for steps that ran on the platform's own model
 * credential. A step on the account's own key (`credential` "provider: …" —
 * a provider: block, or Settings → Models) was paid for at the provider, and
 * billing it again here charged a BYOK customer twice. And a carried step's
 * tokens were billed where it ran, like its compute.
 */
/** A step as the run's meters read it (FOL-713 B3b-4): an attempt whose goes
 *  are saved but not yet rows (its worker died before writing them, and the
 *  run was ended without it) is metered by them — its rows so far plus those
 *  goes, never by figures they replace. Any other step as it is. */
/** A gateway admission has a step meter but no go id. Shared boundaries are ambiguous. */
export function unchargedTry(run: RunRecord, call: { runId: string | null; meter?: string | null; createdAt?: string }): StepAttempt | undefined {
  if (call.runId !== run.id || !call.meter || !call.createdAt) return;
  const steps = run.steps.filter(s => s.meterId === call.meter);
  const step = steps[0];
  if (steps.length !== 1 || step.reusedFrom) return;
  const at = Date.parse(call.createdAt);
  const rows = executionTries(step).filter(t => !step.carriedFrom ||
    (step.executionRun === run.id && !!t.execution && (step.executionsHere ?? [step.executionId]).includes(t.execution)));
  const matches = rows.filter(t => {
    const start = Date.parse(t.startedAt), end = Date.parse(t.finishedAt);
    return !(start <= end) || (start <= at && at <= end);
  });
  const t = matches[0];
  if (matches.length === 1 && !chargeTry(t) && Date.parse(t.startedAt) <= at && at <= Date.parse(t.finishedAt)) return t;
}

function chargeTry(t: StepAttempt): boolean {
  return !t.ours || (t.status !== "failed" && t.status !== "lost");
}

function meteredStep(step: StepRecord, runId: string | undefined): StepRecord {
  const s = ownStep(step, runId);
  const rows = s.tries ?? [];
  const omitted = rows.filter(t => !chargeTry(t));
  if (!omitted.length) return s;
  const tries = rows.filter(chargeTry);
  const bytes = (key: "rxBytes" | "txBytes") => Math.max(0,
    (s.traffic?.[key] ?? 0) - omitted.reduce((n, t) => n + (t[key] ?? 0), 0));
  return {
    ...s, tries, ...sumAttempts(tries),
    status: tries.length ? s.status : "skipped",
    actual: chargeTry(rows.at(-1)!) ? s.actual : null,
    traffic: !tries.length ? null : s.traffic ? { rxBytes: bytes("rxBytes"), txBytes: bytes("txBytes") } : s.traffic,
  };
}

function ownStep(s: StepRecord, runId: string | undefined): StepRecord {
  const started = (s.goes ?? []).some((g) => !g.open || !!g.rentFrom);
  // A step that ran (its rows say so) is metered whatever its status now: a
  // loop's later cycle may skip it, or leave it pending (Codex on B3b-4a, r8).
  if (!started && !s.carriedFrom) return s.status === "completed" || s.status === "failed" || !(s.tries ?? []).length ? s : { ...s, status: "failed" };
  // This run's own executions only: a carried step's source rows and goes
  // are its source run's. One that ran again here (a loop rewound it) is
  // this run's work by those rows, folded or still saved as goes — the same
  // either way (Codex on B3b-4a, r7). One untouched here ran elsewhere.
  const here = s.executionRun === runId ? (s.executionsHere ?? (s.executionId ? [s.executionId] : [])) : [];
  const tries = executionTries(s).filter((t) => !s.carriedFrom || (!!t.execution && here.includes(t.execution)));
  if (s.carriedFrom && !tries.length) return { ...s, status: "skipped" };
  if (!s.carriedFrom && !here.length) return s;
  const t = sumAttempts(tries);
  return {
    ...s,
    tries,
    costUsd: t.costUsd,
    tokens: t.tokens,
    computeSecs: t.computeSecs,
    goes: null,
    podLostTry: null,
    carriedFrom: undefined,
    // A step that ran these, whatever its status now (a loop rewound it, a
    // stop skipped it while it waited for room), ran.
    ...(s.status === "completed" || s.status === "failed" ? {} : { status: "failed" as const }),
  };
}

/** A run's steps as its meters and their attribution read them (FOL-713
 *  B3b-4): each step with saved goes its worker never wrote as rows is
 *  read with them (meteredStep). */
export function meteredSteps(run: Pick<RunRecord, "id" | "steps">): StepRecord[] {
  return run.steps.map((s) => meteredStep(s, run.id));
}

export function runMeter(run: RunRecord): {
  tokenCostUsd: number;
  steps: number;
  computeSecs: number;
  /** The subset of computeSecs held at the small reservation. Steps from
   *  before sizes existed count as large — they held the large limits. */
  smallSecs: number;
  netBytes: number;
  /** netBytes by direction (3 Dec 2026): in is what the sandbox received,
   *  out what it sent — priced apart (pricing.traffic_in/out_usd_per_gb). */
  netInBytes: number;
  netOutBytes: number;
} {
  let steps = 0;
  let computeSecs = 0;
  let smallSecs = 0;
  let netInBytes = 0;
  let netOutBytes = 0;
  let tokenCostUsd = 0;
  for (const s of meteredSteps(run)) {
    // Bytes moved are moved, whatever the step's status now (a loop rewound
    // it to pending, a budget then skipped it) and carried or not: a step
    // carried into a re-run holds null, and any it ran again here (Codex).
    if (s.traffic) {
      netInBytes += s.traffic.rxBytes;
      netOutBytes += s.traffic.txBytes;
    }
    if (s.status !== "completed" && s.status !== "failed") continue;
    // A carried step ran — and was billed — in the run it was carried from.
    if (s.carriedFrom || s.reusedFrom) continue;
    steps += 1;
    tokenCostUsd += billedTokenCost(s);
    const secs = s.computeSecs ?? 0;
    computeSecs += secs;
    if (s.size === "small") smallSecs += secs;
    // A record from before 3 Dec 2026: its last sandbox's.
    if (s.traffic === undefined) {
      netInBytes += s.actual?.rxBytes ?? 0;
      netOutBytes += s.actual?.txBytes ?? 0;
    }
  }
  return { tokenCostUsd, steps, computeSecs, smallSecs, netBytes: netInBytes + netOutBytes, netInBytes, netOutBytes };
}

/**
 * The compute meter for hold+work pricing: core-seconds and GiB-seconds
 * actually reserved (from each step's own recorded reservation), and CPU
 * seconds actually burned (from the sandbox's cgroup, where readable).
 * Steps with no recorded reservation contribute plain seconds only — the
 * flat-rate fallback prices those.
 */
export function runComputeMeter(run: RunRecord): {
  coreSecs: number;
  gibSecs: number;
  /** GiB of disk allowed × seconds (27 Oct 2026): the third hold. */
  diskGibSecs: number;
  busyCpuSecs: number;
  flatSecs: number;
} {
  let coreSecs = 0, gibSecs = 0, diskGibSecs = 0, busyCpuSecs = 0, flatSecs = 0;
  for (const s of meteredSteps(run)) {
    if (s.status !== "completed" && s.status !== "failed") continue;
    if (s.carriedFrom || s.reusedFrom) continue;
    const secs = s.computeSecs ?? 0;
    if (secs <= 0) continue;
    busyCpuSecs += s.actual?.busyCpuSecs ?? 0;
    // Rows that each say the size their go held (a billed execution's, FOL-713
    // B3b-4): each at its own — a go re-attached after the size settings
    // changed held what it started with, whatever the step says now.
    // A row from before the field (no size of its own) at the step's, as before.
    const tries = s.tries ?? [];
    const rowSecs = tries.reduce((n, t) => n + Math.max(0, t.computeSecs ?? 0), 0);
    if (tries.some((t) => (t.computeSecs ?? 0) > 0 && t.reserved) && Math.abs(rowSecs - secs) < 1e-6) {
      for (const t of tries) {
        const ts = t.computeSecs ?? 0;
        const r = t.reserved ?? s.reserved;
        if (ts <= 0) continue;
        if (!r) {
          flatSecs += ts;
          continue;
        }
        coreSecs += ts * r.cpus;
        gibSecs += ts * r.memGiB;
        diskGibSecs += ts * (r.diskGiB ?? 0);
      }
      continue;
    }
    if (s.reserved) {
      coreSecs += secs * s.reserved.cpus;
      gibSecs += secs * s.reserved.memGiB;
      diskGibSecs += secs * (s.reserved.diskGiB ?? 0);
    } else {
      flatSecs += secs;
    }
  }
  return { coreSecs, gibSecs, diskGibSecs, busyCpuSecs, flatSecs };
}

/** The meter a run's own ledger line is priced on (FOL-660): the run meter
 *  and the hold+work compute meter together. Settlement charges it, and the
 *  run's estimate prices the same one, so the two never count different
 *  things. Model calls metered at foldrun's door are not in it (their rows
 *  are billed apart); tokens of an attempt on the operator's key that the
 *  door did not meter are. */
export function runListMeter(run: RunRecord): ReturnType<typeof runMeter> & { compute: ReturnType<typeof runComputeMeter> } {
  return { ...runMeter(run), compute: runComputeMeter(run) };
}

/**
 * One step execution's meter (FOL-713 B3b), in runListMeter's shape: the
 * try rows tagged with it, each billed by its own supply, size and
 * traffic, as the run meter bills an attempt. A delegated child's tries
 * carry its parent's execution, so they count here too. `execution`
 * undefined: the rows tagged with none (from before the field), billed at
 * their step's figures as runListMeter bills them.
 */
export function executionMeter(run: RunRecord, execution: string | undefined): ReturnType<typeof runListMeter> {
  let steps = 0, computeSecs = 0, smallSecs = 0, netInBytes = 0, netOutBytes = 0, tokenCostUsd = 0;
  let coreSecs = 0, gibSecs = 0, diskGibSecs = 0, flatSecs = 0, busyCpuSecs = 0;
  for (const s of run.steps) {
    // Carried or reused: its rows are another run's. A carried step that
    // ran again here (a rewind) has its new rows under this run's ids.
    if ((s.carriedFrom || s.reusedFrom) && execution === undefined) continue;
    // A carried step's source rows name its source run's executions.
    const mine = (t: { execution?: string }) => !s.carriedFrom || (s.executionRun === run.id && !!t.execution && (s.executionsHere ?? [s.executionId]).includes(t.execution));
    const tries = executionTries(s).filter((t) => t.execution === execution && mine(t) && chargeTry(t));
    if (execution === undefined && !s.tries?.some((t) => t.execution !== undefined)) {
      // A step none of whose rows is tagged (from before the field): its
      // own figures, exactly as runListMeter bills it (Codex on B3b-1).
      const one = runListMeter({ ...run, steps: [s] });
      steps += one.steps;
      tokenCostUsd += one.tokenCostUsd;
      computeSecs += one.computeSecs;
      smallSecs += one.smallSecs;
      netInBytes += one.netInBytes;
      netOutBytes += one.netOutBytes;
      coreSecs += one.compute.coreSecs;
      gibSecs += one.compute.gibSecs;
      diskGibSecs += one.compute.diskGibSecs;
      flatSecs += one.compute.flatSecs;
      busyCpuSecs += one.compute.busyCpuSecs;
      continue;
    }
    if (execution === undefined) {
      // Untagged: the step's bytes no tagged try accounts for (a row from
      // before the field kept its traffic on the step only).
      const all = s.traffic ?? (s.actual ? { rxBytes: s.actual.rxBytes ?? 0, txBytes: s.actual.txBytes ?? 0 } : null);
      const tagged = (s.tries ?? []).filter((t) => t.execution !== undefined || !chargeTry(t));
      if (all) {
        netInBytes += Math.max(0, all.rxBytes - tagged.reduce((n, t) => n + (t.rxBytes ?? 0), 0));
        netOutBytes += Math.max(0, all.txBytes - tagged.reduce((n, t) => n + (t.txBytes ?? 0), 0));
      }
    }
    if (!tries.length) continue;
    steps += 1;
    tokenCostUsd += billedTokenCost({ ...s, tries, costUsd: tries.reduce((n, t) => n + (t.costUsd ?? 0), 0) });
    for (const t of tries) {
      const secs = t.computeSecs ?? 0;
      computeSecs += secs;
      if (s.size === "small") smallSecs += secs;
      if (execution !== undefined) {
        netInBytes += t.rxBytes ?? 0;
        netOutBytes += t.txBytes ?? 0;
      }
      const r = t.reserved ?? (execution === undefined ? s.reserved : null);
      if (secs > 0) {
        if (r) {
          coreSecs += secs * r.cpus;
          gibSecs += secs * r.memGiB;
          diskGibSecs += secs * (r.diskGiB ?? 0);
        } else flatSecs += secs;
      }
    }
  }
  return {
    tokenCostUsd,
    steps,
    computeSecs,
    smallSecs,
    netBytes: netInBytes + netOutBytes,
    netInBytes,
    netOutBytes,
    compute: { coreSecs, gibSecs, diskGibSecs, busyCpuSecs, flatSecs },
  };
}

/** The executions a run's tries name, in the order they first ran. */
/**
 * A step's try rows for billing (FOL-713 B3b): its rows, and a lost slim go
 * not yet written as one (`podLostTry` waits for the full go's row) — what
 * it spent is spent already, so funding sees it while the full go is asked.
 */
export function executionTries(s: Pick<StepRecord, "tries" | "podLostTry" | "executionId">): StepAttempt[] {
  const tries = s.tries ?? [];
  const out = !s.podLostTry || !s.executionId ? tries : [...tries, { n: tries.length + 1, startedAt: "", ...s.podLostTry, execution: s.podLostTry.execution ?? s.executionId } as StepAttempt];
  // The attempt now running: each go that started is one (B3b-4), its row
  // not yet written — a go still running holds its size and names its key,
  // with no figures yet. A go already a row (a re-attach's) is not twice.
  const written = new Set(out.map((t) => t.go).filter(Boolean));
  // (Read off the record as it is: the parameter's type stays as released.)
  // A go only asked for (no sandbox yet: a worker may die waiting for room)
  // is not one that ran.
  const goes = ((s as { goes?: GoRow[] | null }).goes ?? []).filter((g) => !written.has(g.go) && (!g.open || !!g.rentFrom));
  if (!goes.length) return out;
  return [
    ...out,
    ...goes.map((g, i) => {
      const { open: _open, priceWire: _price, priceAt: _at, rentFrom: _rent, rate: _rate, ...row } = g;
      return { ...row, n: out.length + i + 1, execution: g.execution ?? s.executionId } as StepAttempt;
    }),
  ];
}

export function runExecutions(run: RunRecord): string[] {
  const seen: string[] = [];
  for (const s of run.steps)
    for (const t of s.tries ?? []) if (t.execution && !seen.includes(t.execution) && (!s.carriedFrom || (s.executionRun === run.id && (s.executionsHere ?? [s.executionId]).includes(t.execution)))) seen.push(t.execution);
  return seen;
}

export function runDurationSecs(run: RunRecord): number | null {
  if (!run.finishedAt) return null;
  return (new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()) / 1000;
}

/**
 * Why a failed run failed, said in one line: the failing step and its last
 * error event. The journal has the whole story; a runs *list* needs the
 * sentence — "failed" with no reason makes every diagnosis start by opening
 * the run, and the answer was sitting in the record all along.
 */
export function runFailure(run: RunRecord): RunFailure | null {
  if (run.status !== "failed") return null;
  // A stop at a budget gate (FOL-669) is why the run ended, whatever failed
  // before it (an optional step's failure did not end it).
  if (run.budgetStop) {
    const holder = run.steps.find((s) => s.events.some((e) => e.type === "error" && /^over budget/.test(e.text)));
    const text = holder?.events.filter((e) => e.type === "error" && /^over budget/.test(e.text)).at(-1)?.text ?? `over budget — $${run.budgetStop.spentUsd.toFixed(2)} spent of the run's $${run.budgetStop.ceilingUsd.toFixed(2)} budget; stopped at the budget gate ${run.budgetStop.by}`;
    return { agent: holder?.agent ?? run.steps[0]?.agent ?? "run", reason: text, ...explainFailure(text, null) };
  }
  // Refused funding (FOL-713 B3b) is why it ended, whatever an earlier step did.
  if (run.billingRefused) {
    // The step whose refusal the run carries (two parallel refusals: the last said).
    const holder = (run.billingRefusedBy ? run.steps.find((s) => s.billingRefusedHere && s.agent === run.billingRefusedBy) : undefined) ?? run.steps.find((s) => s.billingRefusedHere) ?? run.steps.find((s) => s.status === "failed");
    const reason = `not started — ${run.billingRefused}`;
    return { agent: holder?.agent ?? run.steps[0]?.agent ?? "run", reason, ...explainFailure(reason, null) };
  }
  // A person's stop is why the run ended (FOL-740), when the step that failed
  // failed of the stop (its sandbox removed): a step that had already failed
  // on its own is still why. The run length limit is not a person.
  if (personStopped(run)) {
    const failed = run.steps.filter((s) => s.status === "failed");
    if (failed.every((s) => stepFailure(s, { stopped: true })?.class === "cancelled")) {
      const reason = `stopped by ${run.stoppedBy ?? "a person"}`;
      const holder = failed[0] ?? run.steps.findLast((s) => s.status === "completed");
      return { agent: holder?.agent ?? run.steps[0]?.agent ?? "run", reason, ...explainFailure(reason, null) };
    }
  }
  // Under a person's stop, the step that failed on its own (not of the stop) is why.
  const stopped = personStopped(run);
  const step = (stopped ? run.steps.find((s) => s.status === "failed" && stepFailure(s, { stopped })?.class !== "cancelled") : undefined) ?? failingStep(run);
  if (!step) {
    // A run can fail with no failed step: a budget hit or a stop between
    // groups writes its error onto the last step that ran (FOL-124).
    if (run.stopRequested) {
      const reason = `stopped by ${run.stoppedBy ?? "a person"}`;
      return { agent: run.steps.findLast((s) => s.status === "completed")?.agent ?? run.steps[0]?.agent ?? "run", reason, ...explainFailure(reason, null) };
    }
    const holder = run.steps.findLast((s) => s.events.some((e) => e.type === "error" && /^over budget/.test(e.text)));
    const text = holder?.events.filter((e) => e.type === "error" && /^over budget/.test(e.text)).at(-1)?.text;
    if (holder && text) return { agent: holder.agent, reason: text, ...explainFailure(text, null) };
    return null;
  }
  // The customer's sentence, its class and its fix (failure.ts, FOL-124),
  // read as the step's own failure is (FOL-657: its last try's events), so
  // the run and its failed step never disagree. A security stop's reason is
  // that sentence too: nothing else is said.
  return { agent: step.agent, ...stepFailure(step, { stopped: personStopped(run) })! };
}

export { stepFailure, attemptFailure, withStepFailures, type StepFailure } from "./failure.ts";

/** Why a failed run failed: the step, its last error, and what that means
 *  for the customer (failure.ts). */
export type RunFailure = { agent: string; reason: string } & FailureExplained;

/**
 * The one-line outcome, pulled out of the reply that already says it.
 *
 * The last step with a result, because that is the one that concluded —
 * a reporter at the end of a flow, or on a failed run whatever got furthest,
 * which is the most informative line available either way.
 *
 * Markdown decoration is stripped rather than rendered: this lands in an
 * email subject and a table cell, where `## ` and `**` are noise. Sibling of
 * runFailure, which puts the reason for a failure on the list for the same
 * reason — the sentence was in the record all along.
 */
export const VERDICTS = ["GOOD", "BAD", "QUIET", "BLOCKED"] as const;
export type Verdict = (typeof VERDICTS)[number];

/**
 * The verdict a headline leads with, or null. Leading, whole-word and
 * upper-case only — "GOOD — 6 links applied", "**BLOCKED**: nothing
 * pushed", "BAD: 3 pages dropped". A summary that merely contains the word
 * ("no BLOCKED items") has no verdict, for the reason markerPresent gives.
 */
export function verdictOf(summary: string | null | undefined): Verdict | null {
  if (!summary) return null;
  const line = summary.replace(/^[\s#>*_`\-]+/, "");
  const m = /^(GOOD|BAD|QUIET|BLOCKED)(?![A-Za-z0-9_])/.exec(line);
  return m ? (m[1] as Verdict) : null;
}

/** A run's verdict: recorded when it finished, else read from its summary,
 *  so runs from before the field existed show one too. */
export function runVerdict(run: Pick<RunRecord, "verdict" | "summary">): Verdict | null {
  return run.verdict !== undefined ? run.verdict : verdictOf(run.summary);
}

export function runSummary(run: RunRecord): string | null {
  for (let i = run.steps.length - 1; i >= 0; i--) {
    // A sandbox: own job is appended after every step of the flow; its reply
    // went to the step that asked, which speaks for the run.
    if (run.steps[i].subagentOf) continue;
    const line = stepHeadline(run.steps[i]);
    if (line) return line;
  }
  return null;
}

/**
 * What one step concluded, in a line.
 *
 * The model's ANSWER first, falling back to the whole reply. `result` is every
 * text block joined, and a model that narrates before calling a tool puts
 * "Now let me read the outputs…" at the top of it — so reading the joined
 * text reported the plan of every step that used a tool, which is most of
 * them. Steps recorded before `conclusion` existed have only `result`, and
 * for those this is exactly what it always was.
 */
export function stepHeadline(step: StepRecord): string | null {
  return headlineOf(step.conclusion) ?? headlineOf(step.result);
}

/**
 * The first line of a reply that a person would recognise as its point.
 *
 * Markdown decoration is stripped rather than skipped, so a reply that opens
 * with `## Done: 4 findings` still has a headline. A line that is only
 * punctuation — a bare `#`, a rule, a row of asterisks — is decoration, and a
 * code fence is the shape of an `output: json` reply, not its headline.
 *
 * Exported because a run's summary and one agent's step both want it, and two
 * copies would be two answers to the same question.
 */
export function headlineOf(result: string | null | undefined): string | null {
  if (!result) return null;
  for (const raw of result.split("\n")) {
    const line = raw
      .replace(/^\s*#{1,6}\s+/, "") // heading
      .replace(/^\s*[-*+]\s+/, "") // bullet
      .replace(/^\s*>\s?/, "") // quote
      .replace(/\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    // A line that is only markdown punctuation — a bare `#`, a `---` rule,
    // a row of asterisks — is decoration, not a headline. Checked after the
    // strips above rather than folded into them, because `#{1,6}\s*` would
    // also eat the hash in a line that legitimately opens "#1 priority".
    // A code fence, or a line that is only brackets, is the shape of an
    // `output: json` reply, not its headline either.
    if (!line || /^[#>\-*_=\s`{}\[\],]*$/.test(line) || line.startsWith("```")) continue;
    return line.length > 200 ? `${line.slice(0, 197)}…` : line;
  }
  return null;
}

/** One step this agent ran, with the run it belongs to. */
export interface AgentStep {
  runId: string;
  flow: string;
  status: RunRecord["status"];
  startedAt: string;
  /** The step's own first line — what THIS agent concluded, which is not
   *  the run's summary unless it happened to run last. */
  headline: string | null;
  instruction: string;
  stepStatus: StepRecord["status"];
  costUsd: number | null;
  /** Some of costUsd is an estimate (StepRecord.costEstimated). */
  costEstimated?: true;
  /** Set on a fan-out instance: the item this one worked on. */
  item?: string;
  /** Path refusals in this step — see deniedPaths. */
  denied: number;
}

/**
 * Everything one agent has done, newest first.
 *
 * The runs list answers "what ran"; it is keyed by flow, so an agent that
 * appears in four flows has its work scattered across four filters and an
 * agent used by none is invisible unless someone remembers the `adhoc:`
 * prefix. This is the other axis, and the one you want when the question is
 * "is this agent any good" rather than "did Monday's flow finish".
 */
/** Path refusals in a step — see deniedPaths in the dashboard's
 *  step-io-model, which is the pure copy the client can import. */
export function deniedPaths(step: Pick<StepRecord, "events">): number {
  return (step.events ?? []).filter((e) => / was denied: /.test(e.text ?? "")).length;
}

export function listAgentSteps(tenant: string, workspace: string, agent: string): AgentStep[] {
  const out: AgentStep[] = [];
  for (const run of listRuns(tenant, workspace)) {
    const metered = meteredSteps(run);
    for (const [i, step] of run.steps.entries()) {
      if (step.agent !== agent) continue;
      const here = metered[i]!;
      // A fan-out template expands into instances and produces nothing
      // itself; listing it would be a row that never has a result.
      if (step.status === ("expanded" as StepRecord["status"])) continue;
      out.push({
        runId: run.id,
        flow: run.flow,
        status: run.status,
        startedAt: run.startedAt,
        headline: stepHeadline(step),
        instruction: step.instruction,
        stepStatus: step.status,
        // What it cost in this run: a step a rerun kept was paid for in the
        // run that did it, and is on that run's row.
        costUsd: here.carriedFrom || here.reusedFrom ? null : here.costUsd,
        ...(step.costEstimated ? { costEstimated: true as const } : {}),
        item: step.item,
        denied: deniedPaths(step),
      });
    }
  }
  return out;
}

/** Every run of the workspace, whole, newest first. Parses every record;
 *  a list that needs only what a list needs reads listRunSummaries. */
export function listRuns(tenant: string, workspace: string): RunRecord[] {
  const port = records(tenant, workspace);
  if (port) return port.runAll(tenant, workspace);
  const dir = path.join(workspaceDir(tenant, workspace), "runs");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("."))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RunRecord)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// ------------------------------------------------------------------ provider

/**
 * `provider:` — which endpoint the model calls run against, and the two
 * knobs that make a non-Anthropic gateway usable rather than merely
 * reachable.
 *
 *   provider:
 *     base_url: https://openrouter.ai/api
 *     token: ${OPENROUTER_API_KEY}
 *     models:
 *       haiku: google/gemini-2.5-flash
 *       opus: anthropic/claude-opus-4.1
 *     headers:
 *       X-Title: foldrun
 *
 * `models:` points a Claude family's alias at the gateway's own id:
 * without it `model: haiku` is sent as the literal string "haiku" on every
 * endpoint, which only Anthropic's understands. `headers:` is the escape
 * hatch for whatever a gateway wants that our schema will never have —
 * routing preferences, attribution, tags. Both are the gateway's business,
 * so neither grows a per-vendor branch in here.
 */
export interface ProviderSpec {
  /** The preset this block was built from, when `name:` named one. */
  name: string | null;
  /** What the endpoint speaks. `anthropic` is reached directly; `openai`
   *  through the runtime's own translator on localhost (translator.ts). */
  format: WireFormat;
  /** Which header carries the key on an Anthropic-format endpoint. */
  auth: AuthShape;
  baseUrl: string;
  /** May still contain `${SECRET}` — resolving needs a tenant. */
  token: string;
  /** Claude family → the id this gateway calls that family's latest
   *  (`opus: my-big-model`). Absent families keep ours. */
  models: Partial<Record<ClaudeFamily, string>>;
  /** Header name → value; values may contain `${SECRET}`. */
  headers: Record<string, string>;
  /** Extra request fields for a translated (`format: openai`) endpoint,
   *  merged into the outgoing body verbatim. `null` removes a field the
   *  translation would otherwise send. The escape hatch for every knob this
   *  format deliberately does not model. */
  params: Record<string, unknown>;
  /** Things wrong enough to say out loud but not to fail a run over. */
  warnings: string[];
  /** A second endpoint, tried once when the first refuses over money, auth
   *  or limits (not when the work itself fails). Same shape, one level deep
   *  — a fallback with its own fallback is a routing table, and that lives
   *  in a gateway, not in frontmatter. */
  fallback?: ProviderSpec | null;
}

// RFC 9110 field-name characters. Anything else is not a header, and a
// gateway would reject it — better to say so here than to have the run fail
// with someone else's error message.
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export function parseProvider(raw: unknown): ProviderSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const block = raw as Record<string, unknown>;
  const warnings: string[] = [];

  // A name resolves to defaults; anything spelled out beside it wins. An
  // unknown name is a warning and the block reads as if it were absent,
  // because guessing a URL from a name is how a key ends up at a stranger.
  const preset = providerPreset(block.name);
  if (block.name !== undefined && !preset) {
    warnings.push(`provider.name: "${String(block.name)}" is not a provider this runtime knows — spell out base_url, format and auth instead`);
  }
  const baseUrl = (typeof block.base_url === "string" ? block.base_url.trim() : "") || preset?.baseUrl || "";
  const token = typeof block.token === "string" ? block.token.trim() : "";
  const formatRaw = typeof block.format === "string" ? block.format.trim().toLowerCase() : "";
  let format: WireFormat = preset?.format ?? "anthropic";
  if (formatRaw === "anthropic" || formatRaw === "openai" || formatRaw === "responses") format = formatRaw;
  else if (formatRaw) warnings.push(`provider.format: "${formatRaw}" is not anthropic, openai or responses — using ${format}`);
  const authRaw = typeof block.auth === "string" ? block.auth.trim().toLowerCase() : "";
  let auth: AuthShape = preset?.auth ?? "bearer";
  if (authRaw === "bearer" || authRaw === "x-api-key") auth = authRaw;
  else if (authRaw === "api-key" || authRaw === "key" || authRaw === "header") auth = "x-api-key";
  else if (authRaw) warnings.push(`provider.auth: "${authRaw}" is not bearer or x-api-key — using ${auth}`);
  if (preset && !baseUrl) {
    warnings.push(`provider.name: ${preset.name} needs a base_url — ${preset.note ?? "its address is per organization"}`);
  }
  // A pasted Chat-Completions URL with no format: the runtime would speak
  // Anthropic at it and get a 404 from the wrong path. Said here, at the
  // file, not there.
  if (format === "anthropic" && !preset && baseUrl && looksOpenAiShaped(baseUrl)) {
    warnings.push(`provider.base_url looks like a Chat-Completions endpoint — add \`format: openai\` to reach it through the translator`);
  }

  const models: Partial<Record<ClaudeFamily, string>> = {};
  if (block.models && typeof block.models === "object" && !Array.isArray(block.models)) {
    for (const [key, value] of Object.entries(block.models as Record<string, unknown>)) {
      // A retired tier key still stored (`max: gpt-5`, FOL-753) is used for
      // its family, as resolveModel runs `model: max` on it — said so; a
      // family key written beside it wins.
      const was = retiredModelWord(key);
      const tier = isLatestFamily(key) ? (key.trim().toLowerCase() as ClaudeFamily) : was;
      if (!tier) {
        warnings.push(`provider.models: "${key}" is not a model family — use ${CLAUDE_FAMILIES.join(", ")}. Ignored.`);
        continue;
      }
      if (was) {
        warnings.push(`provider.models: "${key}" is no longer a model name — write ${was}; used for ${was} meanwhile`);
        if (Object.keys(block.models as Record<string, unknown>).some((k) => k.trim().toLowerCase() === was)) continue;
      }
      const id = typeof value === "string" ? value.trim() : "";
      if (!id) {
        warnings.push(`provider.models.${key}: empty — ignored`);
        continue;
      }
      models[tier] = id;
    }
  } else if (block.models !== undefined) {
    warnings.push("provider.models: expected a map of family (fable, opus, sonnet, haiku) → model id — ignored");
  }

  // `params:` — the provider's own request fields, passed through as
  // written. Not validated against any vendor's schema: the endpoint is the
  // authority on what it accepts, and a list here would be stale in a month.
  const params: Record<string, unknown> = {};
  if (block.params && typeof block.params === "object" && !Array.isArray(block.params)) {
    for (const [key, value] of Object.entries(block.params as Record<string, unknown>)) {
      const name = key.trim();
      if (!name) continue;
      if ((PROTECTED_PARAMS as readonly string[]).includes(name)) {
        warnings.push(`provider.params.${name}: that is the conversation, not a setting — ignored`);
        continue;
      }
      params[name] = value;
    }
  } else if (block.params !== undefined) {
    warnings.push("provider.params: expected a map of field → value — ignored");
  }
  if (Object.keys(params).length && format === "anthropic") {
    warnings.push(
      "provider.params only reaches a `format: openai` or `format: responses` endpoint — an Anthropic-shaped one is spoken to directly, so set its knobs at the provider (an OpenRouter preset, say) instead",
    );
  }

  const headers: Record<string, string> = {};
  if (block.headers && typeof block.headers === "object" && !Array.isArray(block.headers)) {
    for (const [name, value] of Object.entries(block.headers as Record<string, unknown>)) {
      const key = name.trim();
      if (!HEADER_NAME_RE.test(key)) {
        warnings.push(`provider.headers: "${name}" is not a valid header name — ignored`);
        continue;
      }
      const text = value == null ? "" : String(value);
      // A newline in a value would end the header and start another one —
      // the whole point of a separator-delimited blob is that nothing in it
      // may contain the separator.
      if (/[\r\n]/.test(text)) {
        warnings.push(`provider.headers.${key}: value contains a line break — ignored`);
        continue;
      }
      headers[key] = text.trim();
    }
  } else if (block.headers !== undefined) {
    warnings.push("provider.headers: expected a map of name → value — ignored");
  }

  // One level only: the nested block's own `fallback:` is dropped, with a
  // word about it, rather than followed.
  let fallback: ProviderSpec | null = null;
  if (block.fallback !== undefined) {
    const inner = parseProvider(block.fallback);
    if (!inner || !inner.baseUrl) warnings.push("provider.fallback: needs a base_url — ignored");
    else {
      if (inner.fallback) warnings.push("provider.fallback.fallback: only one level of fallback is followed — ignored");
      fallback = { ...inner, fallback: null };
      warnings.push(...inner.warnings.map((w) => `fallback: ${w}`));
    }
  }

  return { name: preset?.name ?? null, format, auth, baseUrl, token, models, headers, params, warnings, fallback };
}

/** The env the SDK reads to point a family's alias at another id. */
const FAMILY_ENV: Readonly<Record<ClaudeFamily, string>> = FAMILY_ENV_NAMES;

/**
 * The whole of a provider block as the env the Agent SDK reads. The one
 * place our format meets the SDK's, so the mapping is testable without a
 * vault: the caller resolves `${SECRET}` first and passes values.
 *
 * The token goes to ANTHROPIC_AUTH_TOKEN (a bearer credential) and
 * ANTHROPIC_API_KEY is explicitly blanked. Both matter. A key left in the
 * environment is sent as `x-api-key` and treated as a direct-Anthropic
 * credential, so a gateway that wants `Authorization: Bearer` gets the
 * wrong header — and worse, an *unset* key lets the SDK fall back to
 * authenticating against Anthropic directly, which fails somewhere far from
 * the file that caused it. A gateway that genuinely wants the key header
 * asks for it by name: `headers: { x-api-key: ${TOKEN} }`.
 */
export function providerEnvFor(spec: {
  baseUrl?: string;
  /** Already secret-substituted. */
  token?: string;
  /** Which header the key rides in. Bearer unless the endpoint says
   *  otherwise: the SDK sends ANTHROPIC_API_KEY as x-api-key and
   *  ANTHROPIC_AUTH_TOKEN as a bearer, and blanks the other so it cannot
   *  fall back to Anthropic's own endpoint with the wrong credential. */
  auth?: AuthShape;
  models: Partial<Record<ClaudeFamily, string>>;
  headers: Record<string, string>;
}): Record<string, string> {
  const env: Record<string, string> = {};
  if (spec.baseUrl) env.ANTHROPIC_BASE_URL = spec.baseUrl;
  if (spec.token) {
    if (spec.auth === "x-api-key") {
      env.ANTHROPIC_API_KEY = spec.token;
      env.ANTHROPIC_AUTH_TOKEN = "";
    } else {
      env.ANTHROPIC_AUTH_TOKEN = spec.token;
      env.ANTHROPIC_API_KEY = "";
    }
  }
  for (const [tier, id] of Object.entries(spec.models)) {
    if (id && tier in FAMILY_ENV) env[FAMILY_ENV[tier as ClaudeFamily]] = id;
  }
  const lines = Object.entries(spec.headers).map(([k, v]) => `${k}: ${v}`);
  if (lines.length) env.ANTHROPIC_CUSTOM_HEADERS = lines.join("\n");
  // Claude Code puts an attribution line in every request's system prompt,
  // which means something to Anthropic only. Anywhere else it is prompt
  // text the provider is sent for nothing (e2e check, 3 Nov 2026).
  if (spec.baseUrl && !isAnthropicOrigin(spec.baseUrl)) env.CLAUDE_CODE_ATTRIBUTION_HEADER = "0";
  return env;
}

/** Whether a base URL is Anthropic's own API (where the SDK's own
 *  attribution belongs). */
function isAnthropicOrigin(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.anthropic.com";
  } catch {
    return false;
  }
}

// The workspace tree, for history's first commit — see registerTreeReader.
registerTreeReader((tenant, scope) => {
  if (scope === "@library" || !fs.existsSync(/*turbopackIgnore: true*/ workspaceDir(tenant, scope))) return null;
  const dir = workspaceDir(tenant, scope);
  return listWorkspaceFiles(tenant, scope, { skillAssets: true, retiredScripts: "readable" }).flatMap((rel) => {
    try {
      return [revisionFile(rel, undefined, readPlain(path.join(dir, rel)))];
    } catch {
      return [];
    }
  });
}, "workspace");

/** Why one `inputs:` entry is refused, or null: it is `workspace/` and then a path with no empty, `.` or `..` part. */
export function inputPathProblem(entry: string): string | null {
  const prefix = /^(?:project|workspace)\//.exec(entry);
  if (!prefix) return "expected a project/… path";
  const rest = entry.slice(prefix[0].length);
  if (!rest || rest.split("/").some((part) => part === "" || part === "." || part === "..")) return "an empty, . or .. part";
  return null;
}
