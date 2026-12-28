// What a skill written for Claude Code or Codex says about itself, read the
// way foldrun honours it (FOL-799, 14 Dec 2026).
//
// A skill is the shared Agent Skills format (agentskills.io/specification):
// `SKILL.md` with `name:` and `description:`. Each product adds its own
// extras, checked against their docs on 14 Dec 2026:
//
//   · Claude Code (code.claude.com/docs/en/skills) adds frontmatter fields:
//     `when_to_use`, `disable-model-invocation`, `user-invocable`,
//     `allowed-tools`, `disallowed-tools`, `model`, `effort`, `context`,
//     `agent`, `background`, `hooks`, `paths`, `shell`, `arguments`,
//     `argument-hint`.
//   · Codex (learn.chatgpt.com/docs/build-skills) keeps SKILL.md to name and
//     description and puts its extras in `agents/openai.yaml`: `interface`
//     (display_name, short_description, icons, brand_color, default_prompt),
//     `policy.allow_implicit_invocation`, `dependencies.tools`.
//
// foldrun honours what says when a skill loads (the building block's own
// small header, owner lock 5 Dec 2026); a field that would change how the
// runner behaves (model, effort, a forked sub-agent, hooks) has its home on
// the agent, and check says so (skill/portability). The runner, check and
// koder all decide through these functions, and the runner and koder read a
// sidecar through the same readCodexSkillDir.

import fs from "node:fs";
import path from "node:path";
import { parseYamlFile, parseLenient, opensFrontmatter } from "./matter.ts";
import { readPlainText } from "./safe-open.ts";

export { documentMetadata } from "./document-header.ts";

/**
 * A SKILL.md's frontmatter as the runner reads it (discoverSkills: lenient,
 * so an unquoted `description: Deploy: production` still loads), for a
 * reader that is not the runner — koder. `cut` is a header that opens and
 * has no closing line in the text given (a read that stopped early): its
 * settings cannot be known, so the skill is best left out.
 */
export function readSkillFront(text: string): { data: Record<string, unknown>; cut: boolean; failed: boolean } {
  // gray-matter closes the block at the next line that starts `---`.
  if (opensFrontmatter(text) && !/^\uFEFF?---[^\n]*\r?\n(?:[\s\S]*?\r?\n)?---/.test(text)) return { data: {}, cut: true, failed: false };
  // `failed`: a header the runner cannot read even leniently — it has no
  // description there, so discoverSkills never loads it.
  const read = parseLenient(text);
  return { data: obj(read.data), cut: false, failed: read.failed };
}

/**
 * A skill folder's agents/openai.yaml, read as the runner reads it: a
 * regular file inside the folder, opened without following a link or
 * waiting on a FIFO, at most CODEX_SKILL_YAML_MAX bytes. Anything else —
 * missing, a link, too big, unreadable — is no sidecar.
 */
export function readCodexSkillDir(skillDir: string): CodexSkillMeta {
  const file = path.join(skillDir, "agents", "openai.yaml");
  try {
    if (!fs.existsSync(file)) return {};
    return readCodexSkillYaml(readPlainText(file, { root: fs.realpathSync(skillDir), maxBytes: CODEX_SKILL_YAML_MAX }));
  } catch {
    return {};
  }
}

/** Who may start a skill. `both` is the default: the model chooses it by its
 *  description, and a person may name it (koder's `/<skill>`). */
export type SkillInvoke = "both" | "model" | "person" | "nobody";

/** A frontmatter flag as Claude Code reads one: true/false, and also
 *  yes/no, on/off, 1/0, in any case. Anything else is unset. */
export function skillFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (["true", "yes", "on", "1"].includes(v)) return true;
  if (["false", "no", "off", "0"].includes(v)) return false;
  return undefined;
}

/** What foldrun reads from a Codex skill's `agents/openai.yaml`. */
export interface CodexSkillMeta {
  /** interface.display_name: the label a person sees. */
  displayName?: string;
  /** interface.short_description: a one-line note beside the label. */
  shortDescription?: string;
  /** policy.allow_implicit_invocation (default true): false = only a person
   *  starts the skill. */
  allowImplicit?: boolean;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The most of an agents/openai.yaml read: it holds a few labels and flags. */
export const CODEX_SKILL_YAML_MAX = 64 * 1024;

/** Over the cap in UTF-8 bytes, as the runner's capped read measures it. */
const tooBig = (text: string): boolean => Buffer.byteLength(text, "utf8") > CODEX_SKILL_YAML_MAX;

/** Why a skill's agents/openai.yaml leaves its policy unread, or null: YAML
 *  that does not parse, or an `allow_implicit_invocation` that is not a
 *  flag. Either way the skill is offered to the model, Codex's default. */
export function codexSkillYamlProblem(text: string): string | null {
  const ignored = "only SKILL.md's own settings decide who starts this skill";
  if (tooBig(text)) return `agents/openai.yaml is larger than ${CODEX_SKILL_YAML_MAX / 1024} KiB and is not read — its policy is ignored: ${ignored}`;
  let data: unknown;
  try {
    data = parseYamlFile(text);
  } catch {
    return `agents/openai.yaml is not YAML foldrun can read — its policy is ignored: ${ignored}`;
  }
  if (data === null || data === undefined) return null;
  if (typeof data !== "object" || Array.isArray(data)) return `agents/openai.yaml is not a map of keys — its policy is ignored: ${ignored}`;
  const policy = (data as Record<string, unknown>).policy;
  if (policy === undefined || policy === null) return null;
  if (typeof policy !== "object" || Array.isArray(policy)) return `agents/openai.yaml's \`policy:\` is not a map of keys — it is ignored: ${ignored}`;
  // An omitted key is Codex's default; a key written with no value is a
  // setting that did not take.
  if (!Object.hasOwn(policy, "allow_implicit_invocation")) return null;
  const value = (policy as Record<string, unknown>).allow_implicit_invocation;
  if (skillFlag(value) !== undefined) return null;
  // The value is never echoed: a pasted credential must not reach check's
  // output (scanSecrets redacts it), and a parsed map may not even print.
  return `agents/openai.yaml's \`allow_implicit_invocation:\` is not true or false (yes/no, on/off and 1/0 also read) — it is ignored: ${ignored}`;
}

/** A Codex skill's `agents/openai.yaml`, read for the fields foldrun uses.
 *  A file that does not parse reads as nothing, never as an error: the
 *  skill still loads from its SKILL.md. */
export function readCodexSkillYaml(text: string): CodexSkillMeta {
  if (tooBig(text)) return {};
  // Read as the YAML file it is, never wrapped as frontmatter: a comment
  // or the document marker `---` at its top would end such a block empty.
  let data: Record<string, unknown>;
  try {
    data = obj(parseYamlFile(text));
  } catch {
    return {};
  }
  const ui = obj(data.interface);
  const policy = obj(data.policy);
  const out: CodexSkillMeta = {};
  const displayName = str(ui.display_name);
  const shortDescription = str(ui.short_description);
  const allowImplicit = skillFlag(policy.allow_implicit_invocation);
  if (displayName) out.displayName = displayName;
  if (shortDescription) out.shortDescription = shortDescription;
  if (allowImplicit !== undefined) out.allowImplicit = allowImplicit;
  return out;
}

/**
 * Who may start a skill, from Claude Code's `disable-model-invocation` and
 * `user-invocable` and Codex's `policy.allow_implicit_invocation`:
 *
 *   · `disable-model-invocation: true` or `allow_implicit_invocation: false`
 *     → only a person (`person`): never in the model's list of skills;
 *   · `user-invocable: false` → only the model (`model`): left out of the
 *     list a person picks from;
 *   · both → `nobody`, which check reports.
 */
export function skillInvoke(skill: Record<string, unknown>, codex: CodexSkillMeta = {}): SkillInvoke {
  const noModel = skillFlag(skill["disable-model-invocation"]) === true || codex.allowImplicit === false;
  const noPerson = skillFlag(skill["user-invocable"]) === false;
  return noModel ? (noPerson ? "nobody" : "person") : noPerson ? "model" : "both";
}

/** Why a flag's value is not one a reader takes, or null. */
export function skillFlagProblem(value: unknown): string | null {
  return value === null || value === undefined || skillFlag(value) !== undefined
    ? null
    : "is not true or false (yes/no, on/off and 1/0 also read) — as written it is ignored";
}

/** Whether the model may be offered the skill. */
export const modelMayStart = (invoke: SkillInvoke): boolean => invoke === "both" || invoke === "model";
/** Whether a person may start the skill by name. */
export const personMayStart = (invoke: SkillInvoke): boolean => invoke === "both" || invoke === "person";

/** The text the model chooses a skill by: `description`, then Claude Code's
 *  `when_to_use` (which Claude Code appends to it the same way). Empty when
 *  there is no description: a skill without one is not loaded. */
export function skillChooseText(skill: Record<string, unknown>): string {
  const description = str(skill.description) ?? "";
  if (!description) return "";
  const when = str(skill.when_to_use);
  return when ? `${description} ${/[.!?]$/.test(description) ? "" : "— "}When to use: ${when}` : description;
}

/**
 * The Claude Code skill fields foldrun does not act on in a skill, and where
 * that setting lives in foldrun. A skill that sets one still loads; check
 * says what it does here (skill/portability).
 */
export const SKILL_FIELDS_ELSEWHERE: Readonly<Record<string, string>> = {
  model: "the agent's or flow's `model:` sets the model in foldrun; in the coding agent, `/model`",
  effort: "the agent's or flow's `effort:` sets it in foldrun; in the coding agent, `/model`",
  context: "a forked run is a sub-agent in foldrun: name one in the agent's `subagents:`",
  agent: "a forked run is a sub-agent in foldrun: name one in the agent's `subagents:`",
  background: "a forked run is a sub-agent in foldrun: name one in the agent's `subagents:`",
  hooks: "hooks live in `hooks/` and are turned on by the agent's, flow's or AGENTS.md's `hooks:`",
  shell: "foldrun runs commands in its sandbox's shell; `!` command blocks in a skill are not run",
  paths: "foldrun loads a skill on run tags (`when:`), not on the files a session touches",
  "allowed-tools": "a skill never pre-approves a tool (it may come from anywhere): an agent's tools come from its `tools:`, the coding agent's asks from `/permissions`",
};

/**
 * The Claude Code fields koder uses when a person starts the skill with
 * `/<skill> …`, and an agent does not (an agent reads a skill's file itself,
 * with no arguments and no turn of its own to narrow).
 */
export const SKILL_FIELDS_KODER_ONLY: Readonly<Record<string, string>> = {
  arguments: "the coding agent fills `$name` from what follows `/<skill>`; an agent reads the skill with no arguments",
  "disallowed-tools": "the coding agent turns those tools off for the turn `/<skill>` starts; an agent's tools come from its `tools:` and `disallowedTools:`",
};

/** The Claude Code fields this skill sets that foldrun does not act on (or
 *  acts on only in koder), each with where that setting lives here. */
export function skillPortability(skill: Record<string, unknown>): { key: string; message: string }[] {
  const set = (key: string) => skill[key] !== undefined && skill[key] !== null;
  return [
    ...Object.entries(SKILL_FIELDS_ELSEWHERE)
      .filter(([key]) => set(key))
      .map(([key, home]) => ({ key, message: `\`${key}:\` is a Claude Code skill field foldrun does not act on in a skill — ${home}` })),
    ...Object.entries(SKILL_FIELDS_KODER_ONLY)
      .filter(([key]) => set(key))
      .map(([key, home]) => ({ key, message: `\`${key}:\` is used only when a person starts the skill in the coding agent — ${home}` })),
  ];
}

// ── Arguments (FOL-799 follow-up): `/<skill> …` in koder, as Claude Code
// fills them. https://code.claude.com/docs/en/skills, read 14 Dec 2026.

/** What a shell splits words on: space, tab, newline (a no-break space is part of a word). */
const SHELL_SPACE = /[ \t\n\r]/;

/** What follows `/<skill>`, split as a shell splits words: `"two words"` and
 *  `'two words'` are one; a backslash keeps the next character. */
export function splitSkillArgs(typed: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < typed.length; i++) {
    const ch = typed[i]!;
    // A line continuation (backslash, newline) is nothing, outside single quotes.
    if (ch === "\\" && quote !== "'" && typed[i + 1] === "\n") {
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      // Inside double quotes a backslash only escapes " \ $ and `, as in a shell.
      else if (ch === "\\" && quote === '"' && /["\\$`]/.test(typed[i + 1] ?? "")) cur += typed[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === "\\" && i + 1 < typed.length) {
      cur += typed[++i];
      has = true;
    } else if (SHELL_SPACE.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

/** A list field written as a list, or as one string of space- or
 *  comma-separated items; `Bash(git add *)` stays one item. */
export function skillList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
  if (typeof value !== "string") return [];
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  let ps = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    // Inside a rule's parentheses, quoted text and an escaped character are the rule's own.
    // A backslash, or PowerShell's backtick (where a backslash is a path's own), and not in single quotes.
    if (depth > 0 && i + 1 < value.length && quote !== "'" && ((ps && ch === "`") || (!ps && ch === "\\"))) {
      cur += ch + value[++i];
      continue;
    }
    if (depth > 0 && (ch === '"' || ch === "'")) quote = quote === ch ? null : (quote ?? ch);
    // Whether the rule is PowerShell's, decided once at its opening parenthesis.
    if (!quote && ch === "(" && depth === 0) ps = /^\s*PowerShell$/.test(cur);
    if (!quote && ch === "(") depth++;
    if (!quote && ch === ")" && depth > 0) depth--;
    if (depth === 0 && (ch === "," || /\s/.test(ch))) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  // An unclosed rule: its words as items of their own, so the tools after it still count
  // (skillToolLimit turns the tool with the open parenthesis off whole).
  if (depth > 0 || quote) {
    const head = /^\s*([A-Za-z_][\w-]*)\(/.exec(cur);
    // Its tool as an open rule (`Bash(`), never a pattern that only looks closed.
    if (head) out.push(`${head[1]}(`);
    const rest = head ? cur.slice(head[0].length) : cur;
    // A later rule caught in it keeps its tool, as an open rule (the whole tool).
    for (const raw of rest.split(/[\s,]+/)) {
      const t = raw.trim();
      if (!t) continue;
      const tool = /^([A-Za-z_][\w-]*)\(/.exec(t);
      if (tool) out.push(`${tool[1]}(`);
      else if (!/[()]/.test(t)) out.push(t);
    }
    return out;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** The names `arguments:` gives the words after `/<skill>`, in order. */
export function skillArgNames(skill: Record<string, unknown>): string[] {
  // An invalid name (or an empty or odd list entry) keeps its place ("") so the names after it keep theirs.
  const valid = (n: unknown) => (typeof n === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n.trim()) ? n.trim() : "");
  return Array.isArray(skill.arguments) ? skill.arguments.map(valid) : skillList(skill.arguments).map(valid);
}

/** What was typed without the space around it, an escaped last space kept;
 *  read from the end, once. */
function trimTyped(typed: string): string {
  let start = 0;
  while (start < typed.length && SHELL_SPACE.test(typed[start]!)) start++;
  let end = typed.length;
  while (end > start && SHELL_SPACE.test(typed[end - 1]!)) end--;
  let slashes = 0;
  while (end - 1 - slashes >= start && typed[end - 1 - slashes] === "\\") slashes++;
  if (end < typed.length && slashes % 2 === 1) end++;
  return typed.slice(start, end);
}

export interface SkillExpandContext {
  /** Names from `arguments:` (skillArgNames). */
  names?: string[];
  /** The folder holding SKILL.md, as `${CLAUDE_SKILL_DIR}`. */
  skillDir?: string;
  /** The project's top folder, as `${CLAUDE_PROJECT_DIR}`. */
  projectDir?: string;
  sessionId?: string;
  effort?: string;
}

/**
 * A skill's body with what the person typed after `/<skill>` filled in, as
 * Claude Code fills it: `$ARGUMENTS` (all of it, as typed), `$ARGUMENTS[N]`
 * and `$N` (0-based, shell-style words; one past the words given stays as
 * written), `$name` from `arguments:` (empty when not given),
 * `${CLAUDE_SKILL_DIR}`, `${CLAUDE_PROJECT_DIR}`, `${CLAUDE_SESSION_ID}`,
 * `${CLAUDE_EFFORT}` (each left as written when not known), filled after
 * the arguments as Claude Code does. A single `\` before an argument
 * placeholder keeps it as written; a doubled one stays and the placeholder
 * expands; a backslash does not stop `${CLAUDE_*}`. An argument value is never
 * read again as an argument placeholder. A named placeholder counts as taking
 * an argument even when it expands to nothing. When something was typed and
 * no argument placeholder took it, `ARGUMENTS: <typed>` is added at the end.
 */
export function expandSkillBody(body: string, typed: string, ctx: SkillExpandContext = {}): string {
  // As typed, without the space around it — but an escaped last space (`a\ `) is part of it.
  const all = trimTyped(typed);
  const words = splitSkillArgs(all);
  const names = new Set((ctx.names ?? []).filter(Boolean));
  const nameAt = new Map((ctx.names ?? []).map((n, i) => [n, i]));
  const env: Record<string, string | undefined> = {
    CLAUDE_SKILL_DIR: ctx.skillDir,
    CLAUDE_PROJECT_DIR: ctx.projectDir,
    CLAUDE_SESSION_ID: ctx.sessionId,
    CLAUDE_EFFORT: ctx.effort,
  };
  let took = false;
  // Argument placeholders first. Exactly one backslash before one keeps it as
  // written (`\$1.00`); a doubled one stays and the placeholder still expands.
  // The pattern takes at most one backslash and counts the rest by looking
  // back, so a long run of backslashes is read once, not again at each one.
  const argued = body.replace(/(\\?)\$(?:ARGUMENTS\[(\d+)\]|(ARGUMENTS)\b|(\d+)|([A-Za-z_][A-Za-z0-9_]*))/g, (m, slash: string, idx: string | undefined, whole: string | undefined, num: string | undefined, name: string | undefined, at: number, src: string) => {
    const known = idx !== undefined || whole !== undefined || num !== undefined || (name !== undefined && names.has(name));
    if (!known) return m;
    let before = 0;
    for (let i = at - 1; i >= 0 && src[i] === "\\"; i--) before++;
    if (slash && before === 0) return m.slice(1);
    if (whole !== undefined) {
      took = true;
      return slash + all;
    }
    if (idx !== undefined || num !== undefined) {
      const n = Number(idx ?? num);
      // An indexed placeholder past the words typed stays as written.
      if (n >= words.length) return m;
      took = true;
      return slash + words[n]!;
    }
    // A named one counts as taking an argument even when none is at its place:
    // it expands to nothing (Claude Code: "counts as receiving one only if it's named").
    took = true;
    return slash + (words[nameAt.get(name!)!] ?? "");
  });
  const withArgs = all !== "" && !took ? `${argued.trimEnd()}\n\nARGUMENTS: ${all}` : argued;
  // Then `${CLAUDE_*}`, after the arguments are in (the added ARGUMENTS: line
  // too), as Claude Code does; a backslash does not stop it. One not known
  // here stays as written.
  return withArgs.replace(/\$\{(CLAUDE_[A-Z_]+)\}/g, (m, envName: string) => (Object.hasOwn(env, envName) && env[envName] !== undefined ? env[envName]! : m));
}

// ── Tools a skill turns off (`disallowed-tools`) for the turn it starts.

/** Claude Code's tool names, and the names koder and foldrun call the same
 *  tool by (the name written is always kept too). */
const TOOL_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ["MultiEdit", ["Edit"]],
  ["WebSearch", ["web_search"]],
  ["WebFetch", ["web_fetch"]],
  ["AskUserQuestion", ["ask_person", "ask", "mcp__foldrun_ask__ask_person"]],
]);
/** Every name of the tool, whichever of them is written. */
const namesOf = (tool: string): string[] => {
  for (const [key, also] of TOOL_ALIASES) if (key === tool || also.includes(tool)) return [key, ...also];
  return [tool];
};
/** Tools whose rule pattern is a command line; a pattern on any other tool
 *  (`Read(./private/**)`, `WebFetch(domain:x)`) turns that tool off whole. */
const COMMAND_TOOLS = new Set(["Bash", "PowerShell"]);

export interface SkillToolLimit {
  /** Tools turned off whole, under every name foldrun knows them by. */
  tools: string[];
  /** Commands of a tool turned off by pattern: `Bash(git push *)`. */
  patterns: { tool: string; pattern: string }[];
}

/** Whether a rule's outer parenthesis closes at its end, quotes and escapes read as skillList reads them. */
function balancedRule(item: string): boolean {
  const head = /^([A-Za-z_][\w-]*)\(/.exec(item);
  if (!head) return true;
  const ps = head[1] === "PowerShell";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < item.length; i++) {
    const ch = item[i]!;
    if (depth > 0 && i + 1 < item.length && quote !== "'" && ((ps && ch === "`") || (!ps && ch === "\\"))) {
      i++;
      continue;
    }
    if (depth > 0 && (ch === '"' || ch === "'")) quote = quote === ch ? null : (quote ?? ch);
    if (quote) continue;
    if (ch === "(") depth++;
    if (ch === ")" && --depth === 0) return i === item.length - 1;
  }
  return false;
}

/** What a skill's `disallowed-tools:` turns off for the turn it starts. */
export function skillToolLimit(skill: Record<string, unknown>): SkillToolLimit {
  const tools = new Set<string>();
  const patterns: { tool: string; pattern: string }[] = [];
  for (const item of skillList(skill["disallowed-tools"])) {
    // A pattern only when its parentheses and quotes close, written as a list entry or in one string alike.
    const m = balancedRule(item) ? /^([A-Za-z_][\w-]*)\(([\s\S]*)\)$/.exec(item) : null;
    const open = m ? null : /^([A-Za-z_][\w-]*)\(/.exec(item);
    if (open) {
      for (const n of namesOf(open[1]!)) tools.add(n);
      continue;
    }
    if (!m) {
      for (const n of namesOf(item)) tools.add(n);
      continue;
    }
    const pattern = m[2]!.trim();
    // `Bash(*)`, `Bash()`, a pattern on a tool that runs no command line, or one too long to
    // check in bounded time: the whole tool.
    if (!pattern || pattern === "*" || !COMMAND_TOOLS.has(m[1]!) || pattern.length > MAX_LIMIT_PATTERN || !pieces(pattern).length) for (const n of namesOf(m[1]!)) tools.add(n);
    else patterns.push({ tool: m[1]!, pattern });
  }
  // More patterns for one tool than a call can check quickly: that tool off whole.
  for (const t of new Set(patterns.map((p) => p.tool))) {
    if (patterns.filter((p) => p.tool === t).length > MAX_LIMIT_PATTERNS) for (const n of namesOf(t)) tools.add(n);
  }
  return { tools: [...tools], patterns: patterns.filter((p) => !tools.has(p.tool)) };
}

/** Bounds that keep a limit's check quick on the tool-call path: a longer
 *  pattern turns its tool off whole; a longer command line is refused. */
const MAX_LIMIT_PATTERN = 200;
const MAX_LIMIT_COMMAND = 64 * 1024;
const MAX_LIMIT_PATTERNS = 50;

/** A pattern's fixed words, one by one, in order, each marked where a `*`
 *  touches it inside a word (`lint*` matches `lintfix`; `git push *` needs a
 *  word boundary after `push`). The older `rm:*` is `rm *`. */
function pieces(pattern: string, powershell = false): { text: string; openL: boolean; openR: boolean }[] {
  const raw = pattern.trim().replace(/:\*$/, " *").split("*");
  const out: { text: string; openL: boolean; openR: boolean }[] = [];
  raw.forEach((part, i) => {
    const words = flatten(part, powershell).split(/\s+/).filter(Boolean);
    words.forEach((text, j) => {
      out.push({
        text,
        openL: j === 0 && i > 0 && !/^\s/.test(part),
        openR: j === words.length - 1 && i < raw.length - 1 && !/\s$/.test(part),
      });
    });
  });
  return out;
}

const WORD = /[A-Za-z0-9_.\/-]/;
/** Where `piece` occurs in `text` from `from` on, standing as a whole word
 *  except on an edge a `*` touches. */
function wordAt(text: string, piece: { text: string; openL: boolean; openR: boolean }, from: number): number {
  const p = piece.text;
  for (let at = text.indexOf(p, from); at !== -1; at = text.indexOf(p, at + 1)) {
    const before = at === 0 ? "" : text[at - 1]!;
    const after = text[at + p.length] ?? "";
    // A path before a command (`/usr/bin/git status`) is still that command.
    const leftOk = piece.openL || !WORD.test(p[0]!) || !WORD.test(before) || before === "/";
    const rightOk = piece.openR || !WORD.test(p.at(-1)!) || !WORD.test(after);
    if (leftOk && rightOk) return at;
  }
  return -1;
}

/** A command line or a pattern as the check reads both alike. */
function flatten(text: string, powershell: boolean): string {
  return powershell ? text.replace(/`\r?\n/g, "").replace(/[\\/]/g, " ").replace(/["'`]/g, "") : text.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "");
}

/** Whether a command line's literal text may hold the pattern's command
 *  (a word a variable supplies when it runs is not seen): each of its fixed
 *  words found in order, as whole words, with anything between them (a
 *  flag, a redirection: `git -C x push`, `git 2>/dev/null status`), anywhere in the line — inside
 *  `$(…)`, `sh -c "…"`, after `&&` alike, quotes and backslashes taken out
 *  (`git "status"` is `git status` to the shell). Wider than a shell's
 *  reading on purpose (it can refuse a line that only prints the words),
 *  never narrower; linear, so a pattern cannot stall the check. */
function commandMayMatch(pattern: string, command: string, caseless: boolean): boolean {
  const fold = (t: string) => (caseless ? t.toLowerCase() : t);
  // PowerShell: a backtick ends a line that goes on, and `Module\Get-Content` is Get-Content.
  // A shell: backslash-newline is nothing, quotes and backslashes are taken out.
  const text = fold(flatten(command, caseless).replace(/\s+/g, " "));
  let from = 0;
  for (const piece of pieces(pattern, caseless)) {
    const at = wordAt(text, { ...piece, text: fold(piece.text) }, from);
    if (at === -1) return false;
    from = at + piece.text.length;
  }
  return true;
}

/** Why this call is refused under the skill's limit, or null when it may run.
 *  The limit steers the turn a skill starts; it is not a security wall —
 *  the sandbox and the person's asks are. */
export function skillToolRefusal(limit: SkillToolLimit, tool: string, input: Record<string, unknown> = {}): string | null {
  // `mcp__crm` and `mcp__crm__*` are every tool of that MCP server.
  // `mcp__crm` and `mcp__crm__*` are every tool of that server. A server's own name may hold `__`
  // (`sales__eu`), so `mcp__a__b` may be one tool or a whole server: refused as both — a limit may
  // refuse more than meant, never less.
  const prefix = (t: string) => (t.startsWith("mcp__") ? `${t.replace(/__\*$/, "")}__` : null);
  const off = limit.tools.find((t) => t === tool || (prefix(t) !== null && tool.startsWith(prefix(t)!)));
  if (off) return `the skill this turn follows turns ${off} off (disallowed-tools)`;
  const command = typeof input.command === "string" ? input.command : null;
  for (const { tool: t, pattern } of limit.patterns) {
    if (t !== tool) continue;
    // A call of a pattern-limited tool with no command line to read, or one too long to read in
    // bounded time, is refused, not let through.
    if (command === null || command.length > MAX_LIMIT_COMMAND || commandMayMatch(pattern, command, t === "PowerShell")) return `the skill this turn follows turns \`${t}(${pattern})\` off (disallowed-tools); a line that only mentions it is refused too`;
  }
  return null;
}
