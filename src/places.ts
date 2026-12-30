// Where things live on disk, and which names may become a folder. Kept apart
// from store.ts, which nearly everything needs a path from: a small module
// that asks store.ts for one path takes all of it, and import loops grew
// that way (31 Dec 2026). This file imports no module that reads or writes
// a project.
import fs from "node:fs";
import path from "node:path";
import { dataRoot, singleAccountRoot, singleWorkspace } from "./paths.ts";
import { isSafeName } from "./tool-names.ts";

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

// Where an account keeps its workspaces. Renamed from "projects" once the
// concept settled on *workspace* everywhere else; the old directory is still
// read so an existing install keeps working without a migration step.
export const WORKSPACES = "workspaces";
export const LEGACY_WORKSPACES = "projects";

export function workspacesRoot(tenant: string) {
  const current = path.join(dataRoot(), tenant, WORKSPACES);
  if (fs.existsSync(current)) return current;
  const legacy = path.join(dataRoot(), tenant, LEGACY_WORKSPACES);
  return fs.existsSync(legacy) ? legacy : current;
}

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

export type LibraryKind = "skills" | "memory" | "knowledge" | "tools" | "hooks";

export function libraryDir(tenant: string, kind?: LibraryKind) {
  // Alongside the workspace in single-workspace mode: ./library, so a shared
  // library is still possible on a laptop without inventing a home directory.
  const single = singleWorkspace();
  if (single) {
    // The account scope, which is the workspace's parent only when the
    // workspace is a flat one — see singleAccountRoot.
    const base = path.join(singleAccountRoot()!, "library");
    return kind ? path.join(base, kind) : base;
  }
  assertSafeName(tenant, "tenant");
  return kind
    ? path.join(dataRoot(), tenant, "library", kind)
    : path.join(dataRoot(), tenant, "library");
}
