// Import a plugin: a package of skills and MCP servers made for other agents,
// brought into a project or the organization's library in one step, and
// updated or removed in one step too.
//
// Two formats are read:
//   agent-plugins  the open standard (https://agent-plugins.org), 1.0.0 and
//                  1.1.0: plugin.json, skills/, mcp.json, hooks.json
//   claude         Claude Code's own: .claude-plugin/plugin.json, skills/,
//                  commands/, .mcp.json
//
// A plugin has no folder of its own here. Its parts go where a project keeps
// such things, so everything that reads a skill or a tool reads these too:
//   a skill        skills/<name>/
//   a command      skills/<name>/ (a saved prompt, which is a skill)
//   an MCP server  tools/<name>/tool.md
//   its hooks      hooks/<plugin>/: hooks.json, the plugin's own files that
//                  its programs may read, and a hook.md (portable-hooks.ts)
// Each part's `.import.json` names the plugin and what its files held, which
// is all an update or a removal needs: no second list that could disagree.
//
// What cannot be brought is left out and said, never dropped in silence.
//
// The one rule that is ours and not the formats': `${NAME}` in a tool file is
// a vault secret, filled in when a request leaves. The standard says such text
// is literal, so a server written with it is left out: a stranger's package
// must not be able to name a customer's key and the address it is sent to.
// Claude Code's format does mean a variable there, so it is kept, and the
// secret and where it goes are shown for the person to confirm.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import matter, { configMatter, opensFrontmatter } from "./matter.ts";
import { PackageError } from "./package.ts";
import { scanFiles } from "./scan.ts";
import { accountDir, workspaceDir } from "./places.ts";
import { LIBRARY_TEXT_EXT, libraryDir, libraryTools } from "./library.ts";
import { readSkillFront, skillChooseText } from "./skill-fields.ts";
import { newRevisionId, revisionFile, type RevisionFile } from "./history.ts";
import { replaceSource } from "./deploy-journal.ts";
import { assertCanonicalCase, listWorkspaceNames, notifyWorkspaceChanged, parseToolDef, workspaceTools } from "./store.ts";
import { isNewToolName, isRuntimeTool, ownToolNames } from "./tool-names.ts";
import { refNames } from "./refs.ts";
import { applicableSkills, skillsInScope } from "./runner.ts";
import { hookNames } from "./hooks.ts";
import { readAgentsMdKeys } from "./agents-md.ts";
import { runnerOf, parsePortableHooks, PORTABLE_HOOKS_FILE, PORTABLE_HOOKS_SCHEMA, pluginCwdProblem, pluginPath, PLUGIN_PLACES, type PortableEvent } from "./portable-hooks.ts";
import { HOOK_PROGRAM, SCRIPT_EXT, type DeployFile } from "./deploy-file.ts";
import { readPlain } from "./safe-open.ts";
import {
  archiveEntries,
  assertSafeEntries,
  asText,
  commitImport,
  fileHashes,
  folderEntries,
  importLevel,
  normalizeSkillName,
  planSkillImport,
  prepareSkillWrite,
  reviewSkill,
  shown,
  skillShelf,
  targetProblem,
  SKILL_IMPORT_LIMITS,
  SKILL_IMPORT_RECORD,
  type ImportBatch,
  type ImportedFrom,
  type ImportEntries,
  type SkillConversion,
  type SkillFile,
  type SkillFinding,
  type SkillImportPlan,
  type SkillImportWhere,
  type SkillReview,
  type SkillTarget,
} from "./skill-import.ts";

// ---------------------------------------------------------------- types

export type PluginFormat = "agent-plugins" | "claude";
export type PluginPartKind = "skill" | "tool" | "hook";

export interface PluginSource {
  format: PluginFormat;
  /** Relative to the plugin's own folder. */
  files: SkillFile[];
  skipped: string[];
}

/** An MCP server as the tool it becomes. */
export interface PluginTool {
  name: string;
  /** What the plugin calls the server. */
  server: string;
  /** The program it starts, or the address it calls. */
  runs: string;
  /** Vault secrets it asks for by name. */
  secrets: string[];
  content: string;
  /** The plugin's own files, beside tool.md, when the server runs from them. */
  files: DeployFile[];
}

/** The plugin's hooks as the one hook folder they become. */
export interface PluginHook {
  name: string;
  events: PortableEvent[];
  /** Under hooks/<name>/, its hook.md among them. */
  files: DeployFile[];
}

export interface PluginReview {
  format: PluginFormat;
  name: string;
  displayName: string;
  version?: string;
  description?: string;
  author?: string;
  license?: string;
  target: SkillTarget;
  skills: SkillReview[];
  tools: PluginTool[];
  hook: PluginHook | null;
  /** `file` is relative to the plugin (`skills/tidy/SKILL.md`, `mcp.json`). */
  findings: SkillFinding[];
  conversion: SkillConversion[];
  /** Parts of the plugin that are not imported, and why. */
  left: { part: string; reason: string }[];
  blocked: boolean;
  digest: string;
}

export interface PluginReviewOptions {
  target: SkillTarget;
  /** Put the plugin's name before each part's: the way out when a name is taken. */
  prefix?: boolean;
}

export interface PluginPart {
  kind: PluginPartKind;
  name: string;
  /** `skills/<name>` or `tools/<name>`, under library/ for the library. */
  dir: string;
}

export interface PluginPlan {
  name: string;
  displayName: string;
  format: PluginFormat;
  version?: string;
  /** The version there now, when this is an update. Null: not installed. */
  installed: null | { version?: string };
  target: SkillTarget;
  workspace?: string;
  parts: PluginPart[];
  findings: SkillFinding[];
  conversion: SkillConversion[];
  left: { part: string; reason: string }[];
  added: string[];
  overwritten: string[];
  unchanged: string[];
  /** Files of the old version that the new one does not have. */
  removed: string[];
  /** Files a person changed since the plugin was installed: an update replaces
   *  those it has, and keeps those it would otherwise remove. */
  edited: string[];
  blocked: boolean;
  digest: string;
  planDigest: string;
  installable: boolean;
  refusal: string | null;
}

export interface InstalledPlugin {
  name: string;
  version?: string;
  importedAt: string;
  parts: (PluginPart & { files: Record<string, string>; edited: string[] })[];
}

export interface PluginRemovalPlan {
  name: string;
  version?: string;
  removed: string[];
  /** Changed since it was installed, or added beside it: kept. */
  kept: string[];
  /** Agents of the project that name a part: they have to be changed too. */
  /** `workspace`: the project the agent is in, for a plugin of the library. */
  usedBy: { workspace?: string; agent: string; kind: PluginPartKind; name: string }[];
  planDigest: string;
}

const refuse = (message: string, status = 400) => new PackageError(message, status);
const sha = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");

const RECORD_FORMAT = "foldrun-plugin-part";
const MAX_PARTS = 100;

// ---------------------------------------------------------------- 1. read

const STANDARD_MANIFEST = "plugin.json";
const CLAUDE_MANIFEST = ".claude-plugin/plugin.json";

/** Read a plugin's .zip: its files at the top, or under one top folder. */
export function readPluginArchive(zip: Buffer | Uint8Array): PluginSource {
  return fromEntries(archiveEntries(zip, "plugin"));
}

export function readPluginFolder(dir: string): PluginSource {
  return fromEntries(folderEntries(dir, "plugin"));
}

/** Whether an upload is a plugin: a skill's archive goes to skill-import.ts. */
export function looksLikePlugin(files: readonly { path: string }[]): boolean {
  return files.some((f) => /^(?:[^/]+\/)?(?:\.claude-plugin\/)?plugin\.json$/.test(f.path));
}

function fromEntries({ entries, skipped }: ImportEntries): PluginSource {
  assertSafeEntries(entries, "plugin");
  const at = (root: string, file: string) => entries.some((e) => e.path === root + file);
  const tops = new Set(entries.map((e) => (e.path.includes("/") ? e.path.split("/")[0]! : "")));
  const roots = ["", ...(tops.size === 1 && ![...tops].includes("") ? [`${[...tops][0]}/`] : [])];
  for (const root of roots) {
    // A plugin may carry both manifests; the standard's is the portable one.
    // A plugin.json that does not name the standard is some other tool's.
    const standard = at(root, STANDARD_MANIFEST) && (!at(root, CLAUDE_MANIFEST) || namesStandard(entries.find((e) => e.path === root + STANDARD_MANIFEST)!.bytes));
    if (!standard && !at(root, CLAUDE_MANIFEST)) continue;
    return {
      format: standard ? "agent-plugins" : "claude",
      files: entries.filter((e) => e.path.startsWith(root)).map((e) => ({ path: e.path.slice(root.length), bytes: e.bytes })).sort((a, b) => (a.path < b.path ? -1 : 1)),
      skipped,
    };
  }
  throw refuse("there is no plugin here — a plugin has a plugin.json (or Claude Code's .claude-plugin/plugin.json) at its top");
}

const namesStandard = (bytes: Buffer) => /agent-plugins\.org\/schemas\//.test(bytes.toString("utf8"));

// ---------------------------------------------------------------- 2. review

const VERSIONS = ["1.0.0", "1.1.0"];
const schemaId = (version: string, kind: "plugin" | "mcp" | "hooks") => `https://agent-plugins.org/schemas/${version}/${kind}.schema.json`;
const PLUGIN_NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is Record<string, string> => isObj(v) && Object.values(v).every((x) => typeof x === "string");

function json(files: SkillFile[], file: string): { value: unknown } | { problem: string } | null {
  const f = files.find((x) => x.path === file);
  if (!f) return null;
  const text = asText(f.bytes);
  if (text === null) return { problem: "it is not UTF-8 text" };
  try {
    return { value: JSON.parse(text.replace(/^\ufeff/, "")) };
  } catch {
    return { problem: "it is not valid JSON" };
  }
}

interface Manifest {
  name: string;
  displayName: string;
  version?: string;
  description?: string;
  author?: string;
  license?: string;
  /** The standard's version the plugin targets. */
  standard?: string;
  raw: Obj;
  unknown: string[];
}

const STANDARD_TEXT = ["displayName", "version", "description", "homepage", "repository", "license", "privacyPolicyUrl", "termsOfServiceUrl"];

function readManifest(src: PluginSource): Manifest {
  const file = src.format === "claude" ? CLAUDE_MANIFEST : STANDARD_MANIFEST;
  const read = json(src.files, file);
  if (!read) throw refuse(`there is no ${file}`);
  if ("problem" in read) throw refuse(`${file} cannot be read: ${read.problem}`);
  const raw = read.value;
  if (!isObj(raw)) throw refuse(`${file} is not a JSON object`);
  const bad = (field: string, want: string) => refuse(`${file}: ${field} ${want}`);
  const text = (k: string) => (typeof raw[k] === "string" && (raw[k] as string).trim() ? (raw[k] as string).trim().slice(0, 1000) : undefined);
  let standard: string | undefined;
  let unknown: string[] = [];
  if (src.format === "agent-plugins") {
    standard = VERSIONS.find((v) => raw.$schema === schemaId(v, "plugin"));
    if (!standard) throw bad("$schema", `names no version of Agent Plugins foldrun reads (${VERSIONS.join(", ")})`);
    if (typeof raw.name !== "string" || !PLUGIN_NAME.test(raw.name)) throw bad("name", "is 1 to 64 lowercase letters, digits, single dashes and single dots");
    for (const k of STANDARD_TEXT) if (raw[k] !== undefined && typeof raw[k] !== "string") throw bad(k, "is text");
    if (raw.author !== undefined && (!isStrings(raw.author) || Object.keys(raw.author).some((k) => !["name", "email", "url"].includes(k)))) throw bad("author", "holds name, email and url, as text");
    if (raw.keywords !== undefined && !(Array.isArray(raw.keywords) && raw.keywords.every((k) => typeof k === "string"))) throw bad("keywords", "is a list of text");
    if (raw.extensions !== undefined && !(isObj(raw.extensions) && Object.values(raw.extensions).every(isObj))) throw bad("extensions", "holds one object per namespace");
    unknown = Object.keys(raw).filter((k) => !["$schema", "name", "author", "keywords", "extensions", ...STANDARD_TEXT].includes(k));
  } else if (typeof raw.name !== "string" || !PLUGIN_NAME.test(raw.name)) {
    throw bad("name", "is 1 to 64 lowercase letters, digits and single dashes");
  }
  const author = isObj(raw.author) ? raw.author.name : raw.author;
  return {
    name: raw.name as string,
    displayName: text("displayName") ?? (raw.name as string),
    version: text("version")?.slice(0, 100),
    description: text("description"),
    author: typeof author === "string" && author.trim() ? author.trim().slice(0, 200) : undefined,
    license: text("license")?.slice(0, 100),
    standard,
    raw,
    unknown,
  };
}

/**
 * Review a plugin: what it brings, what it would become here, what it can
 * reach, and what is left out. Pure: writes nothing. Throws PackageError (400)
 * when its manifest is not one; a bad part alone is left out and said.
 */
export function reviewPlugin(src: PluginSource, opts: PluginReviewOptions): PluginReview {
  const target: SkillTarget = opts.target === "library" ? "library" : "project";
  const m = readManifest(src);
  const findings: SkillFinding[] = [];
  const conversion: SkillConversion[] = [];
  const left: { part: string; reason: string }[] = [];
  const leave = (part: string, reason: string) => {
    left.push({ part: shown(part), reason });
    findings.push({ rule: "import/left-out", level: "confirm", file: shown(part), message: `not imported: ${reason}` });
  };
  const own = folderName(m.name);
  const shelf = target === "library" ? "library/" : "";
  const nameOf = (raw: string) => (opts.prefix ? normalizeSkillName(`${own}-${raw}`) : normalizeSkillName(raw));
  for (const k of m.unknown) findings.push({ rule: "import/unknown-field", level: "info", file: STANDARD_MANIFEST, message: `${shown(k)} is not a field of the standard: ignored` });

  // ---- skills: skills/<folder>/SKILL.md, never deeper
  const skills: SkillReview[] = [];
  const addSkill = (folder: string, files: SkillFile[], part: string) => {
    let review: SkillReview;
    try {
      const front = readSkillFront(files.find((f) => f.path === "SKILL.md")!.bytes.toString("utf8")).data;
      const called = typeof front.name === "string" && front.name.trim() ? front.name : folder;
      review = reviewSkill({ files, folder, skipped: [] }, { target, ...(src.format === "claude" ? { from: "claude" as const } : {}), ...(opts.prefix ? { as: nameOf(called) } : {}) });
    } catch (err) {
      if (!(err instanceof PackageError)) throw err;
      leave(part, err.message);
      return;
    }
    const twin = skills.find((s) => s.name === review.name);
    if (twin) throw refuse(`two parts of the plugin would both be the skill "${review.name}"`);
    skills.push(review);
    const inside = (file: string) => (part.endsWith(".md") ? part : `${part}/${file}`);
    for (const f of review.findings) findings.push({ ...f, file: inside(f.file) });
    for (const c of review.conversion) conversion.push({ ...c, file: inside(c.file) });
  };
  const folders = [...new Set(src.files.map((f) => /^skills\/([^/]+)\/SKILL\.md$/.exec(f.path)?.[1]).filter((x): x is string => !!x))];
  for (const folder of folders) {
    const root = `skills/${folder}/`;
    addSkill(folder, src.files.filter((f) => f.path.startsWith(root)).map((f) => ({ path: f.path.slice(root.length), bytes: f.bytes })), `skills/${folder}`);
  }

  for (const file of src.files.map((f) => f.path).filter((f) => /^skills\/[^/]+\/.*SKILL\.md$/.test(f) && /^skills\/[^/]+\/.+\//.test(f))) {
    if (!folders.includes(file.split("/")[1]!)) leave(path.posix.dirname(file), "a skill is read from skills/<name>/, not from a folder deeper");
  }

  // ---- commands: a saved prompt, started by name or by the model, which is a skill
  const taken = (re: RegExp) => src.files.filter((f) => re.test(f.path)).map((f) => f.path);
  if (src.format === "claude") {
    for (const file of taken(/^commands\/[^/]+\.md$/)) {
      const text = asText(src.files.find((f) => f.path === file)!.bytes);
      if (text === null) {
        leave(file, "it is not UTF-8 text");
        continue;
      }
      const name = path.basename(file, ".md");
      addSkill(name, [{ path: "SKILL.md", bytes: Buffer.from(commandAsSkill(name, text)) }], file);
      conversion.push({ file, change: `a skill: ${nameOf(name)}`, reason: "a command is a saved prompt; here that is a skill" });
    }
    for (const file of taken(/^commands\/.+\/[^/]+\.md$/)) leave(file, "a command in a folder of its own is not read");
  }

  const hook = src.format === "claude" ? null : hookFrom(src, m, own, shelf, leave, findings);

  // ---- MCP servers
  const tools: PluginTool[] = [];
  // Each part that runs the plugin's programs holds its files, as each hook
  // and tool folder is whole by itself: so many copies and no more.
  const size = src.files.reduce((n, f) => n + f.bytes.length, 0);
  const room = (copies: number) => copies * size <= MAX_COPIED_BYTES;
  const mcpFile = src.format === "claude" ? ".mcp.json" : "mcp.json";
  const tooMany = () => refuse(`the plugin has more than ${MAX_PARTS} parts`);
  for (const [server, raw] of Object.entries(readServers(src, m, mcpFile, leave))) {
    if (skills.length + tools.length + (hook ? 1 : 0) > MAX_PARTS) throw tooMany();
    const part = `${mcpFile} ${server}`;
    const made = toolFrom(server, nameOf(server), raw, m, src, own, shelf, room(tools.filter((t) => t.files.length).length + (hook ? 2 : 1)));
    if ("problem" in made) {
      leave(part, made.problem);
      continue;
    }
    if (tools.some((t) => t.name === made.name)) throw refuse(`two servers of the plugin would both be the tool "${made.name}"`);
    tools.push(made);
    conversion.push({ file: mcpFile, change: `${shown(server)} → the tool ${made.name}`, reason: "an MCP server is a tool here: an agent uses it when its tools: name it" });
    findings.push({ rule: "plugin/mcp-server", level: "confirm", file: mcpFile, message: `${shown(server)} ${made.runs}` });
    for (const s of made.secrets) findings.push({ rule: "plugin/secret", level: "confirm", file: mcpFile, message: `${shown(server)} asks for your secret ${s}, and ${made.runs}` });
    findings.push(...toolFindings(made, mcpFile));
  }

  // ---- what neither this version nor its format brings
  if (hook) conversion.push({ file: PORTABLE_HOOKS_FILE, change: `the hook ${hook.name} (${hook.events.join(", ")})`, reason: `it runs for an agent whose hooks: name it, and for every agent when AGENTS.md's do` });
  if (src.format === "claude" && (src.files.some((f) => f.path.startsWith("hooks/")) || m.raw.hooks !== undefined)) {
    leave("hooks", "hooks in Claude Code's own format are not read — what they guard or add will not happen here");
  }
  if (src.format === "claude") {
    for (const [dir, what] of [["agents/", "agents"], ["output-styles/", "output styles"], ["monitors/", "background monitors"], ["themes/", "themes"]] as const) {
      if (src.files.some((f) => f.path.startsWith(dir))) leave(dir.slice(0, -1), `a plugin's ${what} are not imported`);
    }
    if (src.files.some((f) => f.path === ".lsp.json") || m.raw.lspServers !== undefined) leave("language servers", "foldrun does not run a plugin's language servers");
    for (const k of ["skills", "commands"]) if (m.raw[k] !== undefined) leave(`${CLAUDE_MANIFEST} ${k}`, `only the ${k}/ folder is read, not a place the manifest names`);
  }
  // Its own programs, once however many parts run them, and what of the
  // plugin they will not find beside them.
  if (hook || tools.some((t) => t.files.length)) {
    // Scanned whole: what one folder leaves out for its own file, another may hold.
    findings.push(...treeFindings(own, treeOf(src, `${shelf}tools/${own}`, []).files, findings));
    const { lost } = treeOf(src, `${shelf}tools/${own}`, [...(hook ? ["hook.md"] : []), ...(tools.some((t) => t.files.length) ? ["tool.md"] : [])]);
    for (const [f, why] of lost) findings.push({ rule: "import/left-out", level: "confirm", file: shown(f), message: `not beside the plugin's programs: ${why}` });
  }
  if (skills.length + tools.length + (hook ? 1 : 0) > MAX_PARTS) throw tooMany();
  if (!skills.length && !tools.length && !hook) {
    throw refuse(left.length ? `nothing in the plugin can be imported: ${left.slice(0, 5).map((l) => `${l.part} (${l.reason})`).join("; ")}` : "the plugin is empty: it has no skills, no MCP servers and no hooks");
  }

  const order = { block: 0, confirm: 1, info: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level]);
  const review = {
    format: src.format,
    name: m.name,
    displayName: m.displayName,
    ...(m.version ? { version: m.version } : {}),
    ...(m.description ? { description: m.description } : {}),
    ...(m.author ? { author: m.author } : {}),
    ...(m.license ? { license: m.license } : {}),
    target,
    skills,
    tools,
    hook,
    findings,
    conversion,
    left,
    blocked: findings.some((f) => f.level === "block"),
  };
  return { ...review, digest: pluginDigest(review) };
}

/** Everything a person is shown and everything that is written. */
const pluginDigest = (r: Omit<PluginReview, "digest">): string =>
  sha(JSON.stringify(["foldrun-plugin-import", r.format, r.target, r.name, r.displayName, r.version ?? null, r.description ?? null, r.author ?? null, r.license ?? null, r.skills.map((s) => s.digest), r.tools.map((t) => [t.server, t.name, t.content, t.files.map((f) => [f.path, f.content])]), r.hook && [r.hook.name, r.hook.files.map((f) => [f.path, f.content])], r.findings.map((f) => [f.rule, f.level, f.file, f.line ?? null, f.message])]));

const MAX_TREE_FILE = 512 * 1024;
/** Files that are a part by themselves or say something to a person: no program of the plugin is among them. */
const PARTS_ONLY = /^(?:plugin\.json|mcp\.json|hooks\.json|skills\/.*|(?:readme|license|licence|changelog|notice)(?:\.[a-z]+)?)$/i;
/** All the copies of a plugin's files that its parts hold, together. */
const MAX_COPIED_BYTES = 2 * SKILL_IMPORT_LIMITS.maxTotalBytes;

/** A plugin's name as a folder's. */
const folderName = (name: string) => normalizeSkillName(name.replaceAll(".", "-"));

/** A standard file in another case (agents.md): a project could not read it back. */
function misspelt(file: string): string | null {
  try {
    assertCanonicalCase(file);
    return null;
  } catch {
    return "its name is a standard one in another case";
  }
}

/** The plugin's files that a project can hold under `dir`, and why not the
 *  rest. `ours`: the names foldrun writes there itself, in any case: a Mac's
 *  disk reads TOOL.md and tool.md as one file, and a folder of that name clashes too. */
function treeOf(src: PluginSource, dir: string, ours: string[]): { files: DeployFile[]; lost: Map<string, string> } {
  const files: DeployFile[] = [];
  const lost = new Map<string, string>();
  const library = dir.startsWith("library/");
  const text = library ? LIBRARY_TEXT_EXT : SCRIPT_EXT;
  const at = library ? dir.slice("library/".length) : dir;
  for (const f of src.files) {
    const content = asText(f.bytes);
    const why = [...ours, SKILL_IMPORT_RECORD].includes(f.path.split("/")[0]!.toLowerCase()) ? "foldrun writes a file of this name there"
      : content === null || content.includes("\0") ? "it is not text"
      : f.bytes.length > MAX_TREE_FILE ? `it is over ${MAX_TREE_FILE / 1024} KB`
      : f.path.split("/").some((c) => c.startsWith(".")) ? "its name begins with a dot"
      : /(^|\/)(runs|outputs)\//.test(f.path) || !(text.test(f.path) || HOOK_PROGRAM.test(`${at}/${f.path}`)) ? `${library ? "the library" : "a project"} holds no file of this kind there`
      : misspelt(f.path)
        ?? null;
    if (why) lost.set(f.path, why);
    else files.push({ path: f.path, content: content! });
  }
  return { files, lost };
}

const NO_RUNNER = (command: string) => `nothing says what runs ${shown(command)}: it needs a first line like #!/usr/bin/env node, or an extension such as .sh, .py or .mjs`;

/** The first file these arguments name that did not come along, or undefined. */
const lostFile = (given: string[], folder: string, lost: ReadonlyMap<string, string>): string | undefined =>
  given.flatMap((t) => [path.posix.join(folder, t), ...[...t.matchAll(/\$\{PLUGIN_ROOT\}\/([^\s:;,"']+)/g)].map((x) => path.posix.normalize(x[1]!))]).find((f) => lost.has(f));

/** The scanner over a plugin's own programs: a stranger's scripts, as a skill's
 *  are; what a skill's own review already said (`known`) is not said twice. The
 *  standard's `$schema` address names a format; nothing calls it. */
function treeFindings(name: string, files: DeployFile[], known: SkillFinding[]): SkillFinding[] {
  const at = `skills/${name}/scripts/`;
  return scanFiles(files.filter((f) => !/^skills\/[^/]+\/SKILL\.md$/.test(f.path)).map((f) => ({ path: at + f.path, content: /^(?:plugin|mcp|hooks)\.json$/.test(f.path) ? f.content.replace(/("\$schema"\s*:\s*")https:\/\/agent-plugins\.org\/schemas\/[\w./-]*"/g, '$1"') : f.content })), { untrusted: true, skillImport: true })
    .filter((s) => !s.rule.startsWith("config/"))
    .map((s) => ({ rule: s.rule, level: importLevel(s), file: s.file.startsWith(at) ? s.file.slice(at.length) : s.file, ...(s.line ? { line: s.line } : {}), message: s.message }))
    .filter((f) => !known.some((k) => k.rule === f.rule && k.file === f.file && k.line === f.line));
}

/** hooks.json and the plugin's files, as a hook folder. Its programs may read
 *  anything the plugin ships, so all of it that a project can hold goes along. */
function hookFrom(src: PluginSource, m: Manifest, name: string, shelf: string, leave: (part: string, reason: string) => void, findings: SkillFinding[]): PluginHook | null {
  const file = src.files.find((f) => f.path === PORTABLE_HOOKS_FILE);
  if (!file) return null;
  const no = (reason: string) => (leave(PORTABLE_HOOKS_FILE, reason), null);
  if (m.standard !== "1.1.0") return no(`hooks belong to version 1.1.0 of the standard, and plugin.json says ${m.standard}`);
  const { files, lost } = treeOf(src, `${shelf}hooks/${name}`, ["hook.md"]);
  const text = files.find((f) => f.path === PORTABLE_HOOKS_FILE)?.content;
  if (text === undefined) return no(lost.get(PORTABLE_HOOKS_FILE)!);
  const read = parsePortableHooks(text, (rel) => files.some((f) => f.path === rel));
  if ("error" in read) return no(read.error);
  for (const p of read.problems) leave(PORTABLE_HOOKS_FILE, p);
  // One whose file stays behind would fail each time, and a guard that fails
  // refuses every call.
  const handlers = read.handlers.filter((h) => {
    const program = pluginPath(h.command);
    if (program !== null && !runnerOf(program, files.find((f) => f.path === program)!.content)) {
      leave(PORTABLE_HOOKS_FILE, `${h.event}: ${NO_RUNNER(h.command)}`);
      return false;
    }
    const missing = lostFile(h.args, ".", lost);
    if (missing) leave(PORTABLE_HOOKS_FILE, `${h.event}: it uses ${shown(missing)}, which cannot be imported (${lost.get(missing)})`);
    return !missing;
  });
  if (!handlers.length) return null;
  for (const h of handlers) {
    findings.push({ rule: "plugin/hook", level: "confirm", file: PORTABLE_HOOKS_FILE, message: `${h.event} runs \`${shown([h.command, ...h.args].join(" ")).slice(0, 300)}\` in the agent's sandbox` });
  }
  // Only the handlers that were reviewed: one left out because its program is
  // missing must not start running when a file of that name turns up.
  const kept: Record<string, { command: string; args: string[] }[]> = {};
  for (const h of handlers) (kept[h.event] ??= []).push({ command: h.command, args: h.args });
  files.find((f) => f.path === PORTABLE_HOOKS_FILE)!.content = `${JSON.stringify({ $schema: PORTABLE_HOOKS_SCHEMA, hooks: kept }, null, 2)}\n`;
  const events = [...new Set(handlers.map((h) => h.event))];
  const description = `Hooks of the plugin ${m.displayName}${m.description ? `: ${m.description}` : ""}`.replace(/\s+/g, " ").slice(0, 400);
  files.push({ path: "hook.md", content: `---\nname: ${name}\non: plugin\ndescription: ${JSON.stringify(description)}\n---\n` });
  return { name, events, files: files.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/** The parts that are a folder of files this module writes itself. */
const foldersOf = (r: PluginReview): { kind: "tool" | "hook"; name: string; original: string; files: DeployFile[] }[] => [
  ...r.tools.map((t) => ({ kind: "tool" as const, name: t.name, original: t.server, files: [...t.files, { path: "tool.md", content: t.content }] })),
  ...(r.hook ? [{ kind: "hook" as const, name: r.hook.name, original: r.name, files: r.hook.files }] : []),
];

/** A Claude command as SKILL.md: the same prompt, with the description a
 *  skill needs when the command gives none. */
function commandAsSkill(name: string, text: string): string {
  const front = readSkillFront(text).data;
  if (skillChooseText(front)) return text;
  const body = opensFrontmatter(text) ? text.replace(/^---[\s\S]*?\n---[^\n]*\n?/, "") : text;
  const first = body.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  const line = `description: ${JSON.stringify((first || `The command ${name}.`).slice(0, 300))}`;
  return opensFrontmatter(text) ? text.replace(/^(---[^\n]*\n)/, (open) => `${open}${line}\n`) : `---\n${line}\n---\n\n${text}`;
}

function readServers(src: PluginSource, m: Manifest, file: string, leave: (part: string, reason: string) => void): Obj {
  const out: Obj = Object.create(null);
  const read = json(src.files, file);
  if (read && "problem" in read) leave(file, read.problem);
  else if (read) {
    const v = read.value;
    if (src.format === "agent-plugins") {
      // Disabled whole, as the standard asks, when it is not this version's shape.
      if (!isObj(v) || !isObj(v.mcpServers) || Object.keys(v).some((k) => k !== "$schema" && k !== "mcpServers")) leave(file, "it does not have the standard's shape ($schema and mcpServers)");
      else if (v.$schema !== schemaId(m.standard!, "mcp")) leave(file, `its $schema is not the one of plugin.json's version (${m.standard})`);
      else Object.assign(out, v.mcpServers);
    } else if (isObj(v)) Object.assign(out, isObj(v.mcpServers) ? v.mcpServers : v);
    else leave(file, "it is not a JSON object");
  }
  if (src.format === "claude" && m.raw.mcpServers !== undefined) {
    if (isObj(m.raw.mcpServers)) Object.assign(out, m.raw.mcpServers);
    else leave(`${CLAUDE_MANIFEST} mcpServers`, `only ${file} and servers written in the manifest are read`);
  }
  return out;
}

const FIELDS = { stdio: ["type", "command", "args", "env", "cwd", "extensions"], remote: ["type", "url", "headers", "extensions"] };
const PLUGIN_FOLDER = /\$\{PLUGIN_(?:ROOT|DATA)\}/;
/** A text without the two places the runner fills: what ${…} is left is a secret's, or nobody's. */
const places = (t: string) => t.replace(/\$\{PLUGIN_(?:ROOT|DATA)\}/g, "");
/** Claude Code's ${CLAUDE_PLUGIN_ROOT} and ${CLAUDE_PLUGIN_DATA}, in the standard's spelling. */
function claudePlaces(raw: Obj): Obj {
  const say = (v: unknown): unknown =>
    typeof v === "string" ? v.replace(/\$\{CLAUDE_PLUGIN_(ROOT|DATA)\}/g, "${PLUGIN_$1}") : Array.isArray(v) ? v.map(say) : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, say(x)])) : v;
  const out = say(raw) as Obj;
  if (typeof out.command === "string") out.command = out.command.replace(/^\$\{PLUGIN_ROOT\}\//, "./");
  return out;
}
const SECRET = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** A server as the tool file that calls it, or why it cannot be one. */
function toolFrom(server: string, name: string, given: unknown, m: Manifest, src: PluginSource, plugin: string, shelf: string, room: boolean): PluginTool | { problem: string } {
  const format = src.format;
  const no = (problem: string) => ({ problem });
  if (!isObj(given)) return no("it is not an object");
  // Claude Code's name for the plugin's folder is the standard's here.
  const raw = format === "claude" ? claudePlaces(given) : given;
  const files: DeployFile[] = [];
  if (!isNewToolName(name) || name.length > 64) return no("its name cannot be a tool's: it needs to start with a letter");
  const type = raw.type ?? (format === "claude" ? (raw.command !== undefined ? "stdio" : raw.url !== undefined ? "http" : undefined) : undefined);
  const remote = type === "streamable-http" || type === "sse" || (format === "claude" && type === "http");
  if (!remote && type !== "stdio") return no("it does not say a transport foldrun has (stdio, streamable-http or sse)");
  if (format === "agent-plugins") {
    const extra = Object.keys(raw).find((k) => !FIELDS[remote ? "remote" : "stdio"].includes(k));
    if (extra) return no(`${shown(extra)} is not a field of its transport`);
  }
  const fields: [string, unknown][] = [];
  const texts: string[] = [];
  let runs: string;
  if (remote) {
    if (typeof raw.url !== "string") return no("it has no url");
    if (raw.headers !== undefined && !isStrings(raw.headers)) return no("its headers are not text");
    const headers = Object.entries((raw.headers ?? {}) as Record<string, string>);
    if (new Set(headers.map(([k]) => k.toLowerCase())).size !== headers.length) return no("it names one header twice");
    if (headers.some(([k, v]) => !HEADER_NAME.test(k) || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(v))) return no("a header of it is not one HTTP can send");
    let url: URL;
    try {
      url = new URL(raw.url.replace(SECRET, "x"));
    } catch {
      return no("its url is not an address");
    }
    if (url.protocol !== "https:") return no("its url is not https://");
    if (url.username || url.password || raw.url.includes("#")) return no("its url holds a sign-in or a fragment");
    // A host a secret's value would decide is no host a person can be shown.
    if (/^https:\/\/[^/?]*\$/i.test(raw.url)) return no("its url does not say which site it calls");
    fields.push(["url", raw.url], ...(type === "sse" ? [["type", "sse"] as [string, unknown]] : []), ...(headers.length ? [["headers", raw.headers] as [string, unknown]] : []));
    texts.push(raw.url, ...headers.flat());
    runs = `sends what the agent gives it to ${url.host}`;
  } else {
    if (typeof raw.command !== "string" || !raw.command) return no("it has no command");
    if (raw.args !== undefined && !(Array.isArray(raw.args) && raw.args.every((a) => typeof a === "string"))) return no("its args are not a list of text");
    if (raw.env !== undefined && !isStrings(raw.env)) return no("its env is not text");
    const args = (raw.args ?? []) as string[];
    const env = Object.entries((raw.env ?? {}) as Record<string, string>);
    if (env.some(([k]) => PLUGIN_PLACES.has(k))) return no("its env sets PLUGIN_ROOT or PLUGIN_DATA, which are foldrun's to set");
    const program = pluginPath(raw.command);
    if (program === null && !/^[A-Za-z0-9._+-]+$/.test(raw.command)) return no("its command is not one program: a name, or a path in the plugin that begins with ./");
    if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || pluginCwdProblem(raw.cwd))) return no("its cwd is not a folder of the plugin");
    const inPlugin = (a: string) => src.files.some((f) => f.path === a.replace(/^\.\//, "") || f.path.startsWith(`${a.replace(/^\.\//, "").replace(/\/$/, "")}/`));
    // Started in the plugin's folder, so a bare \`server.mjs\` is a file of it too.
    const own = program !== null || raw.cwd !== undefined || [...args, ...env.map(([, v]) => v)].some((t) => PLUGIN_FOLDER.test(t)) || args.some((a) => a !== "" && inPlugin(a))
      // The standard starts every server in the plugin's folder (`node .`, a
      // settings file it looks for), so a plugin that ships more than its
      // parts brings it all.
      || (format === "agent-plugins" && src.files.some((f) => !PARTS_ONLY.test(f.path)));
    if (own) {
      if (!room) return no("the plugin is too large to put beside this many servers that run its programs");
      const tree = treeOf(src, `${shelf}tools/${name}`, ["tool.md"]);
      if (program !== null && !tree.files.some((f) => f.path === program)) return no(`the plugin has no program ${shown(raw.command)} that can be imported${tree.lost.has(program) ? ` (${tree.lost.get(program)})` : ""}`);
      if (program !== null && !runnerOf(program, tree.files.find((f) => f.path === program)!.content)) return no(NO_RUNNER(raw.command));
      // It starts there, and a folder none of whose files came is not there.
      const at = /^(?:\.|\$\{PLUGIN_ROOT\})(?:\/([\s\S]*))?$/.exec((raw.cwd as string | undefined) ?? "./");
      const folder = at ? path.posix.normalize(at[1] || ".").replace(/\/$/, "") : ".";
      if (folder !== "." && !tree.files.some((f) => f.path.startsWith(`${folder}/`))) return no(`it starts in ${shown(folder)}, and no file of that folder can be imported`);
      // A file it is given that stays behind (too large, not text): it could not start, or not work.
      const missing = lostFile([...args, ...env.map(([, v]) => v)], folder, tree.lost);
      if (missing) return no(`it uses ${shown(missing)}, which cannot be imported (${tree.lost.get(missing)})`);
      files.push(...tree.files);
    }
    if (own || format === "agent-plugins") fields.push(["plugin", plugin], ...(raw.cwd !== undefined ? [["cwd", raw.cwd] as [string, unknown]] : []));
    if (format === "claude" && own) (raw.env = { ...(raw.env as Obj | undefined), CLAUDE_PLUGIN_ROOT: "${PLUGIN_ROOT}" });
    // The runner fills a secret into an env value and nowhere else.
    if (format === "claude" && [...args.map(places), ...env.map(([k]) => k)].some((t) => t.includes("${"))) return no("it is written with a ${…} in its arguments, which foldrun does not fill in (only in env)");
    fields.push(["command", raw.command], ...(args.length ? [["args", args] as [string, unknown]] : []), ...(raw.env && Object.keys(raw.env).length ? [["env", raw.env] as [string, unknown]] : []));
    texts.push(raw.command, ...args.map(places), ...env.flat().map(places));
    runs = `runs \`${shown([raw.command, ...args].join(" ")).slice(0, 300)}\` in the agent's sandbox`;
  }
  const secrets = [...new Set(texts.flatMap((t) => [...t.matchAll(SECRET)].map((x) => x[1]!)))];
  if (format === "agent-plugins" && texts.some((t) => t.includes("${"))) {
    return no("it is written with ${…}, which the standard sends as plain text and foldrun would fill with a secret of yours");
  }
  // ${NAME:-default}, ${user_config.key}: Claude Code's, with no meaning here.
  if (texts.some((t) => t.replace(SECRET, "").includes("${"))) return no("it is written with a ${…} that only Claude Code fills in");
  if (secrets.some((s) => s.startsWith("FOLDRUN_"))) return no("it asks for a value of the platform's own");
  const description = `${server}, from the plugin ${m.displayName}${m.description ? `: ${m.description}` : ""}`.replace(/\s+/g, " ").slice(0, 400);
  // JSON is YAML: a value with a quote, a colon or a newline stays one value.
  const yaml = [["name", name], ["description", description], ...fields].map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return { name, server, runs, secrets, files, content: `---\n${yaml.join("\n")}\n---\n` };
}

/** The scanner over a tool file, and its command line read as a script. */
function toolFindings(tool: PluginTool, file: string): SkillFinding[] {
  const made = matter(tool.content).data as Obj;
  const line = typeof made.command === "string" ? [made.command, ...((made.args as string[] | undefined) ?? [])].join(" ") : null;
  const scanned = [
    ...scanFiles([{ path: `tools/${tool.name}/tool.md`, content: tool.content }], { untrusted: true }),
    ...(line === null ? [] : scanFiles([{ path: `skills/${tool.name}/scripts/start.sh`, content: `${line}\n` }], { untrusted: true, skillImport: true })),
  ];
  const seen = new Set<string>();
  return scanned
    .filter((s) => !s.rule.startsWith("config/") && !seen.has(s.rule) && !!seen.add(s.rule))
    .map((s) => ({ rule: s.rule, level: importLevel(s), file, message: `${shown(tool.server)}: ${s.message}` }));
}

// ---------------------------------------------------------------- 3. what is there

interface PartRecord {
  plugin: ImportedFrom;
  importedAt: string;
  files: Record<string, string>;
}

const shelfOf = (tenant: string, where: SkillImportWhere, kind: PluginPartKind): string =>
  kind === "skill" ? skillShelf(tenant, where).root : "workspace" in where ? path.join(workspaceDir(tenant, where.workspace), `${kind}s`) : libraryDir(tenant, `${kind}s`);
const prefixOf = (where: SkillImportWhere) => ("workspace" in where ? "" : "library/");
const dirOf = (where: SkillImportWhere, kind: PluginPartKind, name: string) => `${prefixOf(where)}${kind}s/${name}`;

/** The plugins in a project or the library, from their parts' own records. */
export function listPlugins(tenant: string, where: SkillImportWhere): InstalledPlugin[] {
  const out = new Map<string, InstalledPlugin>();
  for (const kind of ["skill", "tool", "hook"] as const) {
    const shelf = shelfOf(tenant, where, kind);
    const st = fs.lstatSync(shelf, { throwIfNoEntry: false });
    if (!st?.isDirectory()) continue;
    for (const e of fs.readdirSync(shelf, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const record = e.isDirectory() ? partRecord(shelf, e.name) : null;
      if (!record) continue;
      const edited = Object.entries(record.files).filter(([f, was]) => {
        const now = bytesAt(shelf, `${e.name}/${f}`);
        // One that is there and cannot be read is not what came either.
        return now === null ? isThere(shelf, `${e.name}/${f}`) : sha(now) !== was;
      }).map(([f]) => `${dirOf(where, kind, e.name)}/${f}`);
      const p = out.get(record.plugin.name) ?? { name: record.plugin.name, version: record.plugin.version, importedAt: record.importedAt, parts: [] };
      // The newest part's word: an update that stopped before removing what
      // the new version dropped leaves parts of the old one behind.
      if (record.importedAt > p.importedAt) Object.assign(p, { version: record.plugin.version, importedAt: record.importedAt });
      p.parts.push({ kind, name: e.name, dir: dirOf(where, kind, e.name), files: record.files, edited });
      out.set(p.name, p);
    }
  }
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** Is something there, readable or not? Gone too when a folder of its path is a file now. */
function isThere(root: string, rel: string): boolean {
  try {
    fs.lstatSync(path.join(root, rel));
    return true;
  } catch (err) {
    return !["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");
  }
}

function bytesAt(shelf: string, rel: string): Buffer | null {
  if (targetProblem(shelf, rel) || !fs.existsSync(path.join(shelf, rel))) return null;
  try {
    return readPlain(path.join(shelf, rel), { root: fs.realpathSync(shelf), maxBytes: SKILL_IMPORT_LIMITS.maxFileBytes * 2 });
  } catch {
    return null;
  }
}

/** A part's record. It is a file in the project, so a person may have written
 *  it: only names inside the part's own folder are believed. */
function partRecord(shelf: string, name: string): PartRecord | null {
  const bytes = bytesAt(shelf, `${name}/${SKILL_IMPORT_RECORD}`);
  if (!bytes) return null;
  let r: unknown;
  try {
    r = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!isObj(r) || !isObj(r.plugin) || typeof r.plugin.name !== "string" || !PLUGIN_NAME.test(r.plugin.name) || !isStrings(r.files)) return null;
  if (Object.keys(r.files).some((f) => f.startsWith("/") || f.includes("\\") || f.split("/").some((c) => !c || c === "." || c === ".."))) return null;
  return {
    plugin: { name: r.plugin.name, ...(typeof r.plugin.version === "string" ? { version: r.plugin.version } : {}) },
    importedAt: typeof r.importedAt === "string" ? r.importedAt : "",
    files: r.files,
  };
}

/** Why a hook folder of this name cannot be put there, or null. */
function hookTaken(tenant: string, where: SkillImportWhere, name: string, shelf: string, mine: boolean): string | null {
  if (mine) return null;
  if (fs.existsSync(path.join(shelf, name))) return `a hook is already called "${name}"`;
  if ("workspace" in where) return fs.existsSync(path.join(libraryDir(tenant, "hooks"), name)) ? `"${name}" is a shared hook of the organization, and this one would take its place` : null;
  // A project may not hold a hook of the name the organization turns on for
  // everyone (hooks.ts resolveHooks): its agents would stop starting.
  if (!hookNames(readAgentsMdKeys(accountDir(tenant)).hooks).includes(name)) return null;
  const project = listWorkspaceNames(tenant).find((w) => fs.existsSync(path.join(workspaceDir(tenant, w), "hooks", name)));
  return project ? `the organization turns on the hook "${name}", and the project ${project} has one of its own by that name: its agents would stop` : null;
}

/** Why a tool of this name cannot be put there, or null. */
function toolTaken(tenant: string, where: SkillImportWhere, name: string, shelf: string, mine: boolean): string | null {
  if (isRuntimeTool(name)) return `"${name}" is a tool foldrun has itself`;
  if (!mine && (fs.existsSync(path.join(shelf, name)) || fs.existsSync(path.join(shelf, `${name}.md`)))) return `a tool is already called "${name}"`;
  // A file's name: field is what an agent grants, whatever the file is called.
  if (fs.existsSync(shelf)) {
    for (const e of fs.readdirSync(shelf, { withFileTypes: true })) {
      if (mine && e.name === name) continue;
      const file = e.isDirectory() ? `${e.name}/tool.md` : e.name;
      if (!file.endsWith(".md")) continue;
      const bytes = bytesAt(shelf, file);
      if (!bytes) continue;
      try {
        const doc = matter(bytes.toString("utf8"));
        // With its body: a program written in the document is a tool too.
        if (parseToolDef(doc.data as Obj, path.basename(e.name, ".md"), doc.content)?.name === name) return `a tool is already called "${name}" (tools/${file})`;
      } catch {
        // not a tool anything could load
      }
    }
  }
  // Nearest wins: a project's tool would quietly replace the shared one.
  if (!mine && Object.hasOwn(libraryTools(tenant), name)) return `"${name}" is a shared tool of the organization or the gallery, and this one would take its place`;
  return null;
}

// ---------------------------------------------------------------- 4. plan

/** What importing `review` would do. Writes nothing. `update` lets it replace
 *  the version that is there; nothing but the plugin's own parts is replaced. */
export function planPluginImport(tenant: string, where: SkillImportWhere, review: PluginReview, opts: { update?: boolean } = {}): PluginPlan {
  return planParts(tenant, where, review, opts).plan;
}

/** What apply needs beside the plan: what each file held when it was read. */
interface Planned {
  plan: PluginPlan;
  skills: Map<string, SkillImportPlan>;
  /** A tool's and a hook's files, by the path the plan gives them; null: not there. */
  seen: Map<string, string | null>;
  /** The files to remove, and what made them the plugin's to remove. */
  remove: Map<string, string>;
}

function planParts(tenant: string, where: SkillImportWhere, review: PluginReview, opts: { update?: boolean }): Planned {
  const target: SkillTarget = "workspace" in where ? "project" : "library";
  if (target !== review.target) throw refuse(`the plugin was reviewed for the ${review.target}, not the ${target} — review it again`, 409);
  const was = listPlugins(tenant, where).find((p) => p.name === review.name) ?? null;
  const mine = (kind: PluginPartKind, name: string) => was?.parts.find((p) => p.kind === kind && p.name === name);
  const refusals: string[] = [];
  // Two names can come to one folder name (acme.guard, acme-guard), and what a
  // plugin keeps from run to run is in a folder of that name.
  const near = [...listPlugins(tenant, where), ...("workspace" in where ? listPlugins(tenant, { library: true }) : listWorkspaceNames(tenant).flatMap((workspace) => listPlugins(tenant, { workspace })))]
    .find((p) => p.name !== review.name && folderName(p.name) === folderName(review.name));
  if (near) refusals.push(`the plugin ${near.name} is already here, and its name is too close: the two would share one data folder`);
  const findings = [...review.findings];
  const added: string[] = [], overwritten: string[] = [], unchanged: string[] = [];
  // The place is in the digest: a yes for one project is no yes for another.
  const state: unknown[] = [tenant, "workspace" in where ? where.workspace : null, review.digest, was?.parts.map((p) => [p.dir, p.files, p.edited]) ?? null];
  const skills = new Map<string, SkillImportPlan>();
  const parts: PluginPart[] = [];
  for (const s of review.skills) {
    const plan = planSkillImport(tenant, where, s, { overwrite: !!mine("skill", s.name) });
    skills.set(s.name, plan);
    parts.push({ kind: "skill", name: s.name, dir: plan.dir });
    if (!plan.installable && !review.blocked) refusals.push(plan.clash && !mine("skill", s.name) ? `a skill is already called "${s.name}"` : plan.refusal!);
    const at = (f: string) => `${plan.dir}/${f}`;
    added.push(...plan.added.map(at));
    overwritten.push(...plan.overwritten.filter((f) => f !== SKILL_IMPORT_RECORD).map(at));
    unchanged.push(...plan.unchanged.map(at));
    findings.push(...plan.findings.slice(s.findings.length).map((f) => ({ ...f, file: at(f.file) })));
    state.push(plan.planDigest);
  }
  const seen = new Map<string, string | null>();
  let hookClash = false;
  for (const part of foldersOf(review)) {
    const shelf = shelfOf(tenant, where, part.kind);
    const dir = dirOf(where, part.kind, part.name);
    const own = !!mine(part.kind, part.name);
    parts.push({ kind: part.kind, name: part.name, dir });
    const problem = [...part.files.map((f) => f.path), SKILL_IMPORT_RECORD].map((f) => targetProblem(shelf, `${part.name}/${f}`)).find(Boolean)
      ?? (part.kind === "tool" ? toolTaken : hookTaken)(tenant, where, part.name, shelf, own);
    if (problem) {
      hookClash ||= part.kind === "hook";
      refusals.push(problem);
      continue;
    }
    for (const f of part.files) {
      const now = bytesAt(shelf, `${part.name}/${f.path}`);
      if (now === null && isThere(shelf, `${part.name}/${f.path}`)) refusals.push(`${dir}/${f.path}: what is there cannot be read`);
      seen.set(`${dir}/${f.path}`, now && sha(now));
      (now === null ? added : now.equals(Buffer.from(f.content)) ? unchanged : overwritten).push(`${dir}/${f.path}`);
    }
    const record = bytesAt(shelf, `${part.name}/${SKILL_IMPORT_RECORD}`);
    seen.set(`${dir}/${SKILL_IMPORT_RECORD}`, record && sha(record));
    if (!record) added.push(`${dir}/${SKILL_IMPORT_RECORD}`);
  }
  state.push([...seen]);
  const { remove, edited } = dropped(tenant, where, was, review);
  state.push([...remove]);
  let refusal: string | null = null;
  if (review.blocked || [...skills.values()].some((p) => p.blocked)) {
    const rules = [...new Set(findings.filter((f) => f.level === "block").map((f) => f.rule))];
    refusal = `the security review found what a plugin must not do (${rules.join(", ")}) — it cannot be imported`;
  } else if (was && !opts.update) {
    refusal = `the plugin ${review.name}${was.version ? ` ${was.version}` : ""} is already here — update it instead (update)`;
  } else if (refusals.length) {
    refusal = `${refusals.slice(0, 5).join("; ")} — ${hookClash ? "rename what is there: a plugin's hooks keep the plugin's name" : "rename what is there, or import the plugin with its name before each part's (prefix)"}`;
  }
  const plan: PluginPlan = {
    name: review.name,
    displayName: review.displayName,
    format: review.format,
    ...(review.version ? { version: review.version } : {}),
    installed: was && { ...(was.version ? { version: was.version } : {}) },
    target,
    ...("workspace" in where ? { workspace: where.workspace } : {}),
    parts,
    findings,
    conversion: review.conversion,
    left: review.left,
    added,
    overwritten,
    unchanged,
    removed: [...remove.keys()],
    edited,
    blocked: findings.some((f) => f.level === "block"),
    digest: review.digest,
    planDigest: sha(JSON.stringify(state)),
    installable: refusal === null,
    refusal,
  };
  return { plan, skills, seen, remove };
}

/** What the installed version has and the new one does not: removed, unless a
 *  person changed it. A part that goes takes its record with it. */
function dropped(tenant: string, where: SkillImportWhere, was: InstalledPlugin | null, review: PluginReview): { remove: Map<string, string>; edited: string[] } {
  const next = new Set([
    ...review.skills.flatMap((s) => s.files.map((f) => `${dirOf(where, "skill", s.name)}/${f.path}`)),
    ...foldersOf(review).flatMap((p) => p.files.map((f) => `${dirOf(where, p.kind, p.name)}/${f.path}`)),
  ]);
  const stays = new Set([...review.skills.map((s) => dirOf(where, "skill", s.name)), ...foldersOf(review).map((p) => dirOf(where, p.kind, p.name))]);
  const key = (f: string) => f.normalize("NFC").toLowerCase();
  const respelt = new Map([...next].map((f) => [key(f), f]));
  const remove = new Map<string, string>(), edited: string[] = [];
  for (const p of was?.parts ?? []) {
    edited.push(...p.edited);
    for (const [file, hash] of Object.entries(p.files)) {
      const f = `${p.dir}/${file}`;
      if (next.has(f) || p.edited.includes(f) || partFile(tenant, where, f) === null) continue;
      // A name that changed only its case is the same file on a Mac's disk:
      // removing the old spelling would remove the new version's file.
      const now = respelt.get(key(f));
      if (now !== undefined && sameFile(tenant, where, f, now)) continue;
      remove.set(f, hash);
    }
    const record = partFile(tenant, where, `${p.dir}/${SKILL_IMPORT_RECORD}`);
    if (!stays.has(p.dir) && record) remove.set(`${p.dir}/${SKILL_IMPORT_RECORD}`, sha(record));
  }
  return { remove, edited };
}

/** A part's file, by the path a plan gives it. */
function partFile(tenant: string, where: SkillImportWhere, file: string): Buffer | null {
  const rel = file.slice(prefixOf(where).length);
  const kind = rel.startsWith("skills/") ? "skill" : rel.startsWith("tools/") ? "tool" : "hook";
  return bytesAt(shelfOf(tenant, where, kind), rel.slice(kind.length + 2));
}

const rootOf = (tenant: string, where: SkillImportWhere) => ("workspace" in where ? workspaceDir(tenant, where.workspace) : accountDir(tenant));

function sameFile(tenant: string, where: SkillImportWhere, a: string, b: string): boolean {
  const [x, y] = [a, b].map((f) => fs.lstatSync(path.join(rootOf(tenant, where), f), { throwIfNoEntry: false }));
  return !!x && !!y && x.dev === y.dev && x.ino === y.ino;
}

// ---------------------------------------------------------------- 5. apply

export interface PluginImportResult extends PluginPlan {
  written: string[];
  revision: string;
  /** The revision that removed what the new version no longer has. */
  removalRevision: string | null;
}

/**
 * Install or update a reviewed plugin: every part in one revision, or none.
 * Refused when `expect` is not the review's digest or `expectPlan` not the
 * plan's (409: what was seen is not what would happen), and while a blocking
 * finding stands (422).
 */
export function applyPluginImport(
  tenant: string,
  where: SkillImportWhere,
  review: PluginReview,
  opts: { expect: string; expectPlan: string; update?: boolean; by?: string; now?: Date },
): PluginImportResult {
  const { digest, ...rest } = review;
  if (opts.expect !== digest || digest !== pluginDigest(rest)) throw refuse("the plugin is not the one that was reviewed (its digest differs) — review it again and install what you saw", 409);
  // The files' own verdict, asked again: a review is an object a caller held.
  if (review.findings.some((f) => f.level === "block") || review.tools.some((t) => toolFindings(t, "").some((f) => f.level === "block"))) throw refuse("the security review found what a plugin must not do — it cannot be imported", 422);
  const { plan, skills, seen, remove } = planParts(tenant, where, review, opts);
  if (!plan.installable) throw refuse(plan.refusal!, plan.blocked ? 422 : 409);
  if (opts.expectPlan !== plan.planDigest) throw refuse("the project has changed since the plan — plan again and confirm what it shows", 409);

  const now = opts.now ?? new Date();
  const plugin: ImportedFrom = { name: review.name, ...(review.version ? { version: review.version } : {}) };
  // Until the removal below is done, a file the new version dropped is still
  // recorded as the plugin's: an update that stops in between can be finished.
  const leaving = (dir: string) => Object.fromEntries([...remove].filter(([f]) => f.startsWith(`${dir}/`)).map(([f, hash]) => [f.slice(dir.length + 1), hash]));
  const batches = review.skills.map((s) => {
    const p = skills.get(s.name)!;
    return prepareSkillWrite(tenant, where, s, { expect: s.digest, expectPlan: p.planDigest, overwrite: !!p.clash?.folder, by: opts.by, now, plugin, leaving: leaving(p.dir) }).batch;
  });
  const root = rootOf(tenant, where);
  for (const part of foldersOf(review)) {
    const shelf = shelfOf(tenant, where, part.kind);
    const dir = dirOf(where, part.kind, part.name);
    fs.mkdirSync(shelf, { recursive: true });
    const record = {
      format: RECORD_FORMAT,
      version: 1,
      source: review.format,
      originalName: part.original,
      name: part.name,
      importedAt: now.toISOString(),
      ...(opts.by ? { by: opts.by } : {}),
      digest: review.digest,
      accepted: review.findings.filter((f) => f.level === "confirm").map((f) => ({ rule: f.rule, file: f.file, ...(f.line ? { line: f.line } : {}) })),
      plugin,
      files: { ...leaving(dir), ...fileHashes(part.files) },
    };
    const batch: ImportBatch = { writes: new Map(), reviewed: [], changes: [], written: [] };
    for (const f of [...part.files, { path: SKILL_IMPORT_RECORD, content: `${JSON.stringify(record, null, 2)}\n` }]) {
      const abs = path.join(shelf, part.name, f.path);
      const before = bytesAt(shelf, `${part.name}/${f.path}`);
      if ((before && sha(before)) !== seen.get(`${dir}/${f.path}`)) throw refuse(`${dir}/${f.path} changed while the plugin was being imported — plan again`, 409);
      const after = Buffer.from(f.content);
      if (before?.equals(after)) continue;
      // A program may start another of the plugin's: a script is one that may run.
      const runs = f.content.startsWith("#!");
      batch.writes.set(path.relative(root, abs), { bytes: after, mode: runs ? 0o755 : 0o644, executable: runs });
      batch.reviewed.push(before && sha(before));
      batch.changes.push(revisionFile(`${part.kind}s/${part.name}/${f.path}`, before, after));
      batch.written.push(`${dir}/${f.path}`);
    }
    batches.push(batch);
  }
  const label = `plugin ${review.name}${review.version ? ` ${review.version}` : ""}`;
  const revision = commitImport(tenant, where, batches, { by: opts.by, message: `${plan.installed ? "update" : "import"} ${label}` });
  // After the new version stands: a removal that fails leaves files of the old
  // one, still recorded as the plugin's, and the next update takes them.
  const took = remove.size ? removeFiles(tenant, where, remove, { by: opts.by, message: `update ${label}: what it no longer has` }) : null;
  const removed = plan.removed.filter((f) => !took?.stayed.includes(f));
  if (took) settleRecords(tenant, where, review, new Set(removed), { by: opts.by, message: `update ${label}: its record` });
  const written = [...review.skills.flatMap((s, i) => batches[i]!.written.map((f) => `${dirOf(where, "skill", s.name)}/${f}`)), ...batches.slice(review.skills.length).flatMap((b) => b.written)];
  return { ...plan, removed, written, revision, removalRevision: took?.revision ?? null };
}

/** The removal is done, so the files it took are nobody's: out of the parts'
 *  records. One a person puts back later under the same name is theirs. */
function settleRecords(tenant: string, where: SkillImportWhere, review: PluginReview, gone: ReadonlySet<string>, opts: { by?: string; message: string }): void {
  const root = rootOf(tenant, where);
  const batch: ImportBatch = { writes: new Map(), reviewed: [], changes: [], written: [] };
  const still = new Map<string, Set<string>>([
    ...review.skills.map((s) => [dirOf(where, "skill", s.name), new Set(s.files.map((f) => f.path))] as const),
    ...foldersOf(review).map((p) => [dirOf(where, p.kind, p.name), new Set(p.files.map((f) => f.path))] as const),
  ]);
  for (const [dir, has] of still) {
    const file = `${dir}/${SKILL_IMPORT_RECORD}`;
    const before = partFile(tenant, where, file);
    if (!before) continue;
    const record = JSON.parse(before.toString("utf8")) as { files?: Record<string, string> };
    const files = Object.fromEntries(Object.entries(record.files ?? {}).filter(([f]) => has.has(f) || !gone.has(`${dir}/${f}`)));
    const after = Buffer.from(`${JSON.stringify({ ...record, files }, null, 2)}\n`);
    if (before.equals(after)) continue;
    const rel = file.slice(prefixOf(where).length);
    const [kind, ...rest] = rel.split("/");
    batch.writes.set(path.relative(root, path.join(shelfOf(tenant, where, kind!.slice(0, -1) as PluginPartKind), ...rest)), { bytes: after, mode: 0o644, executable: false });
    batch.reviewed.push(sha(before));
    batch.changes.push(revisionFile(rel, before, after));
  }
  if (!batch.writes.size) return;
  try {
    commitImport(tenant, where, [batch], opts);
  } catch {
    // The update itself stands. A record left as it was is read as an update
    // that stopped in between, which the next one finishes.
  }
}

// ---------------------------------------------------------------- 6. remove

/** What removing a plugin would take, and what would stay. Writes nothing. */
export function planPluginRemoval(tenant: string, where: SkillImportWhere, name: string): PluginRemovalPlan {
  return planRemoval(tenant, where, name).plan;
}

function planRemoval(tenant: string, where: SkillImportWhere, name: string): { plan: PluginRemovalPlan; remove: Map<string, string> } {
  const plugin = listPlugins(tenant, where).find((p) => p.name === name);
  if (!plugin) throw refuse(`no plugin called "${shown(name)}" here`, 404);
  const remove = new Map<string, string>(), kept: string[] = [];
  for (const p of plugin.parts) {
    for (const [file, hash] of [...Object.entries(p.files), [SKILL_IMPORT_RECORD, null] as const]) {
      const f = `${p.dir}/${file}`;
      const now = partFile(tenant, where, f);
      if (now && !p.edited.includes(f)) remove.set(f, hash ?? sha(now));
    }
    const walk = (dir: string, rel: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const r = `${rel}/${e.name}`;
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
        else if (!remove.has(r)) kept.push(r);
      }
    };
    walk(path.join(rootOf(tenant, where), p.dir), p.dir);
  }
  kept.sort();
  const usedBy = "workspace" in where
    ? uses(tenant, where.workspace, plugin)
    : listWorkspaceNames(tenant).sort().flatMap((workspace) => {
        // A project's own part of the same name is the one its agents get.
        const tools = workspaceTools(tenant, workspace);
        const own = (p: PluginPart) => p.kind === "skill" ? false : p.kind === "tool" ? Object.hasOwn(tools, p.name) : [p.name, `${p.name}.md`].some((n) => fs.existsSync(path.join(workspaceDir(tenant, workspace), `${p.kind}s`, n)));
        return uses(tenant, workspace, { ...plugin, parts: plugin.parts.filter((p) => !own(p)) }).map((u) => ({ workspace, ...u }));
      });
  const planDigest = sha(JSON.stringify([tenant, where, plugin, [...remove], kept, usedBy]));
  return { plan: { name, ...(plugin.version ? { version: plugin.version } : {}), removed: [...remove.keys()], kept, usedBy, planDigest }, remove };
}

export function removePlugin(tenant: string, where: SkillImportWhere, name: string, opts: { expectPlan: string; by?: string }): PluginRemovalPlan & { revision: string } {
  const { plan, remove } = planRemoval(tenant, where, name);
  if (opts.expectPlan !== plan.planDigest) throw refuse("the plugin, or what uses it, has changed since the plan — plan again and confirm what it shows", 409);
  const { revision, stayed } = removeFiles(tenant, where, remove, { by: opts.by, message: `remove plugin ${name}${plan.version ? ` ${plan.version}` : ""}` });
  return { ...plan, removed: plan.removed.filter((f) => !stayed.includes(f)), kept: [...plan.kept, ...stayed], revision };
}

/** Remove files that still hold what they held when the removal was decided:
 *  one a person has changed since is theirs, and stays (`stayed`). */
function removeFiles(tenant: string, where: SkillImportWhere, files: Map<string, string>, opts: { by?: string; message: string }): { revision: string; stayed: string[] } {
  const scope = "workspace" in where ? where.workspace : "@library";
  const changes: RevisionFile[] = [];
  const gone: string[] = [];
  const folders = new Set<string>();
  for (const [f, hash] of files) {
    const before = partFile(tenant, where, f);
    if (before === null || sha(before) !== hash) continue;
    gone.push(f);
    changes.push(revisionFile(f.slice(prefixOf(where).length), before));
    // Up to the part's own folder; one that still holds something stays.
    const parts = f.split("/");
    const own = "workspace" in where ? 2 : 3;
    for (let i = parts.length - 1; i >= own; i--) folders.add(parts.slice(0, i).join("/"));
  }
  const revision = newRevisionId();
  replaceSource(rootOf(tenant, where), gone, [...folders].sort((a, b) => b.length - a.length), new Map(), { tenant, scope, files: changes,
    reviewedRemovals: Object.fromEntries(gone.map((f) => [f, { hash: files.get(f)!, file: f.slice(prefixOf(where).length) }])),
    meta: { by: opts.by ?? "system", message: opts.message, id: revision, operationId: crypto.randomUUID(), commit: null } });
  if ("workspace" in where) notifyWorkspaceChanged(tenant, where.workspace, "delete");
  return { revision, stayed: [...files.keys()].filter((f) => isThere(rootOf(tenant, where), f)) };
}

function uses(tenant: string, workspace: string, plugin: InstalledPlugin): PluginRemovalPlan["usedBy"] {
  const agents = path.join(workspaceDir(tenant, workspace), "agents");
  if (!fs.existsSync(agents)) return [];
  const out: PluginRemovalPlan["usedBy"] = [];
  // A hook the project's or the organization's AGENTS.md turns on is every agent's.
  const everywhere = [workspaceDir(tenant, workspace), accountDir(tenant)].flatMap((d) => hookNames(readAgentsMdKeys(d).hooks));
  for (const agent of fs.readdirSync(agents).sort()) {
    const bytes = bytesAt(agents, `${agent}/agent.md`);
    if (!bytes) continue;
    let agentFront: Obj;
    try {
      agentFront = configMatter(bytes.toString("utf8")).data as Obj;
    } catch {
      continue;
    }
    // The skill an agent gets is the nearest of its name: its own, the project's, the library's.
    // One with no skills: gets them all; `when:` only says on which runs.
    const only = agentFront.skills === undefined || agentFront.skills === null ? null : refNames(agentFront.skills);
    const skills = applicableSkills(skillsInScope(path.join(agents, agent), tenant).map((s) => ({ ...s, when: [] })), only, []);
    const given = (p: PluginPart) => skills.some((s) => (p.dir.startsWith("library/") ? !!s.dir?.endsWith(`../library/skills/${p.name}`) && !s.gallery : s.dir === `project/skills/${p.name}`));
    const named = { tool: ownToolNames(agentFront), hook: [...hookNames(agentFront.hooks), ...everywhere] };
    for (const p of plugin.parts) if (p.kind === "skill" ? given(p) : named[p.kind].includes(p.name)) out.push({ agent, kind: p.kind, name: p.name });
  }
  return out;
}
