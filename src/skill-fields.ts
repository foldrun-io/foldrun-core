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
  model: "the agent's or flow's `model:` sets the model in foldrun; in koder, `/model`",
  effort: "the agent's or flow's `effort:` sets it in foldrun; in koder, `/model`",
  context: "a forked run is a sub-agent in foldrun: name one in the agent's `subagents:`",
  agent: "a forked run is a sub-agent in foldrun: name one in the agent's `subagents:`",
  background: "a forked run is a sub-agent in foldrun: name one in the agent's `subagents:`",
  hooks: "hooks live in `hooks/` and are turned on by the agent's, flow's or AGENTS.md's `hooks:`",
  shell: "foldrun runs commands in its sandbox's shell; `!` command blocks in a skill are not run",
  paths: "foldrun loads a skill on run tags (`when:`), not on the files a session touches",
  "allowed-tools": "an agent's tools come from its `tools:`; a skill neither adds nor pre-approves one",
  "disallowed-tools": "an agent's tools come from its `tools:` and `disallowedTools:`; a skill does not change them",
  arguments: "foldrun does not fill `$ARGUMENTS` or `$name` in a skill yet",
};

/** The Claude Code fields this skill sets that foldrun does not act on,
 *  each with where that setting lives here. */
export function skillPortability(skill: Record<string, unknown>): { key: string; message: string }[] {
  return Object.entries(SKILL_FIELDS_ELSEWHERE)
    .filter(([key]) => skill[key] !== undefined && skill[key] !== null)
    .map(([key, home]) => ({ key, message: `\`${key}:\` is a Claude Code skill field foldrun does not act on in a skill — ${home}` }));
}
