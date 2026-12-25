// Model and effort words: which model family or level a word in `model:`
// or `effort:` names. Its own module, importing nothing, so a caller that
// needs these few functions does not load the whole of store.ts and everything
// it reaches (FOL-265: foldrun code loaded all of core, about 67 MB, for
// resolveModel and resolveEffort on every turn), nor the frontmatter table,
// which reads the effort levels from here (26 Dec 2026).

/** The effort levels; store.ts and the frontmatter schema re-export them. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export const EFFORT_ALIASES: Readonly<Record<string, (typeof EFFORT_LEVELS)[number]>> = {
  min: "low",
  minimal: "low",
  lowest: "low",
  fast: "low",
  quick: "low",

  med: "medium",
  mid: "medium",
  moderate: "medium",
  normal: "medium",
  balanced: "medium",

  default: "high", // the SDK's default, said out loud
  deep: "high",

  "x-high": "xhigh",
  "extra-high": "xhigh",
  extrahigh: "xhigh",
  "very-high": "xhigh",
  veryhigh: "xhigh",
  higher: "xhigh",

  maximum: "max",
  highest: "max",
  full: "max",
};

// Model selection (owner, 6 Dec 2026, FOL-753): a model is named by its
// real family — `fable`, `opus`, `sonnet`, `haiku` — and a bare family name
// is that family's latest model (the Agent SDK's own aliases, which a
// provider block or the platform may point elsewhere through the SDK's
// ANTHROPIC_DEFAULT_<FAMILY>_MODEL env). A version pins: `opus-5.5` (or
// `opus-5-5`) is `claude-opus-5-5`. A full id or `provider/model` is passed
// straight through. The old tier words (`fast`, `default`, `max` and their
// synonyms) are gone, no alias: `foldrun check` names the family to write
// instead, and a step that still says one is refused before it runs.

/** The Claude families, newest-largest first. */
export const CLAUDE_FAMILIES = ["fable", "opus", "sonnet", "haiku"] as const;
export type ClaudeFamily = (typeof CLAUDE_FAMILIES)[number];

/** What a step runs on when nothing names a model. The platform may set
 *  its own (console `models.default`); this is the runtime's. */
export const DEFAULT_MODEL: ClaudeFamily = "sonnet";

const FAMILY_SET: ReadonlySet<string> = new Set(CLAUDE_FAMILIES);

// `opus-5.5`, `opus-5-5`, `claude-opus-5-5`, `claude-opus-5-5-20261101`:
// the family and its version.
const PINNED = /^(?:claude-)?(fable|opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?(?:-(\d{8}))?$/;

/** Which Claude family a model word names — bare (`opus`) or pinned
 *  (`opus-5.5`, `claude-opus-5-5`) — or null when it names none. */
export function claudeFamily(value: unknown): ClaudeFamily | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const word = value.trim().toLowerCase().replace(/\[1m\]$/, "");
  if (FAMILY_SET.has(word)) return word as ClaudeFamily;
  const m = PINNED.exec(word);
  return m ? (m[1] as ClaudeFamily) : null;
}

/** The SDK env that points a family's alias at another id. */
/** Each Claude family's latest that foldrun prices, where the environment
 *  names no model for it (ANTHROPIC_DEFAULT_<FAMILY>_MODEL). The SDK's
 *  binary would otherwise resolve a bare family to its own newest, which
 *  foldrun may not price yet (22 Dec 2026: sonnet -> claude-sonnet-5-6, 402). */
export const LATEST_FAMILY_MODELS: Readonly<Record<ClaudeFamily, string>> = {
  fable: "claude-fable-5-2",
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-6",
  opus: "claude-opus-5-6",
};

export const FAMILY_ENV_NAMES: Readonly<Record<ClaudeFamily, string>> = {
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
};

/** What a resolved model is sent as under an env: a bare family the env
 *  remaps is the env's id, anything else itself. The one place every
 *  family's remap is read (admission, funding, catalogue, prices). */
export function wireModelOf(model: string, env: Record<string, string | undefined>): string {
  return familyRemap(model, env) ?? model;
}

/** The id an env points a bare family at (trimmed), or undefined when the
 *  word is not a bare family or its variable is unset or blank. The one
 *  lookup admission and the engine both use. */
export function familyRemap(model: string, env: Record<string, string | undefined>): string | undefined {
  const lower = model.trim().toLowerCase();
  if (!FAMILY_SET.has(lower)) return undefined;
  const id = env[FAMILY_ENV_NAMES[lower as ClaudeFamily]]?.trim();
  return id ? id : undefined;
}

/** True when the word is a bare family name (the family's latest). */
export function isLatestFamily(value: unknown): value is ClaudeFamily {
  return typeof value === "string" && FAMILY_SET.has(value.trim().toLowerCase());
}

/** The id a model word is sent as. Unset → DEFAULT_MODEL; a bare family →
 *  itself (the SDK's alias for its latest); `opus-5.5` → `claude-opus-5-5`;
 *  anything else as written (a full id, `provider/model`, a provider's own
 *  name). A retired tier word is passed through too: callers refuse it
 *  first with `retiredModelWord`, never here. */
export function resolveModel(value?: unknown): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : DEFAULT_MODEL;
  const lower = raw.toLowerCase();
  if (FAMILY_SET.has(lower)) return lower;
  // A retired tier word still stored in a project (written before 6 Dec
  // 2026) runs on the family it always ran on; check and deploy refuse it,
  // so a new one is never written (FOL-753 M1c).
  if (Object.hasOwn(RETIRED, lower)) return RETIRED[lower]!;
  // The same shapes claudeFamily reads: `opus-5.5`, `opus-5-5`,
  // `opus-5-5-20261101` become the full id; `claude-…` is already one.
  const m = PINNED.exec(lower);
  if (m && !lower.startsWith("claude-")) return `claude-${m[1]}-${m[2]}${m[3] ? `-${m[3]}` : ""}${m[4] ? `-${m[4]}` : ""}`;
  return raw;
}

// The words `model:` took before 6 Dec 2026, each with the family it ran
// on, so `foldrun check` and a refused step can say what to write instead.
// `haiku`, `sonnet` and `opus` were synonyms too; they are family names now.
const RETIRED: Readonly<Record<string, ClaudeFamily>> = {
  fast: "haiku", small: "haiku", cheap: "haiku", mini: "haiku", light: "haiku", low: "haiku",
  default: "sonnet", standard: "sonnet", base: "sonnet", balanced: "sonnet", mid: "sonnet", medium: "sonnet", normal: "sonnet",
  max: "opus", large: "opus", big: "opus", best: "opus", smart: "opus", high: "opus", deep: "opus",
};

/** The family a retired tier word (`fast`, `default`, `max`, `small`, …)
 *  ran on, or null when the word is not one. */
export function retiredModelWord(value: unknown): ClaudeFamily | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const word = value.trim().toLowerCase();
  return Object.hasOwn(RETIRED, word) ? RETIRED[word]! : null;
}

/** The sentence every surface says about a retired word. */
export function retiredModelMessage(value: string): string {
  const family = retiredModelWord(value);
  return `model: "${value}" is no longer a model name — name the model: ${family ? `\`${family}\` (what "${value}" ran on), or ` : ""}fable, opus, sonnet or haiku (the latest of each), a pinned version such as opus-5.5, or provider/model`;
}

/** Why a word cannot be written as an agent's `model:` — empty, more than
 *  one word, or a retired tier word — or null when it can. The one check the
 *  agents route's PATCH and `foldrun agent link --model` make, so the
 *  dashboard and the terminal accept the same names. Which models are on
 *  for an account is the platform's catalogue, checked when a run starts. */
export function modelWordProblem(value: unknown): string | null {
  const names = "fable, opus, sonnet or haiku (the latest of each), a pinned version such as opus-5.5, a full model id, or provider/model";
  if (typeof value !== "string" || !value.trim()) return `model: names a model — ${names}`;
  const word = value.trim();
  if (retiredModelWord(word)) return retiredModelMessage(word);
  // The grammar namedSupplyModel routes by (model-supply.ts), so a name
  // accepted here is one the runner sends where it says; `[1m]` only on a
  // Claude name, as claudeFamily reads it. Shown JSON-quoted: a newline or
  // a terminal escape in it is printed, never acted on.
  // `[1m]` goes on a bare family or a full claude- id, which the SDK reads;
  // resolveModel would pass `opus-5.5[1m]` on unresolved, so not on a pin.
  const stripped = word.replace(/\[1m\]$/i, "");
  const long = stripped !== word && !word.includes("/") && (isLatestFamily(stripped) || /^claude-/i.test(stripped));
  const bare = long ? stripped : word;
  const slash = bare.indexOf("/");
  const parts = slash < 0 || (slash > 0 && slash < bare.length - 1);
  if (!parts || !/^[A-Za-z0-9][\w.:/-]{0,199}$/.test(bare)) return `model: ${JSON.stringify(word.slice(0, 60))} is not a model name — ${names}`;
  // provider/model only for a provider the runner routes by name.
  if (slash > 0 && !providerOfName(bare)) return `model: ${JSON.stringify(word.slice(0, 60))} names no provider foldrun routes to — ${Object.keys(PROVIDER_NAME_ALIASES).join(", ")} before the slash`;
  return null;
}

// Effort is the other half of model selection, and the orthogonal one: the
// model is which brain, effort is how long it thinks before answering. The
// five levels are the SDK's own union — we neither invent our own scale nor
// narrow theirs, so a level added upstream is one line here.
export type Effort = (typeof EFFORT_LEVELS)[number];

/** A blank model or effort setting inherits from the next scope. */
export function settingWord(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * `null` for both "not set" and "not a level we know" — unlike a model, the
 * set is closed, so passing an unrecognised word through would be a 400 from
 * the API rather than someone's pinned choice. Callers that can report say
 * which it was with `isEffortWord`.
 */
export function resolveEffort(value: unknown): Effort | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const word = value.trim().toLowerCase();
  return EFFORT_LEVELS.find((level) => level === word) ?? (Object.hasOwn(EFFORT_ALIASES, word) ? EFFORT_ALIASES[word] : null);
}

/** True when a non-empty `effort:` was written but names no level — the
 *  one case worth a line in the run trace, because silence there looks
 *  exactly like the setting having been applied. */
export function isEffortWord(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0 && resolveEffort(value) === null;
}

/** A provider name as a caller may write it in `provider/model`, to the
 *  provider it is (`kimi` → `moonshot`). The one list: the gateway, a step's
 *  own `model:` (model-supply.ts PROVIDER_ALIASES) and `second_model:`. */
export const PROVIDER_NAME_ALIASES: Readonly<Record<string, string>> = {
  anthropic: "anthropic",
  claude: "anthropic",
  deepseek: "deepseek",
  moonshot: "moonshot",
  kimi: "moonshot",
  openai: "openai",
  gemini: "gemini",
  google: "gemini",
  zai: "zai",
  "z-ai": "zai",
  glm: "zai",
  zhipu: "zai",
  qwen: "qwen",
  alibaba: "qwen",
  minimax: "minimax",
  mimo: "mimo",
  xiaomi: "mimo",
  bedrock: "bedrock",
};

/** The provider a `provider/model` name is, by the list above; null when it
 *  names none, or one the list does not know. */
export function providerOfName(name: string): string | null {
  const slash = name.indexOf("/");
  return slash > 0 ? (PROVIDER_NAME_ALIASES[name.slice(0, slash).toLowerCase()] ?? null) : null;
}
