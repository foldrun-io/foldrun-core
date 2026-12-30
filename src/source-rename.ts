import { planBundleFiles } from "./rename-bundles.ts";
import fs from "node:fs";
import path from "node:path";
import { identitiesFile, flowIdentities } from "./flow-identity.ts";
import { checkFlowMoves, destinationBusy, withRenameFence } from "./flow-moves.ts";
import { records } from "./records.ts";
import { entriesNoFollow } from "./paths.ts";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { schemaKindOf } from "./frontmatter-fields.ts";
import { identity, referenceSpellings, visitReferences } from "./source-references.ts";
import { configMatter } from "./matter.ts";
import { revisionFile, newRevisionId, type RevisionFile } from "./history.ts";
import { deployGeneration, pendingFlowRename, recoverDeploy, replaceSource } from "./deploy-journal.ts";
import { readPlain } from "./safe-open.ts";
import { isSkillAsset } from "./deploy-file.ts";
import { assertSafeName, anchoredReason, workspaceDir, accountDir } from "./places.ts";
import {
  assertEditablePath,
  assertReadableSourcePath,
  assertLandsInside,
  isPlatformPath,
  listWorkspaceFiles,
  notifyWorkspaceChanged,
  parseFlow,
  listFlows,
  type ChangeMeta,
} from "./store.ts";

type Identity = { kind: string; before: string; after: string; definition: string; scope?: string };

function overrides(dir: string, id: Identity) {
  if (fs.existsSync(path.join(dir, id.definition))) return true;
  // Tools and skills can each be installed as a flat file or a folder.
  if (id.kind !== "tool" && id.kind !== "skill") return false;
  const shelf = id.kind + "s";
  const manifest = id.kind === "skill" ? "SKILL.md" : "tool.md";
  return [path.join(shelf, id.before + ".md"), path.join(/*turbopackIgnore: true*/ shelf, id.before, manifest)].some((rel) =>
    fs.existsSync(path.join(dir, rel)),
  );
}

function checked(rel: string) {
  if (rel.includes("\\") || rel.split("/").some((p) => /[\x00-\x1f\x7f]/.test(p))) throw new Error("illegal path");
  const norm = path.normalize(rel);
  if (norm.split("/").some((part) => Buffer.byteLength(part) > 255))
    throw new Error("illegal path: name exceeds 255 bytes");
  if (
    path.isAbsolute(norm) ||
    norm.split("/").some((p) => !p || p.startsWith(".") || /^(outputs|runs|state|storage)$/i.test(p)) ||
    isPlatformPath(norm)
  ) {
    throw new Error(`not an editable path: ${rel}`);
  }
  return norm;
}

function folderScope(rel: string) {
  const match = /^((?:agents\/[^/]+\/)?(?:skills|tools|hooks|knowledge|memory)|agents|flows|evals)\/(.+)$/.exec(rel);
  if (!match) throw new Error(`not an editable folder: ${rel}`);
  for (const name of match[2].split("/")) assertSafeName(name, "folder name");
  return match[1];
}

function rewrite(raw: string, rel: string, ids: Identity[], references: boolean) {
  const kind = schemaKindOf(rel);
  const own = ids.find((id) => id.definition === rel);
  const relevant = references ? ids.filter((id) => !id.scope || rel.startsWith(id.scope)) : [];
  const patch: Record<string, unknown> = {};
  const data = kind && (own || relevant.length) ? configMatter(raw).data : {};
  if (own && data.name === own.before) patch.name = own.after;
  if (own?.kind === "flow" && data.a2a && typeof data.a2a === "object" && (data.a2a as Record<string, unknown>).name === own.before)
    patch.a2a = {...data.a2a, name: own.after};
  return visitReferences(raw, rel, data, (typed, name) => {
    for (const id of relevant) {
      if (typed ? id.kind !== typed : id.kind === "flow") continue;
      const index = referenceSpellings(id.kind, id.before).indexOf(name);
      if (index >= 0) return referenceSpellings(id.kind, id.after)[index];
    }
  }, patch);
}

export function planWorkspaceRename(
  tenant: string,
  workspace: string,
  source: string,
  destination: string,
  updateReferences = true,
) {
  assertSafeName(workspace, "project");
  return planRename(tenant, workspace, source, destination, updateReferences, []);
}

export function planLibraryRename(
  tenant: string,
  source: string,
  destination: string,
  updateReferences: boolean,
  projects: string[],
) {
  return planRename(tenant, "@library", source, destination, updateReferences, projects);
}

function planRename(
  tenant: string,
  workspace: string,
  source: string,
  destination: string,
  updateReferences: boolean,
  projects: string[],
) {
  const library = workspace === "@library";
  const root = library ? accountDir(tenant) : workspaceDir(tenant, workspace);
  const dir = library ? path.join(root, "library") : root;
  if (library && fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("illegal library path");
  const rootPath = (rel: string) => (library ? "library/" + rel : rel);
  if (library && [source, destination].some((rel) => rel.split("/").includes("..")))
    throw new Error("illegal library path");
  const from = checked(source),
    to = checked(destination);
  for (const rel of [from, to]) {
    const why = anchoredReason(rel);
    if (why) throw new Error(why);
    assertLandsInside(dir, path.join(dir, rel), rel);
    let parent = dir;
    for (const part of rel.split("/")) {
      parent = path.join(parent, part);
      const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (stat && parent !== path.join(dir, rel) && !stat.isDirectory())
        throw new Error(`illegal path: ${rel} has a non-directory parent`);
      if (stat?.isSymbolicLink()) throw new Error(`illegal path: ${rel} contains a symlink`);
    }
  }
  const src = path.join(dir, from);
  const st = fs.lstatSync(src, { throwIfNoEntry: false });
  const receiptFile = ".foldrun/last-flow-rename.json";
  if (!st) {
    if (!library && fs.existsSync(path.join(root, receiptFile)) && fs.existsSync(path.join(dir, to))) {
      const receipt = JSON.parse(readPlain(path.join(root, receiptFile), { root, noParentLinks: true }).toString()) as {
        from: string;
        to: string;
        operationId: string;
        updateReferences: boolean;
        changed: string[];
        moves: { from: string; to: string }[];
      };
      if (
        receipt.from === from &&
        receipt.to === to &&
        receipt.updateReferences === updateReferences &&
        receipt.operationId === deployGeneration(dir)
      )
        return {
          replayed: true,
          files: [] as RevisionFile[],
          moves: receipt.moves,
          changed: receipt.changed,
          projectFiles: new Map<string, RevisionFile[]>(),
          commit(_meta?: ChangeMeta) {},
        };
    }
    throw Object.assign(new Error(`${from} does not exist`), { status: 404 });
  }
  if (fs.existsSync(path.join(dir, to))) throw Object.assign(new Error(`${to} already exists`), { status: 409 });
  if (to.toLowerCase().startsWith(from.toLowerCase() + "/"))
    throw Object.assign(new Error("cannot move a folder into itself"), { status: 409 });
  const moves: { from: string; to: string }[] = [];
  function collect(rel: string) {
    const full = path.join(dir, rel);
    const target = to + rel.slice(from.length);
    const stat = fs.lstatSync(full);
    checked(rel);
    checked(target);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(full).sort()) {
        // What runs made inside an agent's folder (outputs/, a dot folder) is
        // not source: never checked or rewritten as source (the reference
        // pass below skips it too); the folder rename carries it along.
        // Without this an agent that had ever run could not be renamed.
        if (child.startsWith(".") || /^(runs|state|storage|outputs)$/.test(child)) continue;
        collect(rel + "/" + child);
      }
      return;
    }
    if (!stat.isFile()) throw new Error(`illegal path: ${rel} is not a regular file`);
    if (isSkillAsset(rel) !== isSkillAsset(target))
      throw new Error("a skill attachment can only move to an attachment path");
    if (!isSkillAsset(rel)) {
      assertReadableSourcePath(rel);
      assertEditablePath(target);
    }
    moves.push({ from: rel, to: target });
  }
  if (st.isDirectory() && folderScope(from) !== folderScope(to))
    throw new Error("destination must belong to the same source collection");
  if (!st.isDirectory()) {
    const dest = path.parse(to);
    assertSafeName(dest.name, "file name");
  }
  collect(from);
  const ids: Identity[] = [];
  for (const move of moves) {
    const old = identity(move.from),
      next = identity(move.to);
    if (st.isDirectory() && old && next?.kind !== old.kind)
      throw new Error("not an editable path for this definition: " + move.to);
    if (old && ["skill", "tool"].includes(old.kind) && next && old.name !== next.name) {
      const raw = readPlain(path.join(dir, move.from), { root: dir, noParentLinks: true });
      const declared = configMatter(raw.toString()).data.name;
      if (typeof declared === "string" && declared) old.name = declared;
    }
    if (old?.kind === "flow") {
      const flow = parseFlow(
        path.basename(move.from),
        readPlain(path.join(dir, move.from), { root: dir, noParentLinks: true }).toString(),
      );
      old.name = flow.name;
      if (next?.kind !== "flow") {
        if (flow.trigger !== "manual" || flow.schedule || flowIdentities(tenant, workspace).has(flow.name))
          throw new Error("A triggered flow must move to a flow definition");
        checkFlowMoves(tenant, workspace, [{from: flow.name, to: flow.name}]);
      }
      if (next?.kind === "flow" && next.name !== old.name && listFlows(tenant, workspace).some(f => f.name === next.name))
        throw destinationBusy(next.name);
    }
    if (!old || !next || old.kind !== next.kind || old.name === next.name) continue;
    ids.push({
      kind: old.kind,
      before: old.name,
      after: next.name,
      definition: move.from,
      scope: /^agents\/[^/]+\/(skills|knowledge|memory)\//.test(move.from) ? move.from.split("/").slice(0, 2).join("/") + "/" : undefined,
    });
  }
  const targets = new Map(moves.map((m) => [m.from, m.to]));
  const candidates = new Set(targets.keys());
  if (ids.length && updateReferences) {
    for (const rel of library
      ? entriesNoFollow(dir).filter((p) => fs.lstatSync(path.join(dir, p)).isFile())
      : listWorkspaceFiles(tenant, workspace, { skillAssets: true })) {
      if (
        !rel.endsWith(".md") ||
        rel.split("/").some((p) => p.startsWith(".") || /^(runs|state|storage|outputs)$/.test(p))
      )
        continue;
      candidates.add(rel);
    }
  }
  const files: RevisionFile[] = [];
  const writes = new Map<string, { bytes: Buffer; mode: number; executable: boolean }>();
  for (const rel of candidates) {
    const full = path.join(dir, rel);
    const before = readPlain(full, { root: dir, noParentLinks: true });
    const target = targets.get(rel) ?? rel;
    const agent = /^agents\/([^/]+)\//.exec(rel)?.[1];
    const visible = agent
      ? ids.filter((id) => id.scope || id.definition === rel || !overrides(path.join(dir, "agents", agent), id))
      : ids;
    const after =
      visible.length && rel.endsWith(".md") && isUtf8(before)
        ? Buffer.from(rewrite(before.toString(), rel, visible, updateReferences))
        : before;
    if (!before.equals(after))
      writes.set(rootPath(target), { bytes: after, mode: fs.statSync(full).mode & 0o777, executable: false });
    if (target !== rel) files.push(revisionFile(rel, before), revisionFile(target, null, after));
    else if (writes.has(rootPath(rel))) files.push(revisionFile(rel, before, after));
  }
  const flowMoves = ids.filter(id => id.kind === "flow").map(id => {
    const before = readPlain(path.join(dir, id.definition), {root: dir, noParentLinks: true});
    const after = writes.get(rootPath(targets.get(id.definition)!))?.bytes ?? before;
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    return {from: id.before, to: id.after, oldDigest: digest(before), newDigest: digest(after)};
  });
  if (flowMoves.length) checkFlowMoves(tenant, workspace, flowMoves);
  planBundleFiles(dir, from, to, files, writes, rootPath);
  const projectFiles = new Map<string, RevisionFile[]>();
  if (library && updateReferences && ids.length) {
    for (const project of projects) {
      const projectDir = workspaceDir(tenant, project);
      const prefix = path.relative(root, projectDir);
      if (prefix.startsWith("..") || path.isAbsolute(prefix))
        throw new Error("project is outside this organization's source journal");
      const visible = ids.filter((id) => !overrides(projectDir, id));
      if (!visible.length) continue;
      for (const rel of listWorkspaceFiles(tenant, project, { skillAssets: true })) {
        if (
          !rel.endsWith(".md") ||
          rel.split("/").some((p) => p.startsWith(".") || /^(runs|state|storage|outputs)$/.test(p))
        )
          continue;
        const full = path.join(projectDir, rel);
        const before = readPlain(full, { root, noParentLinks: true });
        const agent = /^agents\/([^/]+)\//.exec(rel)?.[1];
        const applicable = visible.filter((id) => !agent || !overrides(path.join(projectDir, "agents", agent), id));
        if (!applicable.length || !isUtf8(before)) continue;
        const after = Buffer.from(
          rewrite(
            before.toString(),
            rel,
            applicable.map((id) => ({ ...id, definition: "" })),
            true,
          ),
        );
        if (before.equals(after)) continue;
        const entries = projectFiles.get(project) ?? [];
        entries.push(revisionFile(rel, before, after));
        projectFiles.set(project, entries);
        writes.set(path.join(prefix, rel), { bytes: after, executable: false, mode: fs.statSync(full).mode & 0o777 });
      }
    }
  }
  let accountInstructions = false;
  if (library && updateReferences && ids.length) {
    const full = path.join(root, "AGENTS.md");
    if (fs.existsSync(full)) {
      const before = readPlain(full, { root, noParentLinks: true });
      const after = Buffer.from(rewrite(before.toString(), "AGENTS.md", ids, true));
      if (!before.equals(after)) {
        accountInstructions = true;
        files.push(revisionFile("AGENTS.md", before, after));
        writes.set("AGENTS.md", { bytes: after, executable: false, mode: fs.statSync(full).mode & 0o777 });
      }
    }
  }
  const changed = [
    ...(!moves.length ? [rootPath(from), rootPath(to)] : []),
    ...files.map((f) => (accountInstructions && f.path === "AGENTS.md" ? f.path : rootPath(f.path))),
    ...Array.from(projectFiles).flatMap(([project, edits]) => edits.map((e) => project + "/" + e.path)),
  ];
  return {
    replayed: false,
    files,
    moves,
    changed,
    projectFiles,
    commit(meta: ChangeMeta = {}) {
      const publish = () => {
        const operationId = randomUUID();
        if (flowMoves.length) {
          checkFlowMoves(tenant, workspace, flowMoves);
          writes.set(receiptFile, {
            bytes: Buffer.from(JSON.stringify({ operationId, from, to, updateReferences, changed, moves })),
            mode: 0o600,
            executable: false,
          });
          const ids = flowIdentities(tenant, workspace);
          const hooksFile = path.join(root, "hooks.json");
          const hooks = fs.existsSync(hooksFile)
            ? JSON.parse(readPlain(hooksFile, { root, noParentLinks: true }).toString())
            : {};
          let movedHooks = false;
          for (const { from, to } of flowMoves) {
            ids.set(to, ids.get(from) ?? from);
            ids.set(from, "@renamed/" + randomUUID());
            if (Object.hasOwn(hooks, from)) {
              Object.defineProperty(hooks, to, { value: hooks[from], enumerable: true, configurable: true });
              delete hooks[from];
              movedHooks = true;
            }
          }
          writes.set(identitiesFile, { bytes: Buffer.from(JSON.stringify([...ids])), mode: 0o600, executable: false });
          if (movedHooks) writes.set("hooks.json", { bytes: Buffer.from(JSON.stringify(hooks)), mode: 0o600, executable: false });
        }
        replaceSource(root, [], [], writes, {
          tenant,
          scope: workspace,
          files,
          ...(flowMoves.length ? { flowMoves, database: !!records()?.moveFlowState } : {}),
          move: { from: rootPath(from), to: rootPath(to) },
          related: [...projectFiles].map(([scope, files]) => ({ scope, files })),
          meta: {
            forceRevision: !files.length,
            operationId,
            id: newRevisionId(),
            commit: null,
            by: meta.by ?? "system",
            message: meta.message ?? `renamed ${from} → ${to}`,
          },
        });
      };
      if (flowMoves.length) withRenameFence(tenant, workspace, publish);
      else publish();
      if (!library) notifyWorkspaceChanged(tenant, workspace, "write");
      for (const name of projectFiles.keys()) notifyWorkspaceChanged(tenant, name, "write");
    },
  };
}

/**
 * Rename one editable file. Both ends pass the same gate as a write — a
 * rename must not be able to move a file somewhere a write couldn't create
 * it — and an existing target refuses rather than silently replacing
 * someone's work. Bundle indexes on both sides are re-synced, because a
 * memory file leaving a bundle is as much a change to its index as one
 * arriving.
 */
export function renameWorkspaceFile(tenant: string, workspace: string, from: string, to: string, meta: ChangeMeta & {updateReferences?: boolean} = {}) {
  const dir = workspaceDir(tenant, workspace);
  if (pendingFlowRename(dir)) recoverDeploy(dir);
  const plan = planWorkspaceRename(tenant, workspace, from, to, meta.updateReferences);
  plan.commit(meta);
  return {moves: plan.moves, changed: plan.changed};
}
