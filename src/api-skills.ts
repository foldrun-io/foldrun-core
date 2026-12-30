// Releases and deletions are markers in source history. A release reads its
// files from that revision's project or library snapshot.
import fs from "node:fs";
import { processState } from "./process-state.ts";
import path from "node:path";
import { createHash, randomInt } from "node:crypto";
import { SKILL_IMPORT_BLOCKING, SKILL_IMPORT_LIMITS, skillNameCollision, skillShelf, type SkillImportWhere } from "./skill-import.ts";
import { readSkillFront } from "./skill-fields.ts";
import { checkFiles } from "./deploy.ts";
import { LIBRARY_TEXT_EXT } from "./library.ts";
import { isSkillAsset } from "./deploy-file.ts";
import { isPackagedPath } from "./package.ts";
import { UnsafeFileError, readPlain } from "./safe-open.ts";
import { listRevisions, recordRevision, snapshotAt, SKILL_HISTORY_PREFIX, type RevisionFile, type RevisionSummary } from "./history.ts";
import { mirrorOn } from "./mirror-base.ts";
import { confirmsRevisionTree, flushRevisions, syncFromHeads, treeDigest } from "./workspace-revisions.ts";
import { isOneSegment } from "./places.ts";
import { writeSourceFiles } from "./store.ts";
import { withSourceLock } from "./source-lock.ts";

const fail = (message: string, status: number) => Object.assign(new Error(message), { status });
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const skillMove = processState("skill-move", () => ({
  ids: (_tenant: string, _scope: string): Record<string, string> | undefined => undefined,
}));
export function setMovedSkillIds(ids: typeof skillMove.ids) {
  skillMove.ids = ids;
}

const ordered = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
type Files = Map<string, string>;
type Modes = Record<string, number>;
const defaultMode = (rel: string) => /(?:^|\/)scripts\//.test(rel) ? 0o755 : 0o644;
const fingerprint = (files: Files, modes: Modes) => hash(JSON.stringify([...files].sort(([a], [b]) => ordered(a, b))
  .map(([p, text]) => [p, hash(text), modes[p] ?? defaultMode(p)])));
export type SkillShelf = { tenant: string; scope: string; root: string };
type Entry = { directory: string; flat: boolean };
type Release = { version: string; name: string; description: string; digest: string; modes?: Modes; flat?: boolean };
type Saved = Release & { revision: string; created_at: string };
type Skill = Entry & { id: string; display_title: string | null; created_at: string; updated_at: string; versions: Saved[] };
type Marker = { directory: string; id: string; title: string | null; at: string; flat: boolean;
  action: "publish" | "create" | "delete-version" | "delete"; release?: Release; deleted?: string };
export function apiSkillShelf(tenant: string, where: SkillImportWhere): SkillShelf {
  return { tenant, scope: "workspace" in where ? where.workspace : "@library", root: skillShelf(tenant, where).root };
}

function skillId(shelf: Pick<SkillShelf, "tenant" | "scope">, directory: string, flat = false) {
  return "skill_" + hash(JSON.stringify([shelf.tenant, shelf.scope === "@library" ? "team" : "project", directory, ...(flat ? ["flat"] : [])])).slice(0, 32);
}

function entries({ root }: SkillShelf): Entry[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((e): Entry[] => {
    if (e.isFile() && e.name.endsWith(".md") && isOneSegment(e.name.slice(0, -3))) return [{ directory: e.name.slice(0, -3), flat: true }];
    return e.isDirectory() ? [{ directory: e.name, flat: false }] : [];
  });
}

function readFiles(shelf: SkillShelf, entry: Entry, modes: Modes): Files {
  const files: Files = new Map();
  let total = 0;
  const read = (rel: string, filename: string) => {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.nlink > 1 || stat.size > SKILL_IMPORT_LIMITS.maxFileBytes || total + stat.size > SKILL_IMPORT_LIMITS.maxTotalBytes)
      throw fail("skill contains files outside its editable source", 409);
    const bytes = readPlain(filename, { root: shelf.root, dev: stat.dev, ino: stat.ino, maxBytes: SKILL_IMPORT_LIMITS.maxFileBytes });
    const text = bytes.toString("utf8");
    if (text.includes("\0") || !Buffer.from(text).equals(bytes)) throw fail("the skill is not UTF-8 text", 409);
    files.set(rel, text);
    modes[rel] = stat.mode & 0o777;
    total += bytes.length;
  };
  if (entry.flat) read("SKILL.md", path.join(shelf.root, entry.directory + ".md"));
  else {
    const dir = path.join(shelf.root, entry.directory);
    const walk = (rel: string) => {
      const folder = path.join(dir, rel);
      if (!fs.lstatSync(folder).isDirectory()) throw fail("skill contains a linked directory", 409);
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(rel, item.name);
        if (item.isSymbolicLink() || item.name.toLowerCase() === ".git") throw fail("skill contains a link or private source", 409);
        if (item.isDirectory()) walk(file);
        else {
          const sourcePath = `skills/${entry.directory}/${file}`;
          const editable = shelf.scope === "@library" ? LIBRARY_TEXT_EXT.test(file) : isPackagedPath(sourcePath) && !isSkillAsset(sourcePath);
          if (!editable) throw fail("skill contains files outside its editable source", 409);
          read(file, path.join(dir, file));
        }
      }
    };
    walk("");
  }
  return files;
}

// A restore starts from the target's version history. Follow its edge while
// walking backwards, then replay the surviving markers in publication order.
function skillHistory(rows: Pick<RevisionSummary, "id" | "message" | "restoredFrom">[], at?: string, ids?: Record<string, string>) {
  let seek = at;
  const events: { m: Marker; revision: string }[] = [];
  for (const row of rows) {
    if (seek && row.id !== seek) continue;
    seek = row.restoredFrom;
    if (!row.message.startsWith(SKILL_HISTORY_PREFIX)) continue;
    // Older installations allowed arbitrary free-text commit messages.
    let m: Marker;
    try { m = JSON.parse(row.message.slice(SKILL_HISTORY_PREFIX.length)); } catch { continue; }
    if (!m || !isOneSegment(m.directory) || !/^skill_[a-f0-9]{32}$/.test(m.id) ||
        !["publish", "create", "delete-version", "delete"].includes(m.action) || !Number.isFinite(Date.parse(m.at))) continue;
    if (m.release && ![m.release.version, m.release.name, m.release.description, m.release.digest].every(v => typeof v === "string")) continue;
    m.id = ids?.[m.id] ?? m.id;
    events.push({ m, revision: row.id });
  }
  const skills = new Map<string, Skill>();
  for (const { m, revision } of events.reverse()) {
    const key = m.directory + (m.flat ? ".md" : "/");
    // A publication adopts a flat document into the folder layout.
    if (m.release && !m.flat && skills.get(m.directory + ".md")?.id === m.id) {
      const legacy = skills.get(m.directory + ".md")!;
      skills.delete(m.directory + ".md");
      skills.set(key, { ...legacy, flat: false });
    }
    if (m.action === "delete") { skills.delete(key); continue; }
    const prev = m.action !== "create" && skills.get(key);
    const skill = prev || { directory: m.directory, flat: m.flat, id: m.id, display_title: m.title,
      created_at: m.at, updated_at: m.at, versions: [] };
    skill.updated_at = m.at;
    if (m.release) skill.versions = [{ ...m.release, created_at: m.at, revision }, ...skill.versions.filter(v => v.version !== m.release!.version)];
    if (m.deleted) skill.versions = skill.versions.filter(v => v.version !== m.deleted);
    skills.set(key, skill);
  }
  return skills;
}

/** A metadata-only view of published releases, with the same restore and
 * delete rules as skill discovery. The caller supplies newest-first rows. */
export function skillPublicationCounts(rows: Parameters<typeof skillHistory>[0]) {
  const published = [...skillHistory(rows).values()].filter((skill) => skill.versions.length > 0);
  return { skills: published.length, versions: published.reduce((n, skill) => n + skill.versions.length, 0) };
}

export function skillObject(s: Skill) {
  return { id: s.id, type: "skill", display_title: s.display_title, source: "custom",
    latest_version: s.versions[0]?.version ?? null, created_at: s.created_at, updated_at: s.updated_at };
}
export function skillVersions(s: Skill) {
  return s.versions.map(({ version, name, description, created_at }) => ({
    type: "skill_version", id: "skver_" + hash(s.id + "/" + version).slice(0, 32),
    skill_id: s.id, version, directory: s.directory, name, description, created_at,
  }));
}

function isRecordError(err: unknown) {
  return (err as {status?: number})?.status === 409 || ["ENOENT", "EACCES"].includes((err as NodeJS.ErrnoException)?.code ?? "") || err instanceof UnsafeFileError;
}

const historyRows = (tenant: string, scope: string) => listRevisions(tenant, scope, { limit: Infinity, paths: false, strict: true });

export async function restoreChangesVersions(tenant: string, scope: string, to: string) {
  const rows = await historyRows(tenant, scope);
  const signatures = (at?: string) => JSON.stringify([...skillHistory(rows, at)].sort(([a], [b]) => ordered(a, b)));
  return signatures() !== signatures(to);
}

async function recordsOnShelf(shelf: SkillShelf) {
  const ids = skillMove.ids(shelf.tenant, shelf.scope);
  const history = skillHistory(await historyRows(shelf.tenant, shelf.scope), undefined, ids);
  const skills: Skill[] = [];
  for (const entry of entries(shelf)) {
    const key = entry.directory + (entry.flat ? ".md" : "/");
    const saved = history.get(key);
    history.delete(key);
    if (saved) { skills.push(saved); continue; }
    try {
      const file = path.join(shelf.root, entry.flat ? key : key + "SKILL.md");
      const bytes = readPlain(file, { root: shelf.root, maxBytes: SKILL_IMPORT_LIMITS.maxFileBytes });
      const text = bytes.toString("utf8");
      if (text.includes("\0") || !Buffer.from(text).equals(bytes)) continue;
      const { description } = readSkillFront(text).data;
      if (typeof description !== "string" || !description.trim()) continue;
      const at = fs.statSync(file).mtime.toISOString();
      const id = skillId(shelf, entry.directory, entry.flat);
      skills.push({ ...entry, id: ids?.[id] ?? id, display_title: null, versions: [], created_at: at, updated_at: at });
    } catch (err) { if (!isRecordError(err)) throw err; }
  }
  // Deleting the last version leaves an addressable skill with no files.
  for (const s of history.values()) if (!s.versions.length) skills.push(s);
  if (new Set(skills.map(s => s.id)).size !== skills.length) throw fail("two source entries claim the same skill id", 409);
  return skills;
}

export async function moveSkillIds(tenant: string, project: string, target: string, destination: string, moveId: string) {
  const shelf = apiSkillShelf(tenant, { workspace: project });
  const dest = { tenant: target, scope: destination };
  const rows = await historyRows(tenant, project);
  const raw = skillHistory(rows);
  const previous = skillMove.ids(tenant, project);
  const ids: Record<string, string> = {};
  const links: { from: string; to: string }[] = [];
  for (const skill of await recordsOnShelf(shelf)) {
    const key = skill.directory + (skill.flat ? ".md" : "/");
    const from = raw.get(key)?.id ?? skillId(shelf, skill.directory, skill.flat);
    const to = "skill_" + hash(JSON.stringify([target, destination, moveId, key])).slice(0, 32);
    ids[from] = to;
    ids[skill.id] = to;
    ids[skillId(dest, skill.directory, skill.flat)] = to;
    links.push({ from: previous?.[from] ?? skill.id, to });
  }
  // Historical markers can become visible after a revision restore.
  for (const row of rows) {
    if (!row.message.startsWith(SKILL_HISTORY_PREFIX)) continue;
    try {
      const id = JSON.parse(row.message.slice(SKILL_HISTORY_PREFIX.length))?.id;
      if (typeof id === "string" && /^skill_[a-f0-9]{32}$/.test(id)) {
        ids[id] ??= "skill_" + hash(JSON.stringify([target, destination, moveId, id])).slice(0, 32);
      }
    } catch {
      // Older installations let any text use the revision message prefix.
    }
  }
  return { ids, links };
}

export async function listSkills(shelf: SkillShelf) {
  return (await recordsOnShelf(shelf)).sort((a, b) => ordered(b.created_at, a.created_at) || ordered(a.id, b.id))
    .map(skillObject);
}

export async function getSkill(shelf: SkillShelf, id: string, writing = false) {
  const s = (await recordsOnShelf(shelf)).find(s => s.id === id);
  if (!s) throw fail("skill not found", 404);
  if (writing) live(shelf, s);
  return s;
}

function live(shelf: SkillShelf, entry: Entry) {
  const modes: Modes = Object.create(null);
  const target = path.join(shelf.root, entry.directory + (entry.flat ? ".md" : ""));
  const files = fs.lstatSync(target, { throwIfNoEntry: false }) ? readFiles(shelf, entry, modes) : new Map<string, string>();
  return { files, modes };
}

const location = (s: Entry) => "skills/" + s.directory + (s.flat ? ".md" : "");
const filePath = (s: Entry, file: string) => location(s) + (s.flat ? "" : "/" + file);
function receipt(shelf: SkillShelf, entry: Entry, files: Files, modes: Modes, message: string, removedFile?: string) {
  const prefix = shelf.scope === "@library" ? "library/" : "";
  return { root: prefix + location(entry), digest: treeDigest([...files].map(([rel, text]) =>
      [prefix + filePath(entry, rel), hash(text), (modes[rel] ?? defaultMode(rel)) & 0o111 ? 0o755 : 0o644])),
    message: hash(message), ...(removedFile && { removedFile: prefix + removedFile }) };
}
function marker(s: Skill, fields: Pick<Marker, "action" | "release" | "deleted">, at: string) {
  return SKILL_HISTORY_PREFIX + JSON.stringify({ directory: s.directory, id: s.id, title: s.display_title, flat: s.flat, at, ...fields } satisfies Marker);
}

// Preserve source written outside the Skills API before replacing it. A pin
// writes history only. On a mirrored shelf only a confirmed revision is read.
async function captureSource(shelf: SkillShelf, s: Skill, original: ReturnType<typeof live>, by: string, publish = true) {
  const { files, modes } = original;
  const digest = fingerprint(files, modes);
  if (!files.size) return;
  const latest = s.versions[0];
  if (digest === latest?.digest) {
    if (latest.version.startsWith("source_")) await releaseFiles(shelf, s, latest);
    return;
  }
  const header = readSkillFront(files.get("SKILL.md") ?? "").data;
  const release = { version: "source_" + digest, digest, modes, flat: s.flat,
    name: typeof header.name === "string" ? header.name : s.directory,
    description: typeof header.description === "string" ? header.description : "" };
  const at = new Date(Math.max(Date.now(), latest ? Date.parse(latest.created_at) + 1 : 0)).toISOString();
  const message = publish ? marker(s, { action: "publish", release }, at) : `Save source edits before restoring ${s.directory} (${at})`;
  const rev = recordRevision(shelf.tenant, shelf.scope, [...files].map(([rel, text]) => ({ path: filePath(s, rel), before: text, after: text })),
    { by, message, forceRevision: true })!;
  if (mirrorOn()) {
    const { pending } = await flushRevisions({ tenant: shelf.tenant, workspace: shelf.scope });
    if (pending || !await confirmsRevisionTree(shelf.tenant, shelf.scope, receipt(shelf, s, files, modes, message))) throw fail("skill history is waiting to be saved", 503);
  }
  if (publish) s.versions.unshift({ ...release, revision: rev.id, created_at: at });
}

function apply(shelf: SkillShelf, s: Skill, original: ReturnType<typeof live>, files: Files, modes: Modes,
  message: string, by: string, target: Entry = s) {
  const current = live(shelf, s);
  if (fingerprint(current.files, current.modes) !== fingerprint(original.files, original.modes)) throw fail("skill source changed; retry the write", 409);
  const changes = new Map<string, RevisionFile & { mode?: number }>();
  for (const [file, before] of original.files) {
    const path = filePath(s, file);
    changes.set(path, { path, before, after: null });
  }
  for (const [file, after] of files) {
    const path = filePath(target, file);
    changes.set(path, { path, before: changes.get(path)?.before ?? null, after, mode: modes[file] ?? defaultMode(file) });
  }
  writeSourceFiles(shelf.tenant, shelf.scope, path.dirname(shelf.root), [...changes.values()], { by, message, forceRevision: true }, location(target));
  return receipt(shelf, target, files, modes, message, s.flat && !target.flat ? location(s) : undefined);
}

type Upload = { directory: string; name: string; description: string; files: { path: string; content: string }[] };
async function locked<T>(shelf: SkillShelf, fn: () => Promise<T>) {
  return withSourceLock(shelf.tenant, shelf.scope, async () => {
    if (mirrorOn()) {
      const { pending } = await flushRevisions({ tenant: shelf.tenant, workspace: shelf.scope });
      if (pending) throw fail("skill history is waiting to be saved", 503);
      const state = await syncFromHeads(shelf.tenant, shelf.scope);
      if (state === "skipped" || state === "deferred") throw fail("skill source is synchronizing; retry shortly", 503);
      if (state === "removed" && shelf.scope !== "@library") throw fail("project not found", 404);
    }
    const where = shelf.scope === "@library" ? { library: true as const } : { workspace: shelf.scope };
    if (skillShelf(shelf.tenant, where).root !== shelf.root) throw fail("invalid skill shelf", 400);
    const answer = await fn();
    await flushRevisions({ tenant: shelf.tenant, workspace: shelf.scope }).catch(() => {});
    return answer;
  });
}

export function publishSkill(shelf: SkillShelf, id: string | undefined, upload: Upload, title: string | null, by: string) {
  return locked(shelf, async () => {
    const { directory, name, description } = upload;
    if (!isOneSegment(directory) || name !== directory) throw fail("invalid skill directory", 400);
    const findings = checkFiles(upload.files.map(f => ({ ...f, path: `skills/${directory}/${f.path}` })), { untrusted: true });
    const error = findings.find(f => f.level === "error" || SKILL_IMPORT_BLOCKING.has(f.rule));
    if (error) throw fail(`${error.file}: ${error.message} (${error.rule})`, 400);
    const at = new Date().toISOString();
    const defaultId = skillId(shelf, directory);
    const s: Skill = id === undefined ? { directory, flat: false, id: skillMove.ids(shelf.tenant, shelf.scope)?.[defaultId] ?? defaultId, display_title: title, versions: [], created_at: at, updated_at: at }
      : await getSkill(shelf, id);
    if (s.directory !== directory) throw fail("the version must use this skill's directory", 400);
    const original = live(shelf, s);
    const dest = path.join(shelf.root, directory);
    const clash = skillNameCollision({ root: shelf.root, also: [] }, name, directory + (s.flat ? ".md" : ""));
    if (clash.otherSkill || clash.unreadable || (s.flat && fs.existsSync(dest)) ||
        (!id && (original.files.size || fs.existsSync(dest + ".md") || (await recordsOnShelf(shelf)).some(row => row.directory === directory && !row.flat)))) throw fail("skill name is already in use", 409);
    if (id) await captureSource(shelf, s, original, by);
    const files = new Map(upload.files.map(f => [f.path, f.content]));
    const version = Date.now().toString() + randomInt(1_000_000_000).toString().padStart(9, "0");
    const released = new Date(Math.max(Date.now(), (s.versions[0] ? Date.parse(s.versions[0].created_at) + 1 : Date.parse(at)))).toISOString();
    const release = { version, name, description, digest: fingerprint(files, {}) };
    const target = { ...s, flat: false };
    const message = marker(target, { action: id ? "publish" : "create", release }, released);
    const saved = apply(shelf, s, original, files, {}, message, by, target);
    target.updated_at = released;
    if (!id) target.created_at = released;
    target.versions.unshift({ ...release, revision: "", created_at: released });
    return { result: id ? skillVersions(target)[0]! : skillObject(target), receipt: saved };
  });
}

async function releaseFiles(shelf: SkillShelf, skill: Skill, release: Saved) {
  const root = location({ ...skill, flat: !!release.flat });
  const snapshot = await snapshotAt(shelf.tenant, shelf.scope, release.revision, root);
  const files = new Map(snapshot?.map(f => [release.flat ? "SKILL.md" : f.path.slice(root.length + 1), f.content]));
  if (!snapshot || fingerprint(files, release.modes ?? {}) !== release.digest) throw fail("the previous skill snapshot is unavailable", 503);
  return files;
}

export function removeSkill(shelf: SkillShelf, id: string, version: string | undefined, by: string) {
  return locked(shelf, async () => {
    const s = await getSkill(shelf, id);
    const original = live(shelf, s);
    const at = new Date().toISOString();
    if (version === undefined) {
      const receipt = apply(shelf, s, original, new Map(), {}, marker(s, { action: "delete" }, at), by);
      return { result: { id, type: "skill_deleted" }, receipt };
    }
    const deleted = skillVersions(s).find(v => v.version === version);
    if (!deleted) throw fail("skill version not found", 404);
    let files = original.files, modes = original.modes;
    const message = marker(s, { action: "delete-version", deleted: version }, at);
    if (s.versions[0]?.version !== version) {
      recordRevision(shelf.tenant, shelf.scope, [], { by, message, forceRevision: true });
      return { result: { id: deleted.id, type: "skill_version_deleted" }, receipt: { message: hash(message) } };
    }
    await captureSource(shelf, s, original, by, false);
    files = new Map();
    const next = s.versions[1];
    if (next) {
      files = await releaseFiles(shelf, s, next);
      modes = next.modes ?? {};
    }
    return { result: { id: deleted.id, type: "skill_version_deleted" }, receipt: apply(shelf, s, original, files, modes, message, by) };
  });
}
