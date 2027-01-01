// Import a skill: one a person has elsewhere — Claude Code, Codex, a
// `.skill` archive, a plain folder — brought into a project or the account
// library in one step (owner, 14 Dec 2026; plan: foldrun-infra
// docs/skill-import-plan.md).
//
//   1. read     readSkillArchive / readSkillFolder: exactly one skill, its
//               files as bytes, with every archive trick refused (a path
//               out, a link, a special file, two names equal but for case,
//               a bomb, an encrypted entry, a compiled program, a name with
//               hidden characters). Nothing is written.
//   2. review   reviewSkill: where it came from, the security review
//               (scanFiles with the skill rules, nothing in the files able
//               to quiet a finding), the conversion to foldrun's layout,
//               and a digest of exactly what would be written.
//   3. plan     planSkillImport: where it goes, what it adds or would
//               overwrite, and whether its name is taken.
//   4. apply    applySkillImport: only with `expect` equal to the digest,
//               never with a blocking finding, never deleting a file; one
//               revision, and a record (.import.json) in the skill's folder.
//
// Who wrote the skill does not matter (owner): every import gets the same
// review. The review is a first pass; the sandbox the skill runs in is the
// second line.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { unzip, ZipError } from "./zip.ts";
import { scanFiles, scanRule, type ScanFinding } from "./scan.ts";
import { opensFrontmatter } from "./matter.ts";
import { readSkillFront, skillChooseText, skillPortability, SKILL_FIELDS_ELSEWHERE, SKILL_FIELDS_KODER_ONLY } from "./skill-fields.ts";
import { PackageError, isPackagedPath } from "./package.ts";
import { assertSafeName, accountDir, workspaceDir } from "./places.ts";
import { assertCanonicalCase, landsInside, notifyWorkspaceChanged } from "./store.ts";
import { libraryDir, LIBRARY_TEXT_EXT } from "./library.ts";
import { deployFile, encodingProblem, fileBytes, isSkillAsset, type DeployFile } from "./deploy-file.ts";
import { newRevisionId, revisionFile, type RevisionFile } from "./history.ts";
import { replaceSource, SourceWriteAborted } from "./deploy-journal.ts";
import { assertManifestPath } from "./manifest.ts";
import { MAX_EDITABLE_FILE } from "./paths.ts";
import { readPlain, readPlainText } from "./safe-open.ts";

// ---------------------------------------------------------------- types

/** One file of a skill, relative to the skill's own folder (`SKILL.md`,
 *  `scripts/run.py`), as bytes: nothing is decoded before it is reviewed. */
export interface SkillFile {
  path: string;
  bytes: Buffer;
}

/** A skill as read, before review. */
export interface SkillSource {
  files: SkillFile[];
  /** The folder the skill was in (the archive's one top folder, or the
   *  folder read) — its name when SKILL.md gives none. Null for an archive
   *  with SKILL.md at its top. */
  folder: string | null;
  /** Left out while reading, never content: a `.git` folder. */
  skipped: string[];
}

export type SkillSourceKind = "claude" | "codex" | "plain";
export type SkillTarget = "project" | "library";
export type SkillFindingLevel = "block" | "confirm" | "info";

export interface SkillFinding {
  rule: string;
  /** block: the import is refused. confirm: shown, the person confirms by
   *  installing. info: said, nothing to decide. */
  level: SkillFindingLevel;
  /** Relative to the skill's folder. */
  file: string;
  line?: number;
  message: string;
}

export interface SkillConversion {
  file: string;
  change: string;
  reason: string;
}

export interface SkillReviewOptions {
  /** Where it will go: the path a `${CLAUDE_SKILL_DIR}` becomes depends on it. */
  target: SkillTarget;
  /** A new name for it (a clash, or a name the person prefers): kebab-case. */
  as?: string;
  /** Where the caller found it (the CLI's `claude:` / `codex:`), over what
   *  the files say. */
  from?: SkillSourceKind;
}

export interface SkillReview {
  source: SkillSourceKind;
  /** The name it is installed under: its folder and its `name:`. */
  name: string;
  /** What it was called where it came from (`name:`, else its folder). */
  originalName: string;
  target: SkillTarget;
  findings: SkillFinding[];
  /** Every change made to it, and every file left out, with the reason. */
  conversion: SkillConversion[];
  /** The converted files, relative to the skill's folder: what is written. */
  files: DeployFile[];
  /** Files of the skill that are not written (listed in `conversion`). */
  left: string[];
  /** True while a blocking finding stands: it cannot be installed. */
  blocked: boolean;
  /** sha256 over the target, name and converted files: apply needs it back. */
  digest: string;
}

/** Where an import goes: a project of the account, or its library. */
export type SkillImportWhere = { workspace: string } | { library: true };

export interface SkillImportPlan {
  source: SkillSourceKind;
  name: string;
  originalName: string;
  target: SkillTarget;
  workspace?: string;
  /** The skill's folder: `skills/<name>` in the project, `library/skills/<name>`. */
  dir: string;
  findings: SkillFinding[];
  conversion: SkillConversion[];
  left: string[];
  blocked: boolean;
  digest: string;
  /** Paths written, relative to the skill's folder. */
  added: string[];
  /** Files that are there with other bytes: written only with `overwrite`. */
  overwritten: string[];
  unchanged: string[];
  /** Files already in the folder that the import does not have: kept. */
  kept: string[];
  /** The name is taken: by a skill in this folder (`overwrite` replaces its
   *  files), or by another skill of that name elsewhere (only `as` helps). */
  clash: null | { folder: boolean; otherSkill: string | null };
  /** What an overwrite would change in the folder as it is now: the files it
   *  replaces and those it keeps (bytes and findings). Apply with `overwrite`
   *  into a folder that holds files takes it as `expectPlan`, so an edit made
   *  there after the preview is not written over unseen. */
  planDigest: string;
  /** True when apply would go through with these options. */
  installable: boolean;
  /** What refuses it, when it is not installable. */
  refusal: string | null;
}

export interface SkillImportResult extends SkillImportPlan {
  written: string[];
  revision: string | null;
  record: SkillImportRecord;
}

/** The small record left in the skill's folder as `.import.json`. */
export interface SkillImportRecord {
  format: "foldrun-skill-import";
  version: 1;
  source: SkillSourceKind;
  originalName: string;
  name: string;
  importedAt: string;
  by?: string;
  digest: string;
  /** The findings the person saw and installed it with. */
  accepted: { rule: string; file: string; line?: number }[];
  /** The plugin it came in (plugin-import.ts), and what each file held then:
   *  how an update or a removal tells an edited file from an untouched one. */
  plugin?: ImportedFrom;
  files?: Record<string, string>;
}

/** The plugin a part was installed by. */
export interface ImportedFrom {
  name: string;
  version?: string;
}

export const fileHashes = (files: DeployFile[]): Record<string, string> =>
  Object.fromEntries(files.map((f) => [f.path, crypto.createHash("sha256").update(fileBytes(f)).digest("hex")]));

export const SKILL_IMPORT_RECORD = ".import.json";

/** What an archive or folder may hold: a skill is a few documents and
 *  scripts, not a data set. */
export const SKILL_IMPORT_LIMITS = { maxEntries: 1000, maxFileBytes: 5 * 1024 * 1024, maxTotalBytes: 25 * 1024 * 1024 } as const;

/** The most a converted file, and all of them, may be: the readers' limits
 *  with room for the paths the conversion writes in. One bound, checked
 *  when a review is made and when one is planned or applied. */
const CONVERTED_MAX = SKILL_IMPORT_LIMITS.maxFileBytes * 2;
const CONVERTED_TOTAL_MAX = SKILL_IMPORT_LIMITS.maxTotalBytes * 2;

const refuse = (message: string, status = 400) => new PackageError(message, status);

// ---------------------------------------------------------------- 1. read

/** Read a `.skill` or `.zip`: exactly one skill, SKILL.md at the top or
 *  under one top folder. Throws PackageError (400) on anything refused. */
export function readSkillArchive(zip: Buffer | Uint8Array): SkillSource {
  const { entries, skipped } = archiveEntries(zip, "skill");
  return fromEntries(entries, skipped, null);
}

/** What an upload holds, before anyone asks whether it is a skill or a
 *  plugin (plugin-import.ts): plain files only, a `.git` folder left out. */
export interface ImportEntries {
  entries: SkillFile[];
  skipped: string[];
}

export function archiveEntries(zip: Buffer | Uint8Array, noun: "skill" | "plugin"): ImportEntries {
  const buf = Buffer.isBuffer(zip) ? zip : Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  let entries;
  try {
    entries = unzip(buf, SKILL_IMPORT_LIMITS, { modes: true });
  } catch (err) {
    if (err instanceof ZipError) throw refuse(`the archive cannot be imported: ${err.message}`);
    throw err;
  }
  for (const e of entries) {
    const type = (e.mode ?? 0) & 0o170000;
    if (type === 0o120000) throw refuse(`${shown(e.path)} is a link — a ${noun} holds files, not links`);
    if (type && type !== 0o100000) throw refuse(`${shown(e.path)} is not a regular file`);
  }
  // A repository's own files are not the skill (as readSkillFolder skips them).
  const git = (p: string) => p.split("/").some((c) => c.toLowerCase() === ".git");
  const skipped = [...new Set(entries.filter((e) => git(e.path)).map((e) => `${e.path.split("/").slice(0, e.path.split("/").findIndex((c) => c.toLowerCase() === ".git") + 1).join("/")}/`))].sort();
  return { entries: entries.filter((e) => !git(e.path)).map((e) => ({ path: e.path, bytes: e.data })), skipped };
}

/** Read a skill folder on this machine, never following a link: the folder
 *  itself or anything in it that is a link, a device, a FIFO or a socket is
 *  refused. Same rules and limits as an archive. */
export function readSkillFolder(dir: string): SkillSource {
  const { entries, skipped } = folderEntries(dir, "skill");
  return fromEntries(entries, skipped, path.basename(path.resolve(dir)));
}

export function folderEntries(dir: string, noun: "skill" | "plugin"): ImportEntries {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    throw refuse(`no folder at ${dir}`, 404);
  }
  if (st.isSymbolicLink()) throw refuse(`${dir} is a link — name the folder it points at`);
  if (!st.isDirectory()) throw refuse(`${dir} is not a folder`);
  const realRoot = fs.realpathSync(dir);
  const out: { path: string; bytes: Buffer }[] = [];
  const skipped: string[] = [];
  let total = 0;
  const walk = (abs: string, rel: string, depth: number) => {
    if (depth > 20) throw refuse(`${shown(rel)} is nested too deep`);
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(abs, e.name);
      const s = fs.lstatSync(p);
      if (s.isSymbolicLink()) throw refuse(`${shown(r)} is a link — a ${noun} holds files, not links`);
      if (s.isDirectory()) {
        if (e.name === ".git") {
          skipped.push(`${r}/`);
          continue;
        }
        walk(p, r, depth + 1);
        continue;
      }
      if (!s.isFile()) throw refuse(`${shown(r)} is not a regular file`);
      if (e.name === ".DS_Store") continue;
      if (out.length >= SKILL_IMPORT_LIMITS.maxEntries) throw refuse(`too many files (at most ${SKILL_IMPORT_LIMITS.maxEntries})`);
      // Opened without following a link or waiting on a FIFO, and proved to
      // be the very file the walk saw, really inside the folder: a parent
      // swapped for a link since the walk cannot lead the read out.
      if (s.size > SKILL_IMPORT_LIMITS.maxFileBytes) throw refuse(`${shown(r)} is too large (at most ${SKILL_IMPORT_LIMITS.maxFileBytes} bytes)`);
      let bytes: Buffer;
      try {
        bytes = readPlain(p, { root: realRoot, dev: s.dev, ino: s.ino, maxBytes: SKILL_IMPORT_LIMITS.maxFileBytes });
      } catch {
        throw refuse(`${shown(r)} could not be read as a plain file inside the folder`);
      }
      total += bytes.length;
      if (total > SKILL_IMPORT_LIMITS.maxTotalBytes) throw refuse(`the files are too large together (more than ${SKILL_IMPORT_LIMITS.maxTotalBytes} bytes)`);
      out.push({ path: r, bytes });
    }
  };
  walk(dir, "", 0);
  return { entries: out, skipped };
}

/** Zero-width, bidi, tag characters, controls and slash look-alikes: a name
 *  that reads as one thing and is another. */
const MISLEADING_NAME = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u2044\u2215\u29f8\uff0f\uff3c]|\uDB40[\uDC00-\uDC7F]/;

/** A name safe to put in a message: what it cannot show is escaped. */
export const shown = (p: string) => JSON.stringify(p).slice(1, -1).replace(MISLEADING_NAME, "?");

/** A compiled program, by its first bytes, whatever its name. */
function compiledProgram(p: string, b: Buffer): string | null {
  if (/\.py[co]$/i.test(p) || /(?:^|\/)__pycache__\//.test(p)) return "compiled Python";
  if (b.length >= 4) {
    const m = b.readUInt32BE(0);
    if (m === 0x7f454c46) return "an ELF program";
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(m)) return "a Mach-O program";
    if (m === 0x0061736d) return "a WebAssembly module";
  }
  if (b.length >= 64 && b[0] === 0x4d && b[1] === 0x5a) {
    const off = b.readUInt32LE(60);
    if (off + 4 <= b.length && b.readUInt32BE(off) === 0x50450000) return "a Windows program";
  }
  return null;
}

/** Every name safe and told apart, and nothing compiled: what any import
 *  asks of its files before reading one. */
export function assertSafeEntries(entries: SkillFile[], noun: "skill" | "plugin"): void {
  const lower = new Map<string, string>();
  const dirs = new Map<string, string>();
  for (const e of entries) {
    if (MISLEADING_NAME.test(e.path)) throw refuse(`${shown(e.path)}: the name holds hidden or misleading characters`);
    const parts = e.path.split("/");
    if (e.path.startsWith("/") || parts.some((s) => s === ".." || s === "." || s === "")) throw refuse(`unsafe path: ${shown(e.path)}`);
    const key = e.path.normalize("NFC").toLowerCase();
    const other = lower.get(key);
    if (other !== undefined) throw refuse(`${shown(other)} and ${shown(e.path)} are the same name but for case or spelling`);
    lower.set(key, e.path);
    if (parts.length > 32) throw refuse(`${shown(e.path.slice(0, 80))}… is nested too deep`);
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      const k = d.normalize("NFC").toLowerCase();
      const was = dirs.get(k);
      // Scripts/ and scripts/ are one folder on a Mac and two on Linux.
      if (was !== undefined && was !== d) throw refuse(`${shown(was)} and ${shown(d)} are the same folder but for case or spelling`);
      dirs.set(k, d);
    }
    const compiled = compiledProgram(e.path, e.bytes);
    if (compiled) throw refuse(`${shown(e.path)} is ${compiled} — a ${noun} brings its source, never a compiled program`);
  }
  for (const [key, d] of dirs) {
    const file = lower.get(key);
    if (file !== undefined) throw refuse(`${shown(file)} is both a file and the folder ${shown(d)}`);
  }
}

function fromEntries(entries: SkillFile[], skipped: string[], folder: string | null): SkillSource {
  if (!entries.length) throw refuse("there are no files in it — a skill is a folder with a SKILL.md");
  assertSafeEntries(entries, "skill");
  // Exactly one skill: SKILL.md at the top, or under the one top folder.
  const skillMds = entries.filter((e) => /(?:^|\/)skill\.md$/i.test(e.path));
  let root = "";
  if (!entries.some((e) => e.path === "SKILL.md")) {
    const tops = new Set(entries.map((e) => (e.path.includes("/") ? e.path.split("/")[0]! : "")));
    const top = [...tops][0]!;
    if (tops.size !== 1 || !top || !entries.some((e) => e.path === `${top}/SKILL.md`)) {
      throw refuse(
        skillMds.length
          ? "SKILL.md is not where a skill keeps it — at the top of the archive, or in its one top folder"
          : "there is no SKILL.md — a skill is a folder with a SKILL.md",
      );
    }
    root = `${top}/`;
    folder = top;
  }
  const extra = skillMds.filter((e) => e.path !== `${root}SKILL.md`);
  if (extra.length) throw refuse(`it holds more than one skill (${extra.slice(0, 3).map((e) => shown(e.path)).join(", ")}) — import them one at a time`);
  return {
    files: entries.map((e) => ({ path: e.path.slice(root.length), bytes: e.bytes })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    folder,
    skipped,
  };
}

/** Native multipart publication keeps the source exactly as supplied. */
export function uploadedSkill(entries: SkillFile[], target: SkillTarget) {
  if (entries.length > SKILL_IMPORT_LIMITS.maxEntries) throw refuse("too many skill files");
  if (entries.some((f) => f.path.includes("\\") || f.path.split("/").some((p) => p.toLowerCase() === ".git" || p.toLowerCase() === ".skill-api.json"))) {
    throw refuse("reserved or invalid skill file path");
  }
  if (entries.reduce((sum, f) => sum + f.bytes.length, 0) > SKILL_IMPORT_LIMITS.maxTotalBytes) throw refuse("skill source exceeds 25 MiB", 413);
  const source = fromEntries(entries, [], null);
  const directory = source.folder;
  if (!directory || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(directory) || directory.length > 64) {
    throw refuse("send files under one skill directory named in kebab-case, at most 64 characters");
  }
  const files = source.files.map(({ path, bytes }) => {
    const content = asText(bytes);
    const why = whyLeftOut(target, directory, path, content);
    if (bytes.length > SKILL_IMPORT_LIMITS.maxFileBytes) throw refuse(`${path}: skill file exceeds 5 MB`, 413);
    try { assertManifestPath(`${target === "library" ? "library/" : ""}skills/${directory}/${path}`); }
    catch { throw refuse(`invalid source path: ${shown(path)}`); }
    if (why || content === null) throw refuse(`${path}: ${why ?? "expected UTF-8 text"}`);
    return { path, content };
  });
  const header = readSkillFront(files.find((f) => f.path === "SKILL.md")!.content);
  const { name, description } = header.data;
  if (header.cut || header.failed || name !== directory || typeof description !== "string" || !description.trim()) {
    throw refuse("SKILL.md requires a name matching its directory and a non-empty description");
  }
  return { directory, name, description, files };
}

// ---------------------------------------------------------------- 2. review

/** Refused at import: what a skill should never do. The skill rules a check
 *  reports as warnings, and the older rules that mean the same here. */
export const SKILL_IMPORT_BLOCKING: ReadonlySet<string> = new Set([
  "skill/decode-run",
  "skill/unsafe-load",
  "skill/download-run",
  "skill/reverse-shell",
  "skill/credential-read",
  "skill/keychain",
  "skill/persistence",
  "skill/destructive",
  "skill/agent-override",
  "supply-chain/pipe-to-shell",
  "secret/hardcoded",
  "content/hidden-unicode",
]);

/** Shown for the person to confirm, whatever their level in check. */
const CONFIRM = new Set(["skill/shell-injection", "skill/network", "skill/env-read", "skill/install", "skill/write-outside", "content/injection-phrase"]);

export function importLevel(f: ScanFinding): SkillFindingLevel {
  if (SKILL_IMPORT_BLOCKING.has(f.rule)) return "block";
  if (CONFIRM.has(f.rule)) return "confirm";
  if (f.level === "info" || scanRule(f.rule)?.category === "config") return "info";
  return "confirm";
}

/** The name rule for a skill folder and its `name:`: kebab-case (store.ts
 *  SAFE_NAME), at most 64 characters as the Agent Skills format has it. */
export function normalizeSkillName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

/** The file types each target keeps in a skill (the project's editable
 *  paths; the library's text shelf). */
function whyLeftOut(target: SkillTarget, name: string, rel: string, content: string | null, assetBytes?: number): string | null {
  if (rel.toLowerCase() === ".skill-api.json") return "reserved skill metadata";
  if (rel.split("/")[0]!.toLowerCase() === SKILL_IMPORT_RECORD) return "the import writes its own record here";
  if (assetBytes !== undefined) {
    return target === "library" && assetBytes > MAX_EDITABLE_FILE ? `larger than the library keeps (${Math.round(MAX_EDITABLE_FILE / 1024)} KB)` : null;
  }
  if (content === null) return "this file must be UTF-8 text";
  if (/(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]+\.env)$/.test(rel)) return "an .env file may hold secrets — put values in the vault (`foldrun secrets set NAME`)";
  if (target === "project") {
    const sourcePath = `skills/${name}/${rel}`;
    return isPackagedPath(sourcePath) && !isSkillAsset(sourcePath) ? null : "a file type foldrun does not keep in a skill";
  }
  try {
    assertCanonicalCase(rel);
  } catch {
    return "a standard file name in the wrong case";
  }
  if (!LIBRARY_TEXT_EXT.test(rel)) return "a file type the library does not keep";
  if (rel.split("/").some((c) => Buffer.byteLength(c) > 255)) return "a name longer than a disk holds (255 bytes)";
  if (content.length > MAX_EDITABLE_FILE) return `larger than the library keeps (${Math.round(MAX_EDITABLE_FILE / 1024)} KB)`;
  return null;
}

/** Bytes as text, or null: not UTF-8, or holding a NUL. */
export function asText(b: Buffer): string | null {
  const s = b.toString("utf8");
  if (s.includes("\u0000") || !Buffer.from(s, "utf8").equals(b)) return null;
  return s;
}

const CLAUDE_FIELDS = ["when_to_use", "disable-model-invocation", "user-invocable", "argument-hint", ...Object.keys(SKILL_FIELDS_ELSEWHERE), ...Object.keys(SKILL_FIELDS_KODER_ONLY)];
const CLAUDE_TEXT = /\$\{?CLAUDE_(?:SKILL_DIR|PLUGIN_ROOT)\b|(?:^|\s)!`[^`\n]+`|^\s*```!\s*$/m;

/** A name as a YAML string: one YAML would read as a number, a flag or
 *  null (`123`, `true`, `null`, `1e3`) is quoted. */
const yamlName = (name: string): string =>
  /^[a-z][a-z0-9-]*$/.test(name) && !/^(?:true|false|yes|no|on|off|y|n|null)$/.test(name) ? name : `"${name}"`;

/** SKILL.md with its `name:` set to `name`: the line replaced, or added. */
function withName(text: string, name: string): string {
  if (!opensFrontmatter(text)) return `---\nname: ${yamlName(name)}\n---\n\n${text}`;
  const lines = text.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*\r?$/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  if (end < 0) return text; // a header cut short: left as it is, check says so
  const cr = lines[0]!.endsWith("\r") ? "\r" : "";
  // The whole field: its key line (quoted or not) and any indented lines a
  // folded or block value carries under it. Every top-level name key goes.
  const kept: string[] = [lines[0]!];
  for (let i = 1; i < end; i++) {
    if (/^["']?name["']?\s*:/.test(lines[i]!)) {
      while (i + 1 < end && /^(?:\s+\S|\s*\r?$)/.test(lines[i + 1]!) && !/^\S/.test(lines[i + 1]!)) i++;
      continue;
    }
    kept.push(lines[i]!);
  }
  kept.splice(1, 0, `name: ${yamlName(name)}${cr}`);
  return [...kept, ...lines.slice(end)].join("\n");
}

/**
 * Review a skill for import: where it came from, the security review, the
 * conversion, the digest. Pure: reads nothing but `src`, writes nothing.
 * Throws PackageError (400) only when it has no usable name.
 */
const PLUGIN_ROOT_SHOWN = 5;

export function reviewSkill(src: SkillSource, opts: SkillReviewOptions): SkillReview {
  const target: SkillTarget = opts.target === "library" ? "library" : "project";
  const skillFile = src.files.find((f) => f.path === "SKILL.md");
  if (!skillFile) throw refuse("there is no SKILL.md — a skill is a folder with a SKILL.md");
  const skillText = asText(skillFile.bytes);
  if (skillText === null) throw refuse("SKILL.md is not UTF-8 text");
  const front = readSkillFront(skillText).data;
  const frontName = typeof front.name === "string" && front.name.trim() ? front.name.trim() : null;
  // A credential pasted into the name is blocked (nameFindings) and never
  // shown: what is kept and displayed of it is redacted.
  const rawOriginal = frontName ?? src.folder ?? "";
  // Not partly redacted: every detector's shape (a URL's password too) would
  // have to be matched, so a flagged name is replaced whole, and the folder
  // name (when clean) or "skill" is what the skill is called instead.
  const nameSecret = nameFindings(rawOriginal).length > 0;
  const cleanFolder = src.folder && !nameFindings(src.folder).length ? src.folder : null;
  const originalName = nameSecret ? "[name withheld: it held a credential]" : rawOriginal;
  let name: string;
  if (opts.as !== undefined) {
    try {
      assertSafeName(opts.as, "skill name");
    } catch {
      throw refuse(`"${shown(opts.as)}" is not a skill name — lowercase letters, digits and dashes`);
    }
    if (opts.as.length > 64) throw refuse("a skill name is at most 64 characters");
    name = opts.as;
  } else {
    name = nameSecret ? normalizeSkillName(cleanFolder ?? "skill") || "skill" : normalizeSkillName(originalName);
    if (!name) throw refuse("the skill has no name foldrun can use — give it one (as)");
  }

  const hasSidecar = src.files.some((f) => f.path === "agents/openai.yaml");
  const source: SkillSourceKind =
    opts.from ?? (hasSidecar ? "codex" : CLAUDE_FIELDS.some((k) => front[k] !== undefined) || CLAUDE_TEXT.test(skillText) ? "claude" : "plain");

  // The skill's folder as a command run from the agent's folder reaches it:
  // `project/…` for the project (the file tools and the shell both read
  // it), and the library at the relative path the runner gives it in an
  // account folder (runner.ts skillsInScope: `../../../../library/`).
  const base = target === "project" ? `project/skills/${name}` : `../../../../library/skills/${name}`;
  const conversion: SkillConversion[] = [];
  const findings: SkillFinding[] = [];
  const files: DeployFile[] = [];
  const left: string[] = [];
  const oldFolder = src.folder ?? frontName ?? name;
  const pluginSkill = new RegExp(String.raw`\$\{CLAUDE_PLUGIN_ROOT\}/skills/${oldFolder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/|["'\s)\`]|$)`, "gm");

  for (const f of src.files) {
    const asset = isSkillAsset(`skills/${name}/${f.path}`);
    let content = asset ? null : asText(f.bytes);
    const why = whyLeftOut(target, name, f.path, content, asset ? f.bytes.length : undefined);
    // SKILL.md is the skill: one that cannot be kept cannot be imported.
    if (why && f.path === "SKILL.md") throw refuse(`SKILL.md cannot be imported: ${why}`);
    if (why) {
      left.push(f.path);
      conversion.push({ file: f.path, change: "left out", reason: why });
      findings.push({ rule: "import/left-out", level: "confirm", file: f.path, message: `not imported: ${why}` });
      continue;
    }
    // An attachment can be valid UTF-8 too (a PDF, for example). Neither
    // substitutions nor a trailing newline belong in its bytes.
    if (asset) {
      files.push(deployFile(f.path, f.bytes));
      continue;
    }
    content = content!;
    // ${CLAUDE_SKILL_DIR} is the skill's own folder in Claude Code; so is
    // ${CLAUDE_PLUGIN_ROOT}/skills/<this skill>. Here that folder is a path.
    let n = 0;
    content = content.replace(/\$\{CLAUDE_SKILL_DIR\}|\$CLAUDE_SKILL_DIR\b/g, () => (n++, base));
    if (n) conversion.push({ file: f.path, change: `\${CLAUDE_SKILL_DIR} → ${base} (${n}×)`, reason: "Claude Code's name for the skill's folder; in foldrun the folder is this path" });
    let m = 0;
    content = content.replace(pluginSkill, () => (m++, base));
    if (m) conversion.push({ file: f.path, change: `\${CLAUDE_PLUGIN_ROOT}/skills/${nameSecret || (oldFolder && nameFindings(oldFolder).length) ? "<its folder>" : oldFolder} → ${base} (${m}×)`, reason: "the skill's folder inside its Claude Code plugin; in foldrun the folder is this path" });
    // The first few lines by number, the rest counted in one more finding:
    // a file repeating it cannot swell the review or the record.
    const plugin: number[] = [];
    content.split("\n").forEach((l, i) => {
      if (/\$\{?CLAUDE_PLUGIN_ROOT\b/.test(l)) plugin.push(i + 1);
    });
    for (const line of plugin.slice(0, PLUGIN_ROOT_SHOWN)) {
      findings.push({ rule: "import/plugin-root", level: "confirm", file: f.path, line, message: "refers to its Claude Code plugin's folder, which is not imported — what it names will not be there" });
    }
    if (plugin.length > PLUGIN_ROOT_SHOWN) {
      findings.push({ rule: "import/plugin-root", level: "confirm", file: f.path, message: `and ${plugin.length - PLUGIN_ROOT_SHOWN} more lines that refer to its Claude Code plugin's folder` });
    }
    if (f.path === "SKILL.md" && front.name !== name) {
      content = withName(content, name);
      // Read back as the runner will: the name it loads under must be this.
      const back = readSkillFront(content).data.name;
      if (back !== name) throw refuse("SKILL.md's name could not be set — write `name:` on one line and import it again");
      conversion.push({
        file: "SKILL.md",
        change: frontName ? `name: ${originalName} → name: ${name}` : `name: ${name} added`,
        reason: frontName ? "a skill's name is kebab-case, the same as its folder" : "SKILL.md had no name: it takes its folder's",
      });
    }
    // As it is stored: one trailing newline (package.ts writes it so), so
    // the digest is of the bytes that land.
    // One final newline, added when missing; nothing else touched (a TSV's
    // trailing empty field is data).
    if (!content.endsWith("\n")) content += "\n";
    // The converted file meets the target's rules too (a library file may
    // grow past its size by the conversion), so review and plan agree.
    const after = Buffer.byteLength(content) > CONVERTED_MAX ? "larger than an import takes once converted" : whyLeftOut(target, name, f.path, content);
    if (after && f.path === "SKILL.md") throw refuse(`SKILL.md cannot be imported: ${after}`);
    if (after) {
      left.push(f.path);
      conversion.push({ file: f.path, change: "left out", reason: after });
      findings.push({ rule: "import/left-out", level: "confirm", file: f.path, message: `not imported: ${after}` });
      continue;
    }
    files.push({ path: f.path, content });
  }
  if (hasSidecar && !left.includes("agents/openai.yaml")) {
    conversion.push({ file: "agents/openai.yaml", change: "kept as it is", reason: "foldrun reads a Codex skill's agents/openai.yaml: its display name and allow_implicit_invocation" });
  }
  for (const p of skillPortability(front)) conversion.push({ file: "SKILL.md", change: Object.hasOwn(SKILL_FIELDS_KODER_ONLY, p.key) ? `${p.key}: kept, used by the coding agent only` : `${p.key}: kept, not acted on`, reason: p.message });
  if (!skillChooseText(front)) {
    findings.push({ rule: "import/no-description", level: "confirm", file: "SKILL.md", message: "SKILL.md has no description — foldrun does not offer a skill to the model until it has one" });
  }

  for (const f of securityFindings(target, name, files)) findings.push(f);
  // Kept as an importer's note (bound to the digest), so apply still refuses
  // it after the name itself has been redacted.
  if (nameSecret) {
    findings.push({ rule: "import/original-name-secret", level: "block", file: "SKILL.md", message: "its original name holds what looks like a credential — it cannot be imported; rotate the key" });
  }
  const order: Record<SkillFindingLevel, number> = { block: 0, confirm: 1, info: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level] || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.line ?? 0) - (b.line ?? 0));
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.reduce((n, f) => n + Buffer.byteLength(f.content, f.encoding), 0) > CONVERTED_TOTAL_MAX) throw refuse("the files are too large together once converted");

  return {
    source,
    name,
    originalName,
    target,
    findings,
    conversion,
    files,
    left,
    blocked: findings.some((f) => f.level === "block"),
    digest: skillDigest(target, name, files, { source, originalName, notes: findings.filter((f) => f.rule.startsWith("import/")) }),
  };
}

/** The security review of the files that will be written, under the paths
 *  they will have, with nothing in the files able to quiet a finding. Run at
 *  review and again at apply: apply never trusts a review's own verdict. */
function securityFindings(target: SkillTarget, name: string, files: DeployFile[]): SkillFinding[] {
  const prefix = target === "project" ? `skills/${name}/` : `library/skills/${name}/`;
  const scanned = scanFiles(files.map((f) => ({ ...f, path: prefix + f.path })), { untrusted: true, skillImport: true });
  // `curl … | sh` named after "never" in a document is a warning about it,
  // shown, not refused; in a script, or said plainly, it blocks.
  const warnedLine = (text: string): boolean => {
    const at = text.search(/\b(?:curl|wget)\b/);
    const clause = text.slice(0, Math.max(0, at)).split(/[.;!?:]\s|—|\|/).pop() ?? "";
    return at >= 0 && /\b(?:never|don'?t|do\s+not|must\s+not|should\s+not|avoid|instead\s+of|rather\s+than|unsafe|insecure|dangerous)\b/i.test(clause);
  };
  const proseOf = new Map<string, string[]>();
  const warns = (s: ScanFinding): boolean => {
    if (s.rule !== "supply-chain/pipe-to-shell" || !/\.(?:md|markdown|txt)$/i.test(s.file)) return false;
    // Prose lines only: a line inside a code fence is a command, whatever
    // words come before it. Worked out once per file.
    let lines = proseOf.get(s.file);
    if (!lines) {
      let fenced = false;
      lines = (files.find((f) => prefix + f.path === s.file)?.content.split("\n") ?? []).map((l) => {
        if (/^\s*(?:```|~~~)/.test(l)) {
          fenced = !fenced;
          return "";
        }
        return fenced ? `\u0000${l}` : l;
      });
      proseOf.set(s.file, lines);
    }
    const prose = (l: string) => !l.startsWith("\u0000");
    if (s.line) return prose(lines[s.line - 1] ?? "") && warnedLine(lines[s.line - 1] ?? "");
    // The count of the ones past the cap: a warning only if every line in the
    // file that fetches anything is one, else it blocks as said.
    return lines.every((l) => !/\b(?:curl|wget|iwr|irm|Invoke-(?:WebRequest|RestMethod))\b/i.test(l) || (prose(l) && warnedLine(l)));
  };
  return scanned.map((s) => ({ rule: s.rule, level: warns(s) ? "confirm" : importLevel(s), file: s.file.startsWith(prefix) ? s.file.slice(prefix.length) : s.file, ...(s.line ? { line: s.line } : {}), message: s.message }));
}

/** The original name is kept in .import.json: a credential pasted there
 *  (and renamed away in SKILL.md) is still found. */
function nameFindings(originalName: string): SkillFinding[] {
  if (typeof originalName !== "string") return [];
  return scanFiles([{ path: "SKILL.md", content: `name: ${originalName}\n` }], { only: ["secret"], untrusted: true }).map((s) => ({
    rule: s.rule,
    level: "block" as const,
    file: "SKILL.md",
    message: `its original name: ${s.message}`,
  }));
}

/** sha256 over the target, the name and every converted file (sorted
 *  paths, then lengths and bytes): the same skill always gives the same. */
export function skillDigest(
  target: SkillTarget,
  name: string,
  files: DeployFile[],
  meta: { source?: string; originalName?: string; notes?: { rule: string; file: string; line?: number }[] } = {},
): string {
  const h = crypto.createHash("sha256");
  // What .import.json records beside the files is bound too: the source,
  // the original name, and the importer's own notes the person accepted.
  const notes = (meta.notes ?? []).map((n) => `${n.rule}\u0001${n.file}\u0001${n.line ?? ""}`).sort().join("\u0002");
  h.update(`foldrun-skill-import\0${target}\0${name}\0${meta.source ?? ""}\0${meta.originalName ?? ""}\0${notes}\0`);
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const b = fileBytes(f);
    h.update(`${f.path}\0${b.length}\0`);
    h.update(b);
  }
  return h.digest("hex");
}

// ---------------------------------------------------------------- 3. plan

/** Where the skill's folder goes, and the other folders the runner finds a
 *  project's skills in (a name there would clash). The shelf and the folder
 *  above it must be plain folders, checked before anything under them is
 *  listed or read: a linked shelf would lead every read and write out. */
export function skillShelf(tenant: string, where: SkillImportWhere): { root: string; also: string[]; workspace?: string } {
  let out: { root: string; also: string[]; workspace?: string };
  if ("workspace" in where) {
    assertSafeName(where.workspace, "workspace");
    // On a laptop the process is pinned to one folder (FOLDRUN_WORKSPACE)
    // and there is no account to list: that folder is the project.
    let exists = false;
    try {
      const st = fs.lstatSync(workspaceDir(tenant, where.workspace));
      exists = st.isDirectory() && !st.isSymbolicLink();
    } catch {
      exists = false;
    }
    if (!exists) throw refuse(`no project called "${where.workspace}" in this organization`, 404);
    const ws = workspaceDir(tenant, where.workspace);
    // Only skills/ clashes: a run reads no other skill folder of the project
    // (.agents/skills is not deployed), so moving one from there is allowed.
    out = { root: path.join(ws, "skills"), also: [], workspace: where.workspace };
  } else {
    out = { root: libraryDir(tenant, "skills"), also: [] };
  }
  for (const d of [path.dirname(out.root), out.root]) {
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(d);
    } catch {
      // not made yet: made on write
    }
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw refuse(`${path.basename(d)} is not a plain folder — the skill cannot be put there`, 409);
  }
  return out;
}

/** Every entry under a folder that is not a folder, relative: files, links
 *  and anything else (never followed, never read). `problem` names a folder
 *  that could not be listed: what it holds is unknown, so not assumed away. */
function filesUnder(dir: string, strict: boolean): { files: string[]; problem: string | null } {
  const limit: number = SKILL_IMPORT_LIMITS.maxEntries;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return { files: [], problem: null };
  } catch {
    return { files: [], problem: null };
  }
  const files: string[] = [];
  let problem: string | null = null;
  let stop = false;
  let record = 0;
  const walk = (abs: string, rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      problem ??= rel || ".";
      return;
    }
    for (const e of entries) {
      if (problem !== null) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      // More than a skill may hold, or deeper: what it holds is not walked.
      // Without strict (no overwrite) it only has to show the folder is
      // taken: it stops there, the list cut short.
      // The record the import itself writes is not one of the skill's files.
      if (files.length - record >= limit || r.split("/").length > 32) {
        if (strict) problem = `${rel || "."} (more, or deeper, than a skill may hold)`;
        else stop = true;
        return;
      }
      if (stop) return;
      if (e.isDirectory()) walk(path.join(abs, e.name), r);
      else {
        files.push(r);
        if (r === SKILL_IMPORT_RECORD) record = 1;
      }
    }
  };
  walk(dir, "");
  return { files: files.sort(), problem };
}

/**
 * What importing `review` into a project or the library would do. Writes
 * nothing. `installable` says whether apply would go through with these
 * options; `refusal` says why not.
 */
/** A review is a plain object a caller holds: before any file is touched,
 *  its name and paths must be what reviewSkill could have made. */
function assertReviewShape(review: SkillReview): void {
  if (typeof review.name !== "string" || review.name.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(review.name)) throw refuse("the review's skill name is not a skill name", 400);
  if (review.target !== "project" && review.target !== "library") throw refuse("the review's target is neither project nor library", 400);
  if (!Array.isArray(review.files) || !review.files.some((f) => f.path === "SKILL.md")) throw refuse("the review has no SKILL.md", 400);
  // The readers' limits, with room for what conversion adds to a file.
  if (review.files.length > SKILL_IMPORT_LIMITS.maxEntries) throw refuse("the review holds too many files", 400);
  let total = 0;
  for (const f of review.files) {
    const size = typeof f.content === "string" ? Buffer.byteLength(f.content, f.encoding === "base64" ? "base64" : "utf8") : 0;
    if (size > CONVERTED_MAX) throw refuse("a file in the review is too large", 400);
    total += size;
  }
  if (total > CONVERTED_TOTAL_MAX) throw refuse("the review's files are too large together", 400);
  const seen = new Set<string>();
  for (const f of review.files) {
    const parts = typeof f.path === "string" ? f.path.split("/") : [""];
    if (typeof f.content !== "string" || f.content.includes("\u0000") || MISLEADING_NAME.test(f.path) || f.path.startsWith("/") || f.path.includes("\\") || parts.some((c) => c === "" || c === "." || c === "..")) {
      throw refuse(`the review names a path no skill may hold: ${shown(String(f.path))}`, 400);
    }
    const key = f.path.normalize("NFC").toLowerCase();
    if (seen.has(key)) throw refuse(`the review names ${shown(f.path)} twice`, 400);
    seen.add(key);
    const problem = encodingProblem({ ...f, path: `skills/${review.name}/${f.path}` });
    if (problem) throw refuse(`${shown(f.path)}: ${problem}`);
    const bytes = fileBytes(f);
    const compiled = compiledProgram(f.path, bytes);
    if (compiled) throw refuse(`${shown(f.path)} is ${compiled} — a skill brings its source, never a compiled program`);
    const asset = isSkillAsset(`skills/${review.name}/${f.path}`);
    const why = whyLeftOut(review.target, review.name, f.path, f.content, asset ? bytes.length : undefined);
    if (why) throw refuse(`the review names ${shown(f.path)}, which an import does not write: ${why}`, 400);
  }
  // A file that is also a folder, or one folder spelt two ways, cannot be
  // written: refused here, as the read refuses it, not halfway through apply.
  const dirs = new Map<string, string>();
  for (const f of review.files) {
    const parts = f.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      const k = d.normalize("NFC").toLowerCase();
      const was = dirs.get(k);
      if (was !== undefined && was !== d) throw refuse(`the review spells the folder ${shown(d)} two ways`, 400);
      dirs.set(k, d);
    }
  }
  for (const k of dirs.keys()) if (seen.has(k)) throw refuse(`the review names ${shown(dirs.get(k)!)} as both a file and a folder`, 400);
  // The name the runner will load it under is the name the plan checks.
  if (readSkillFront(review.files.find((f) => f.path === "SKILL.md")!.content).data.name !== review.name) {
    throw refuse("the review's SKILL.md does not say name: " + review.name, 400);
  }
}

/** The mode a file ends with: a new one the usual (script 0755, else 0644,
 *  through the umask); a replaced one keeps its own, a script gaining
 *  execute wherever it may be read. Plan and apply both use this. */
function wantedMode(rel: string, mode: number | null): number {
  const code = /(?:^|\/)scripts\//.test(rel);
  return mode === null ? (code ? 0o755 : 0o644) : code ? mode | ((mode & 0o444) >> 2) : mode;
}

/** What each file to be replaced held when the plan read it (sha256), for
 *  apply to refuse one changed since. Not part of the plan's JSON. */
const SEEN: unique symbol = Symbol("skill-import.seen");

export function skillNameCollision(shelf: ReturnType<typeof skillShelf>, name: string, replacing = name) {
  // Another skill of this name in another folder: the runner would see two.
  let otherSkill: string | null = null;
  let unreadable = false;
  // Each skill's SKILL.md read as a plain file (never a link, never a
  // FIFO that would hang the read); one that cannot be read leaves the
  // name's freedom unknown: refused, not assumed.
  for (const root of [shelf.root, ...shelf.also]) {
    const label = root === shelf.root ? "skills" : ".agents/skills";
    let entries: fs.Dirent[] = [];
    try {
      const st = fs.existsSync(root) ? fs.lstatSync(root) : null;
      if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error("not a plain folder");
      entries = st ? fs.readdirSync(root, { withFileTypes: true }) : [];
    } catch {
      unreadable = true;
    }
    for (const e of entries) {
      // A link is followed as the runner follows it (statSync); one that
      // leads nowhere, or out, is read below and refused as unreadable.
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try {
          isDir = fs.statSync(path.join(root, e.name)).isDirectory();
        } catch {
          unreadable = true;
          continue;
        }
      }
      if ((root === shelf.root && e.name === replacing) || otherSkill) continue;
      const flat = !isDir && e.name.endsWith(".md");
      if (!isDir && !flat) continue;
      const file = flat ? path.join(root, e.name) : path.join(root, e.name, "SKILL.md");
      if (!flat && !fs.existsSync(file)) continue;
      try {
        const data = readSkillFront(readPlainText(file, { root, maxBytes: CONVERTED_MAX })).data;
        // Only what the runner loads competes: a file with no description is not a skill to it.
        if (!skillChooseText(data)) continue;
        const n = typeof data.name === "string" && data.name ? data.name : flat ? e.name.slice(0, -3) : e.name;
        if (n === name) otherSkill = flat ? `${label}/${e.name}` : `${label}/${e.name}/SKILL.md`;
      } catch {
        unreadable = true;
      }
    }
  }
  return { otherSkill, unreadable };
}

export function planSkillImport(tenant: string, where: SkillImportWhere, review: SkillReview, opts: { overwrite?: boolean } = {}): SkillImportPlan {
  assertReviewShape(review);
  const target: SkillTarget = "workspace" in where ? "project" : "library";
  if (target !== review.target) throw refuse(`the skill was reviewed for the ${review.target}, not the ${target} — review it again`, 409);
  const shelf = skillShelf(tenant, where);
  const folder = path.join(shelf.root, review.name);
  const listed = filesUnder(folder, opts.overwrite === true);
  const there = listed.files;
  const state = crypto.createHash("sha256").update(`${review.digest}\0`);
  const seenBytes = new Map<string, string>();
  let replacing = 0;
  const added: string[] = [];
  const overwritten: string[] = [];
  const unchanged: string[] = [];
  const blocked: string[] = [];
  for (const f of [...review.files.map((f) => f.path), SKILL_IMPORT_RECORD]) {
    const why = targetProblem(shelf.root, `${review.name}/${f}`);
    if (why) {
      blocked.push(`${f}: ${why}`);
      continue;
    }
    const abs = path.join(folder, f);
    if (!fs.existsSync(abs)) added.push(f);
    else {
      let now: Buffer;
      try {
        now = readPlain(abs, { maxBytes: SKILL_IMPORT_LIMITS.maxFileBytes * 2 });
      } catch {
        blocked.push(`${f}: what is there cannot be read to be put back`);
        continue;
      }
      // Apply holds what it replaces, to put back on failure: bounded here,
      // so a plan that says yes does not fail halfway.
      if ((replacing += now.length) > CONVERTED_TOTAL_MAX) blocked.push(`${f}: the files it would replace are larger than an import may hold to put back`);
      const h = crypto.createHash("sha256").update(now).digest("hex");
      seenBytes.set(f, h);
      state.update(`replace\0${f}\0`).update(h).update("\0");
      // The same bytes but a script not yet executable is a change too (apply
      // adds execute): shown, and bound to the plan.
      const has = fs.lstatSync(abs).mode & 0o7777;
      const needsExec = wantedMode(f, has) !== has;
      if (needsExec) state.update(`chmod\0${f}\0`);
      if (f !== SKILL_IMPORT_RECORD && !needsExec && now.equals(fileBytes(review.files.find((x) => x.path === f)!))) unchanged.push(f);
      else overwritten.push(f);
    }
  }
  const mine = new Set([...review.files.map((f) => f.path), SKILL_IMPORT_RECORD]);
  const kept = there.filter((p) => !mine.has(p));
  const { otherSkill, unreadable } = skillNameCollision(shelf, review.name);
  // An overwrite keeps what the folder holds and the import lacks: those
  // files become part of the installed skill (a helper its SKILL.md runs, an
  // agents/openai.yaml), so they are reviewed with it, at plan and at apply.
  const keptFindings: SkillFinding[] = [];
  let keptUnreviewed: string | null = null;
  if (opts.overwrite && kept.length) {
    const keptFiles: DeployFile[] = [];
    let size = 0;
    for (const k of kept) {
      if (k === SKILL_IMPORT_RECORD) continue;
      try {
        // As bytes, judged as incoming files are: text only if it is UTF-8
        // exactly, and the digest is of the bytes that stay on disk.
        const bytes = readPlain(path.join(folder, k), { root: fs.realpathSync(folder), maxBytes: CONVERTED_MAX });
        const file = deployFile(k, bytes);
        if ((size += bytes.length) > CONVERTED_TOTAL_MAX || compiledProgram(k, bytes) || (file.encoding && !isSkillAsset(`skills/${review.name}/${k}`))) throw new Error("cannot review this file");
        keptFiles.push(file);
        state.update(`keep\0${k}\0`).update(crypto.createHash("sha256").update(bytes).digest("hex")).update("\0");
      } catch {
        keptUnreviewed ??= k;
      }
    }
    const keptSet = new Set(keptFiles.map((f) => f.path));
    for (const f of securityFindings(target, review.name, [...review.files, ...keptFiles])) {
      if (keptSet.has(f.file)) keptFindings.push({ ...f, message: `already in the folder and kept: ${f.message}` });
    }
    for (const f of keptFindings) state.update(`finding\0${f.rule}\0${f.file}\0${f.line ?? ""}\0${f.level}\0`);
  }
  const clash = there.length || otherSkill ? { folder: there.length > 0, otherSkill } : null;
  const dir = target === "project" ? `skills/${review.name}` : `library/skills/${review.name}`;
  let refusal: string | null = null;
  if (review.blocked) {
    const rules = [...new Set(review.findings.filter((f) => f.level === "block").map((f) => f.rule))];
    refusal = `the security review found what a skill must not do (${rules.join(", ")}) — it cannot be imported`;
  } else if (keptFindings.some((f) => f.level === "block")) {
    const rules = [...new Set(keptFindings.filter((f) => f.level === "block").map((f) => f.rule))];
    refusal = `a file already in ${dir}, which an overwrite keeps, does what a skill must not (${rules.join(", ")}) — remove it, or import under a new name (as)`;
  } else if (listed.problem !== null) {
    refusal = `${dir}/${listed.problem} could not be listed, so what an overwrite would keep is unknown — fix the folder, or import under a new name (as)`;
  } else if (keptUnreviewed !== null) {
    refusal = `${dir}/${keptUnreviewed} is already there and would be kept, but cannot be reviewed — remove it, or import under a new name (as)`;
  } else if (blocked.length) {
    refusal = `the skill cannot be written into ${dir}: ${blocked.slice(0, 5).join("; ")}`;
  } else if (unreadable) {
    refusal = `the skills already there could not all be read, so whether "${review.name}" is free cannot be told — fix the folder, or import it under a new name (as)`;
  } else if (otherSkill) {
    refusal = `another skill is already called "${review.name}" (${otherSkill}) — import it under a new name (as)`;
  } else if (clash?.folder && !opts.overwrite) {
    refusal = `${dir} already holds a skill — import it under a new name (as), or overwrite its files (nothing there is deleted)`;
  }
  return {
    source: review.source,
    name: review.name,
    originalName: review.originalName,
    target,
    ...(shelf.workspace ? { workspace: shelf.workspace } : {}),
    dir,
    findings: [...review.findings, ...keptFindings],
    conversion: review.conversion,
    left: review.left,
    blocked: review.blocked || keptFindings.some((f) => f.level === "block"),
    digest: review.digest,
    added,
    overwritten,
    unchanged,
    kept,
    clash,
    planDigest: state.digest("hex"),
    ...{ [SEEN]: seenBytes },
    installable: refusal === null,
    refusal,
  };
}

/** Why a file cannot be written at `rel` under `root`, or null: a link on
 *  the way, a file where a folder is needed, a folder where the file goes. */
export function targetProblem(root: string, rel: string): string | null {
  // The shelf itself and the folder above it: lstat, so a linked shelf is
  // seen for what it is rather than resolved and trusted.
  for (const d of [path.dirname(root), root]) {
    try {
      const st = fs.lstatSync(d);
      if (st.isSymbolicLink() || !st.isDirectory()) return `${path.basename(d)} is not a plain folder`;
    } catch {
      // not made yet: made on write
    }
  }
  if (!landsInside(root, path.join(root, rel), false)) return "it would land outside through a link";
  const parts = rel.split("/");
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return `${parts.slice(0, i + 1).join("/")} is a link`;
    const last = i === parts.length - 1;
    if (!last && !st.isDirectory()) return `${parts.slice(0, i + 1).join("/")} is a file`;
    if (last && st.isDirectory()) return "a folder is there";
    if (last && !st.isFile()) return "something that is not a plain file is there";
  }
  return null;
}

// ---------------------------------------------------------------- 4. apply

/**
 * Install a reviewed skill. Refused (PackageError) when `expect` is not the
 * review's digest (409: what was reviewed is not what would be written),
 * while a blocking finding stands (422), on a name clash without `as` or
 * `overwrite` (409). Never deletes a file. One revision ("import skill
 * <name> from <source>"), and `.import.json` in the skill's folder.
 */
export function applySkillImport(
  tenant: string,
  where: SkillImportWhere,
  review: SkillReview,
  opts: { expect: string; expectPlan?: string; overwrite?: boolean; by?: string; now?: Date },
): SkillImportResult {
  const { plan, record, batch } = prepareSkillWrite(tenant, where, review, opts);
  const revision = commitImport(tenant, where, [batch], { by: opts.by, message: `import skill ${review.name} from ${review.source === "plain" ? "file" : review.source}` });
  return { ...plan, written: batch.written, revision, record };
}

/** One part of an import, checked and ready to write. */
export interface ImportBatch {
  writes: Map<string, { bytes: Buffer; mode: number; executable: boolean }>;
  reviewed: (string | null)[];
  changes: RevisionFile[];
  written: string[];
}

/** Write the parts of an import in one step and one revision: all of them
 *  land, or none does. Nothing is deleted. */
export function commitImport(tenant: string, where: SkillImportWhere, batches: ImportBatch[], opts: { by?: string; message: string }): string {
  const scope = "workspace" in where ? where.workspace : "@library";
  const root = "workspace" in where ? workspaceDir(tenant, scope) : accountDir(tenant);
  const revision = newRevisionId();
  const writes = new Map(batches.flatMap((b) => [...b.writes]));
  const changes = batches.flatMap((b) => b.changes);
  try {
    replaceSource(root, [], [], writes, { tenant, scope, files: changes, rollbackWrites: true, reviewed: batches.flatMap((b) => b.reviewed),
      meta: { by: opts.by ?? "system", message: opts.message, id: revision, operationId: crypto.randomUUID(), commit: null } });
  } catch (err) {
    const cause = err instanceof SourceWriteAborted ? err.cause : err;
    throw new PackageError(`the import could not be written: ${cause instanceof Error ? cause.message : String(cause)}`, 500, { cause: err });
  }
  if ("workspace" in where && changes.length) notifyWorkspaceChanged(tenant, where.workspace, "write");
  return revision;
}

/** Everything applySkillImport checks, and the writes it would make.
 *  `plugin`: the plugin it came in, kept in the skill's record; `leaving`:
 *  files of its last version, recorded until they are removed. */
export function prepareSkillWrite(
  tenant: string,
  where: SkillImportWhere,
  review: SkillReview,
  opts: { expect: string; expectPlan?: string; overwrite?: boolean; by?: string; now?: Date; plugin?: ImportedFrom; leaving?: Record<string, string> },
): { plan: SkillImportPlan; record: SkillImportRecord; batch: ImportBatch } {
  assertReviewShape(review);
  const notes = Array.isArray(review.findings) ? review.findings.filter((f) => typeof f?.rule === "string" && f.rule.startsWith("import/")) : [];
  if (!opts.expect || opts.expect !== skillDigest(review.target, review.name, review.files, { source: review.source, originalName: review.originalName, notes }) || opts.expect !== review.digest) {
    throw refuse("the skill is not the one that was reviewed (its digest differs) — review it again and install what you saw", 409);
  }
  // The verdict is the files', not the review's: scanned again here, so a
  // review whose findings were edited on the way cannot install.
  const fresh = [...securityFindings(review.target, review.name, review.files), ...nameFindings(review.originalName)];
  const noteLevel = (f: SkillFinding): SkillFinding => ({ ...f, level: f.rule === "import/original-name-secret" ? "block" : f.rule.startsWith("import/") ? "confirm" : f.level });
  const checked: SkillReview = {
    ...review,
    findings: [...notes.map(noteLevel), ...fresh],
    blocked: fresh.some((f) => f.level === "block") || notes.some((f) => f.rule === "import/original-name-secret"),
  };
  const plan = planSkillImport(tenant, where, checked, { overwrite: opts.overwrite });
  if (!plan.installable) throw refuse(plan.refusal!, plan.blocked ? 422 : 409);
  if ((opts.expectPlan !== undefined || (opts.overwrite && plan.clash?.folder)) && opts.expectPlan !== plan.planDigest) {
    throw refuse("the folder has changed since the plan, or no plan was given (expectPlan) — plan again and confirm what it shows", 409);
  }

  const record: SkillImportRecord = {
    format: "foldrun-skill-import",
    version: 1,
    source: review.source,
    originalName: review.originalName,
    name: review.name,
    importedAt: (opts.now ?? new Date()).toISOString(),
    ...(opts.by ? { by: opts.by } : {}),
    digest: review.digest,
    accepted: plan.findings.filter((f) => f.level === "confirm").map((f) => ({ rule: f.rule, file: f.file, ...(f.line ? { line: f.line } : {}) })),
    ...(opts.plugin ? { plugin: opts.plugin, files: { ...opts.leaving, ...fileHashes(review.files) } } : {}),
  };
  const all = [...review.files, { path: SKILL_IMPORT_RECORD, content: `${JSON.stringify(record, null, 2)}\n` }];

  // Every file checked by the plan above, then written in one step: each a
  // new file renamed over its name (a link or a second hard link put there
  // since is replaced, never written through), put back on any failure, one
  // revision for all of it. Nothing is deleted. No bundle upkeep runs: a
  // skill's knowledge/ folder is its own, written exactly as reviewed.
  const shelf = "workspace" in where ? path.join(workspaceDir(tenant, where.workspace), "skills") : libraryDir(tenant, "skills");
  const folder = path.join(shelf, review.name);
  const root = "workspace" in where ? workspaceDir(tenant, where.workspace) : accountDir(tenant);
  const writes = new Map<string, { bytes: Buffer; mode: number; executable: boolean }>();
  const reviewed: (string | null)[] = [];
  const changes: RevisionFile[] = [];
  const written: string[] = [];
  const planned = new Set(plan.added);
  // The shelf the plan checked, by identity: a shelf swapped for a link (or
  // another folder) since is refused before each write and each undo.
  fs.mkdirSync(shelf, { recursive: true });
  const pinned = fs.lstatSync(shelf);
  const samePlace = () => {
    const now = fs.lstatSync(shelf);
    return !now.isSymbolicLink() && now.isDirectory() && now.ino === pinned.ino && now.dev === pinned.dev;
  };
  if (pinned.isSymbolicLink() || !pinned.isDirectory()) throw refuse("the skills folder is not a plain folder", 409);
  const realShelf = fs.realpathSync(shelf);
  let held = 0;
  try {
    for (const f of all) {
      const abs = path.join(folder, f.path);
      if (!samePlace() || !landsInside(shelf, abs, false)) throw new Error(`${f.path} would land outside the skills folder`);
      const before = fs.existsSync(abs) ? readPlain(abs, { maxBytes: SKILL_IMPORT_LIMITS.maxFileBytes * 2, root: realShelf }) : null;
      // What is held to put back is bounded like what comes in.
      if (before && (held += before.length) > CONVERTED_TOTAL_MAX) throw new Error("the files it would replace are larger than an import may hold to put back");
      // What the plan approved as new must still be new: another writer
      // got there first, and the import is not an overwrite of theirs.
      if (before !== null && planned.has(f.path)) throw new Error(`${f.path} appeared while the import was being written — import it again`);
      // A file being replaced must still hold what the plan (and the person)
      // saw: one edited since is someone's work, not written over.
      const saw = (plan as SkillImportPlan & { [SEEN]?: Map<string, string> })[SEEN]?.get(f.path);
      if (saw !== undefined && (before === null || crypto.createHash("sha256").update(before).digest("hex") !== saw)) {
        throw new Error(`${f.path} changed while the import was being written — plan again`);
      }
      const mode = before !== null ? fs.lstatSync(abs).mode & 0o7777 : null;
      const after = fileBytes(f);
      // Code is executable where it lives: a skill's scripts/ (store.ts's rule).
      const want = wantedMode(f.path, mode);
      if (before !== null && before.equals(after) && f.path !== SKILL_IMPORT_RECORD && want === mode) continue;
      const rel = path.relative(root, abs);
      reviewed.push(before && crypto.createHash("sha256").update(before).digest("hex"));
      writes.set(rel, { bytes: after, mode: mode === null ? want & ~process.umask() : want, executable: !!(want & 0o111) });
      changes.push(revisionFile(`skills/${review.name}/${f.path}`, before, after));
      written.push(f.path);
    }
  } catch (err) {
    throw new PackageError(`the import could not be written: ${err instanceof Error ? err.message : String(err)}`, 500, { cause: err });
  }
  return { plan, record, batch: { writes, reviewed, changes, written } };
}
