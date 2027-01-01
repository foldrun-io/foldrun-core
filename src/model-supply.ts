// "foldrun's models": the platform's own keys for a few providers, which a
// hosted account may choose instead of bringing its own (3 Nov 2026).
//
// One table, read by both halves:
//   - the runner (core) builds the step's provider block from it and grants
//     the key to the egress proxy as a supply grant (egress.ts SupplyGrant),
//     so the key never reaches the pod;
//   - the proxy's model gateway (foldrun-platform model-gateway.ts) fills
//     that grant only in the provider's auth header, on the provider's model
//     routes, and meters every call — the bill comes from the gateway.
//
// A provider here is offered only where the platform holds its key (set by
// an operator in the console, sealed in the platform's store — never in the
// environment), the operator lists it, and the price list names the model.

import { resolveDeferredTools } from "./deferred-tools.ts";
import { providerPreset, type WireFormat } from "./model-providers.ts";
import { CLAUDE_FAMILIES, FAMILY_ENV_NAMES, LATEST_FAMILY_MODELS, PROVIDER_NAME_ALIASES, claudeFamily, modelWordProblem, resolveModel, type ClaudeFamily } from "./model-names.ts";
import { fitEffort, EFFORT_ORDER } from "./effort-fit.ts";

export type SupplyProviderName = "anthropic" | "openai" | "gemini" | "deepseek" | "moonshot" | "zai" | "qwen" | "minimax" | "mimo" | "bedrock";

export interface SupplyProvider {
  name: SupplyProviderName;
  /** The preset the step's provider block is built from (providers.ts);
   *  "" when the runtime has none for this provider. */
  preset: string;
  /** The endpoint, where the preset has none (a per-account address) or
   *  there is no preset: the one place the platform's key is used. */
  baseUrl?: string;
  /** The provider's wire format. `converse` (Bedrock) is spoken by
   *  foldrun's door alone (core converse.ts): a step reaches it only
   *  through the door, never with a provider block of its own. */
  format: WireFormat | "converse";
  /** The one host the key is granted to. */
  host: string;
  /** The header the key may be filled in, and its exact shape: the whole
   *  value of x-api-key, or "Bearer <key>" in authorization. Anywhere else —
   *  the URL, the body, another header — is refused. */
  auth: "x-api-key" | "bearer" | "sigv4";
  /** Paths (the URL's pathname, exact) a call is metered on: POST only. */
  metered: string[];
  /** Paths that cost nothing and may pass unmetered (GET model lists, a
   *  free token count). Anything not listed in either is refused. */
  free: { method: "GET" | "POST"; path: string }[];
  /** How a request is reshaped before it leaves (the gateway applies it,
   *  shapeRequest). The agent runtime sends Claude's whole surface —
   *  `thinking: {type: adaptive, display}`, `output_config.effort` in five
   *  words, `context_management` — and a compatible endpoint documents
   *  less: what it does with the rest is not stated, so it is not sent. */
  send?: SendShape;
}

export interface SendShape {
  /** Only these top-level fields are sent; any other is dropped. */
  fields?: string[];
  /** These top-level fields are dropped. */
  drop?: string[];
  /** The keys of `thinking` that are sent; null drops `thinking` whole. */
  thinking?: string[] | null;
  /** `thinking.type` as this provider spells it (Claude Code sends
   *  `adaptive` to newer models; an endpoint that documents enabled |
   *  disabled alone gets `enabled`). A type not listed is sent as it is. */
  thinkingType?: Record<string, string>;
  /** `output_config.effort`, as this provider spells it. */
  effort?: Record<string, string>;
  /** A `system` message inside `messages` (Anthropic's mid-conversation
   *  instructions, which the SDK sends) folded into the user turn before
   *  it: the endpoint documents user and assistant roles only. */
  mergeSystemMessages?: boolean;
  /** Resolve tool references into definitions and drop still-deferred tools
   *  for endpoints without Anthropic's tool search. */
  dropDeferredTools?: boolean;
  /** The endpoint reads only `tool_choice: auto` and ignores a JSON schema,
   *  without saying so: both are asked for in the system prompt instead. The
   *  model follows them as instructions; nothing guarantees it. */
  askInWords?: boolean;
  /** Models of this provider that take less than the rest, first match wins. */
  models?: { match: RegExp; effort?: Record<string, string>; alwaysThinks?: boolean }[];
}

export const SUPPLY_PROVIDERS: Record<SupplyProviderName, SupplyProvider> = {
  anthropic: {
    name: "anthropic",
    preset: "anthropic",
    format: "anthropic",
    host: "api.anthropic.com",
    auth: "x-api-key",
    metered: ["/v1/messages"],
    free: [
      { method: "POST", path: "/v1/messages/count_tokens" },
      { method: "GET", path: "/v1/models" },
    ],
  },
  openai: {
    name: "openai",
    preset: "openai",
    // The Responses API, not Chat Completions: GPT-6 Astra and GPT-6.1 Sol
    // call tools on Responses alone, GPT-6 Luna on Chat Completions only
    // with reasoning off (OpenAI's model pages, 3 Nov 2026).
    format: "responses",
    host: "api.openai.com",
    auth: "bearer",
    metered: ["/v1/responses"],
    free: [{ method: "GET", path: "/v1/models" }],
  },
  gemini: {
    name: "gemini",
    preset: "gemini",
    format: "openai",
    host: "generativelanguage.googleapis.com",
    auth: "bearer",
    metered: ["/v1beta/openai/chat/completions"],
    free: [{ method: "GET", path: "/v1beta/openai/models" }],
  },
  // DeepSeek and Moonshot (owner, 3 Nov 2026: directly, not through
  // OpenRouter, whose price depends on which host it routes a call to).
  // Both speak Anthropic's Messages API at /anthropic/v1/messages and report
  // usage the same way; neither prices a provider-run tool we allow
  // (DeepSeek's web search is a typed tool, refused like Anthropic's).
  deepseek: {
    name: "deepseek",
    preset: "deepseek",
    format: "anthropic",
    host: "api.deepseek.com",
    auth: "x-api-key",
    metered: ["/anthropic/v1/messages"],
    free: [],
    // api-docs.deepseek.com/api/create-message (3 Nov 2026): thinking.type
    // enabled|disabled|adaptive (adaptive = enabled), budget_tokens ignored;
    // effort takes every word ours does (medium and xhigh = high). Context
    // editing and thinking.display are not in its schema.
    send: { drop: ["context_management"], thinking: ["type", "budget_tokens"], mergeSystemMessages: true, dropDeferredTools: true },
  },
  moonshot: {
    name: "moonshot",
    preset: "moonshot",
    format: "anthropic",
    host: "api.moonshot.ai",
    auth: "bearer",
    metered: ["/anthropic/v1/messages"],
    free: [],
    // platform.kimi.ai/docs/api/messages (3 Nov 2026): the request schema is
    // these fields alone; `thinking` is K2-only (K3.1 Pro always thinks);
    // effort is low | high | max; temperature and top_p are fixed (any
    // other value is an error).
    send: {
      fields: ["model", "messages", "max_tokens", "system", "stream", "stop_sequences", "tools", "tool_choice", "metadata", "cache_control", "output_config"],
      thinking: null,
      effort: { minimal: "low", low: "low", medium: "high", high: "high", xhigh: "high", max: "max" },
      mergeSystemMessages: true,
      dropDeferredTools: true,
    },
  },
  // Four more open-weight coding families (owner, 10 Nov 2026), each on its
  // own Anthropic-format endpoint, pay-as-you-go keys (a coding-plan key is
  // a different product). What each documents was read from its own docs on
  // 10 Nov 2026; `service_tier` is dropped everywhere — MiniMax bills its
  // priority tier at 1.5x, and the others do not say what it does.
  zai: {
    name: "zai",
    preset: "zai",
    format: "anthropic",
    host: "api.z.ai",
    auth: "bearer",
    metered: ["/api/anthropic/v1/messages"],
    free: [],
    // docs.z.ai documents no request schema for its Anthropic endpoint, only
    // that Claude Code runs on it; its OpenAI one takes thinking.type
    // enabled | disabled. Context editing and tool search are Claude's alone;
    // top_k and speed are in none of its schemas.
    // Effort and thinking by model (docs.z.ai chat-completion, 1 Jan 2027):
    // GLM-5.3 and 5.4 always think and take low | high | max; GLM-5.2 takes
    // every word and runs high or max; older ones take no effort. Medium and
    // xhigh go up, as Z.ai itself maps them on 5.2.
    send: {
      drop: ["context_management", "service_tier", "top_k", "speed"],
      thinking: ["type", "budget_tokens"],
      thinkingType: { adaptive: "enabled" },
      // Measured 1 Jan 2027: any, tool and none all ran as auto, and a schema
      // came back as prose.
      askInWords: true,
      models: [
        { match: /^glm-5\.[34](?:$|[-[])/i, alwaysThinks: true, effort: { minimal: "low", low: "low", medium: "high", high: "high", xhigh: "max", max: "max" } },
        { match: /^glm-5\.2(?:$|[-[])/i, effort: { low: "high", medium: "high", high: "high", xhigh: "max", max: "max" } },
        { match: /^glm-/i, effort: {} },
      ],
      mergeSystemMessages: true,
      dropDeferredTools: true,
    },
  },
  qwen: {
    name: "qwen",
    preset: "qwen",
    // The preset's address is per account and per plan; the platform's
    // pay-as-you-go key is used on the region-wide Singapore host.
    baseUrl: "https://dashscope-intl.aliyuncs.com/apps/anthropic",
    format: "anthropic",
    // Alibaba Model Studio, Singapore: the region-wide host (still fully
    // supported; the per-workspace host differs per account).
    host: "dashscope-intl.aliyuncs.com",
    auth: "x-api-key",
    metered: ["/apps/anthropic/v1/messages"],
    free: [],
    // alibabacloud.com/help/en/model-studio/anthropic-api-messages (5 Nov
    // 2026): thinking.type enabled | disabled, budget_tokens; effort xhigh |
    // medium | low (max and high run as xhigh); user and assistant roles
    // only. Web search is a typed tool, refused like Anthropic's.
    send: { drop: ["context_management", "service_tier"], thinking: ["type", "budget_tokens"], thinkingType: { adaptive: "enabled" }, mergeSystemMessages: true, dropDeferredTools: true },
  },
  minimax: {
    name: "minimax",
    preset: "minimax",
    format: "anthropic",
    host: "api.minimax.io",
    auth: "bearer",
    metered: ["/anthropic/v1/messages"],
    free: [{ method: "GET", path: "/anthropic/v1/models" }],
    // platform.minimax.io/docs/api-reference/text-chat-anthropic (10 Nov
    // 2026): thinking.type disabled | adaptive (no budget); effort takes
    // every word ours does; no system role in messages (roles alternate);
    // context_management, stop_sequences and top_k ignored.
    send: { drop: ["context_management", "service_tier"], thinking: ["type"], thinkingType: { enabled: "adaptive" }, mergeSystemMessages: true, dropDeferredTools: true },
  },
  mimo: {
    name: "mimo",
    preset: "",
    baseUrl: "https://api.xiaomimimo.com/anthropic",
    format: "anthropic",
    host: "api.xiaomimimo.com",
    auth: "bearer",
    metered: ["/anthropic/v1/messages"],
    free: [],
    // mimo.mi.com/static/docs/api/chat/anthropic-api-post (10 Nov 2026):
    // the request schema is these fields alone; thinking.type enabled |
    // disabled; a system role in messages is accepted; no effort.
    send: {
      fields: ["model", "messages", "max_tokens", "system", "stream", "stop_sequences", "temperature", "top_p", "tools", "tool_choice", "thinking"],
      thinking: ["type"],
      thinkingType: { adaptive: "enabled" },
      dropDeferredTools: true,
    },
  },
  // Amazon Bedrock (owner, 10 Dec 2026): models foldrun runs on its own
  // AWS account (us-east-2), paid from wallet top-ups only (the gateway's
  // wallet-only gate). No key: the gateway signs each call (SigV4) with the
  // short-lived credentials of its pod's IAM role. Converse only — the one
  // Bedrock route that reads a prompt cache back (measured 3 Dec 2026).
  // The model id goes in the path (/model/<id>/converse-stream); the path
  // listed here is the route's name, matched by routeRule.
  bedrock: {
    name: "bedrock",
    preset: "",
    format: "converse",
    host: "bedrock-runtime.us-east-2.amazonaws.com",
    auth: "sigv4",
    metered: ["/model/converse-stream"],
    free: [],
  },
};

export const SUPPLY_PROVIDER_NAMES = Object.keys(SUPPLY_PROVIDERS) as SupplyProviderName[];

/** How each reads to a person: on a step's credential line, in Settings. */
export const SUPPLY_TITLES: Record<SupplyProviderName, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  deepseek: "DeepSeek",
  moonshot: "Moonshot Kimi",
  zai: "Z.ai GLM",
  qwen: "Alibaba Qwen",
  minimax: "MiniMax",
  mimo: "Xiaomi MiMo",
  bedrock: "Amazon Bedrock",
};

export function isSupplyProvider(name: unknown): name is SupplyProviderName {
  return typeof name === "string" && Object.hasOwn(SUPPLY_PROVIDERS, name);
}

/** A provider name as a caller may write it in `provider/model`. One list
 *  for the gateway (foldrun-platform gateway-door.ts) and a step's own
 *  `model:` (runner.ts), so a name routes the same everywhere. */
export const PROVIDER_ALIASES = PROVIDER_NAME_ALIASES as Readonly<Record<string, SupplyProviderName>>;

export const MODEL_FAMILY_PROVIDERS: ReadonlyMap<string, SupplyProviderName> = new Map([
  ...CLAUDE_FAMILIES.map((family) => [family, "anthropic"] as const),
  ["ergo", "bedrock"],
]);

/** A bare model name's provider by its prefix, or null when the name says
 *  none (a Claude id, or one this list does not know). */
function prefixProvider(model: string): SupplyProviderName | null {
  const m = model.toLowerCase();
  if (m.startsWith("deepseek-")) return "deepseek";
  if (m.startsWith("kimi-") || m.startsWith("moonshot-")) return "moonshot";
  if (m.startsWith("gpt-") || /^o\d/.test(m)) return "openai";
  if (m.startsWith("gemini-")) return "gemini";
  if (m.startsWith("glm-")) return "zai";
  if (m.startsWith("qwen")) return "qwen";
  if (m.startsWith("minimax-")) return "minimax";
  if (m.startsWith("mimo-")) return "mimo";
  return null;
}

/** The provider a model name names, and the name the provider knows:
 *  `provider/model`, else a bare name's known family or prefix, else
 *  Anthropic. Family names are left for the platform to resolve. Null
 *  for a `provider/` this list does not know. */
export function providerOfModel(model: string): { provider: SupplyProviderName; model: string } | null {
  const slash = model.indexOf("/");
  if (slash > 0) {
    const p = PROVIDER_ALIASES[model.slice(0, slash).toLowerCase()];
    return p ? { provider: p, model: model.slice(slash + 1) } : null;
  }
  return { provider: MODEL_FAMILY_PROVIDERS.get(model.toLowerCase()) ?? prefixProvider(model) ?? "anthropic", model };
}

/** An explicit provider, catalogue family or recognized model prefix. Tier
 *  words and unknown names leave the account's provider in charge. */
export function namedSupplyModel(value: unknown): { provider: SupplyProviderName; model: string } | null {
  if (typeof value !== "string" || modelWordProblem(value)) return null;
  const raw = value.trim();
  if (raw.includes("/")) {
    const r = providerOfModel(raw);
    return r && r.model ? r : null;
  }
  if (claudeFamily(raw) || /^claude-/i.test(raw)) return { provider: "anthropic", model: resolveModel(raw) };
  const named = providerOfModel(raw);
  return named && named.provider !== "anthropic" ? named : null;
}

/** The placeholder name a supply grant is filed under in a step's lease. */
export const SUPPLY_KEY_NAME = "FOLDRUN_SUPPLY_KEY";

/**
 * What the platform says about one account's model supply, before any
 * provider: block of its own is considered (a written block always wins):
 *   none     — it did not choose foldrun's models: its own key, as before
 *   foldrun  — it chose them and they are on: run on the platform's key;
 *              with `via: "login"`, on the account's Claude subscription
 *              instead (16 Nov 2026: an account holding a Claude Code plan
 *              runs its routines and sessions on Claude, counted in the
 *              plan's monthly and weekly windows like its Claude Code calls)
 *   refused  — it chose them and they cannot be had now (switched off, the
 *              provider withdrawn, the account refused). The step FAILS
 *              with the reason: never quietly onto the account's stored
 *              key, and never onto the operator's.
 */
export type SupplyAnswer =
  | { kind: "none" }
  | {
      kind: "foldrun";
      provider: SupplyProviderName;
      tiers: SupplyTiers;
      /** The price list's output ceiling per model id: the most one reply
       *  may be on the platform's key, told to the runtime up front. */
      ceilings?: Record<string, number>;
      /** "login": the calls go on the platform's Claude logins, as the
       *  account's subscription — the proxy sends them through the gateway's
       *  login path (pool, windows, extra usage), not metered on an API key.
       *  Anthropic only. Absent: the platform's API key, metered. */
      via?: "login";
      /** One door (23 Nov 2026): the platform's egress proxy answers foldrun's
       *  door (SUPPLY_DOOR), so the step's calls go there, in Anthropic's
       *  format, by door names. Absent: the provider's own endpoint, as
       *  before — what a platform whose proxy does not know the door gets. */
      door?: boolean;
    }
  | { kind: "refused"; reason: string };

/** The token a supply provider block carries: a marker, not a secret. The
 *  proxy grant built from it is a supply grant (egress.ts grantModelKey),
 *  which the proxy fills with the platform's key. Sent anywhere unproxied
 *  it is only a word a provider refuses. */
const MARKER = "foldrun-supply:";
/** `+login` after the provider: the subscription's marker (SupplyAnswer.via). */
const VIA_LOGIN = "+login";
/** `+operator`: the operator's own model credential, for an account the
 *  operator runs on it (one door, 23 Nov 2026) — served at foldrun's door,
 *  which reads the credential itself and asks the platform again whether
 *  this account may use it; the marker alone grants nothing. */
const VIA_OPERATOR = "+operator";
export type SupplyVia = "login" | "operator";
/** `+operator+metered`: the operator's credential, metered at foldrun's door
 *  — the door is the step's one meter (store.ts meteredAtDoor). A lease with
 *  the plain `+operator` (a worker from before) is served unmetered, its
 *  step's tokens billed instead: never both (Codex review, 23 Nov 2026). */
const METERED = "+metered";
export const OPERATOR_DOOR_TOKEN = `${MARKER}anthropic${VIA_OPERATOR}${METERED}`;
export const supplyToken = (provider: SupplyProviderName, via?: SupplyVia) => `${MARKER}${provider}${via === "login" ? VIA_LOGIN : via === "operator" ? VIA_OPERATOR : ""}`;
export function supplyProviderOfToken(value: string | null | undefined): SupplyProviderName | null {
  if (typeof value !== "string" || !value.startsWith(MARKER)) return null;
  let p = value.slice(MARKER.length);
  if (p.endsWith(VIA_OPERATOR + METERED)) p = p.slice(0, -METERED.length);
  for (const suffix of [VIA_LOGIN, VIA_OPERATOR]) {
    if (p.endsWith(suffix)) {
      p = p.slice(0, -suffix.length);
      // A subscription, and the operator's credential, are Claude's alone.
      if (p !== "anthropic") return null;
    }
  }
  return isSupplyProvider(p) ? p : null;
}
/** "login" or "operator" when the marker says so, else null. */
export function supplyViaOfToken(value: string | null | undefined): SupplyVia | null {
  if (supplyProviderOfToken(value) === null) return null;
  const v = String(value);
  return v.endsWith(VIA_LOGIN) ? "login" : v.endsWith(VIA_OPERATOR) || v.endsWith(VIA_OPERATOR + METERED) ? "operator" : null;
}
/** Is it the operator's marker the door meters (OPERATOR_DOOR_TOKEN)? */
export const supplyMeteredOfToken = (value: string | null | undefined): boolean => typeof value === "string" && value === OPERATOR_DOOR_TOKEN;

/** The model env a step on the operator's own credential runs with when
 *  its calls go through foldrun's door (one door): the door and the
 *  operator's marker in place of the credential, the operator's tier ids
 *  kept. The credential itself never enters the lease or the pod. */
export function operatorDoorEnv(
  platformEnv: Record<string, string | undefined>,
  families: Partial<Record<ClaudeFamily, string>> = {},
): Record<string, string | undefined> {
  // Every family is pinned: the platform's own variable, else the console's
  // family map, else foldrun's priced latest. Left unset, the SDK binary
  // picks its own newest, which foldrun may not price (22 Dec 2026).
  const pin = (f: ClaudeFamily) => platformEnv[FAMILY_ENV_NAMES[f]]?.trim() || families[f]?.trim() || LATEST_FAMILY_MODELS[f];
  return {
    ANTHROPIC_BASE_URL: SUPPLY_DOOR,
    ANTHROPIC_API_KEY: OPERATOR_DOOR_TOKEN,
    ANTHROPIC_AUTH_TOKEN: "",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: pin("haiku"),
    ANTHROPIC_DEFAULT_SONNET_MODEL: pin("sonnet"),
    ANTHROPIC_DEFAULT_OPUS_MODEL: pin("opus"),
    ANTHROPIC_DEFAULT_FABLE_MODEL: pin("fable"),
  };
}

/**
 * The one door every call on foldrun's models goes through (owner, 23 Nov
 * 2026: "one door for everything, local or in cloud"): a name the egress
 * proxy answers itself, in-process, with the API door's own code
 * (gateway-door.ts serveModelCall) — the same provider routing, credential,
 * translation and metering a call from a computer gets at api.foldrun.*.
 * Never resolved and never reached unproxied: a step on foldrun's models
 * runs only behind the proxy (runner.ts refuses it elsewhere).
 */
export const SUPPLY_DOOR_HOST = "models.foldrun.internal";
export const SUPPLY_DOOR = `https://${SUPPLY_DOOR_HOST}`;
export function isSupplyDoor(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).host === SUPPLY_DOOR_HOST;
  } catch {
    return false;
  }
}

/** Check the upstream before egress replaces its URL. A generic egress
 *  lease forwards Messages unchanged. Only a supply grant gets shapeRequest. */
export function supportsToolReferences(base: string | undefined, supply?: string): boolean {
  if (!base || isSupplyDoor(base)) return true;
  try {
    const url = new URL(base);
    if (url.origin === "https://api.anthropic.com") return true;
    if (!isSupplyProvider(supply)) return false;
    const provider = SUPPLY_PROVIDERS[supply];
    return url.host === provider.host && provider.send?.dropDeferredTools === true;
  } catch {
    return false;
  }
}

/** The name the door routes a provider's model by: Claude's bare, every
 *  other provider's as `provider/model` (gateway-door.ts routeOf). */
export function supplyModelName(provider: SupplyProviderName, model: string): string {
  if (provider === "anthropic") return model;
  return model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
}
/** The id the provider itself knows, for a door name (the price list's
 *  key): `deepseek/deepseek-v4` → `deepseek-v4`. */
export function supplyModelId(name: string): string {
  const at = name.indexOf("/");
  return at > 0 && isSupplyProvider(name.slice(0, at)) ? name.slice(at + 1) : name;
}

/** The provider block a step on foldrun's models runs with. Through the
 *  door (`door`): Anthropic's format whatever the provider (the door
 *  translates), the operator's tier map as door names. Else the preset's
 *  endpoint and format and the tier map as the provider's ids. The key is a
 *  placeholder only, either way. */
/** The operator's map for one provider (console `models.supply.<p>.tiers`):
 *  the tier words `fast`, `default`, `max`, and a family's own id
 *  (`fable=claude-fable-5-2`), which wins over its tier (FOL-753). */
export type SupplyTiers = Partial<Record<"fast" | "default" | "max" | ClaudeFamily, string>>;

/** Which tier each Claude family's alias runs on at a provider when the map
 *  names no id of the family's own: `fable` and `opus` its largest,
 *  `sonnet` its middle, `haiku` its smallest (FOL-753). */
export const SUPPLY_TIER_OF_FAMILY: Readonly<Record<ClaudeFamily, "fast" | "default" | "max">> = { fable: "max", opus: "max", sonnet: "default", haiku: "fast" };

/** The operator's map as the provider block's family map: a family's own id
 *  (`fable=…`), else its tier's. Without `fable=`, fable runs on `max` as
 *  before — on Anthropic that is Opus, so the console names Fable's id
 *  (6 Dec 2026: asked for fable, prod ran and billed Opus). */
export function supplyFamilyModels(tiers: SupplyTiers): Partial<Record<ClaudeFamily, string>> {
  const out: Partial<Record<ClaudeFamily, string>> = {};
  for (const [family, tier] of Object.entries(SUPPLY_TIER_OF_FAMILY) as [ClaudeFamily, "fast" | "default" | "max"][]) {
    const own = tiers[family];
    const id = typeof own === "string" && own ? own : tiers[tier];
    if (typeof id === "string" && id) out[family] = id;
  }
  return out;
}

export function supplyProviderBlock(provider: SupplyProviderName, tiers: SupplyTiers, via?: "login", door?: boolean): Record<string, unknown> {
  const families = supplyFamilyModels(tiers);
  if (!door) {
    const p = SUPPLY_PROVIDERS[provider];
    const preset = p.preset ? providerPreset(p.preset) : undefined;
    const baseUrl = p.baseUrl ?? preset?.baseUrl;
    if (!baseUrl) throw new Error(`model supply: no endpoint for ${provider}`);
    return {
      // A provider the runtime has no preset for is spelled out whole: its
      // address, format and auth, no name to look up.
      ...(preset ? { name: p.preset } : {}),
      base_url: baseUrl,
      format: p.format,
      auth: p.auth,
      token: supplyToken(provider, via),
      ...(Object.keys(families).length ? { models: families } : {}),
    };
  }
  const models = Object.fromEntries(Object.entries(families).map(([family, id]) => [family, supplyModelName(provider, id as string)]));
  return {
    base_url: SUPPLY_DOOR,
    format: "anthropic",
    auth: "x-api-key",
    token: supplyToken(provider, via),
    ...(Object.keys(models).length ? { models } : {}),
  };
}

/** What one model takes, where it differs from its provider's others. */
function modelShape(p: SupplyProvider, model: unknown) {
  const id = typeof model === "string" ? model.trim().split("/").pop()! : "";
  return p.send?.models?.find((m) => m.match.test(id));
}

/** SendShape.askInWords: tool_choice and the output schema as instructions. */
function askInWords(json: Record<string, unknown>): boolean {
  const ask: string[] = [];
  const choice = json.tool_choice as { type?: unknown; name?: unknown } | null | undefined;
  // Nothing left to call: the named tool is no longer offered (the others were excluded by the choice), or every tool was removed.
  const gone = choice?.type === "any" ? !(Array.isArray(json.tools) && json.tools.length) : choice?.type === "tool" && !(Array.isArray(json.tools) && json.tools.some((t) => (t as { name?: unknown } | null)?.name === choice.name));
  if (choice?.type === "none" || gone) {
    delete json.tools;
    delete json.tool_choice;
  } else if (choice?.type === "any" || choice?.type === "tool") {
    ask.push(choice.type === "tool" ? `You must answer by calling the tool ${JSON.stringify(choice.name)}, and no other tool.` : "You must answer by calling one of the tools.");
    if (choice.type === "tool" && Array.isArray(json.tools)) {
      json.tools = json.tools.filter((t) => (t as { name?: unknown } | null)?.name === choice.name);
    }
    json.tool_choice = { ...choice, type: "auto" };
    delete (json.tool_choice as Record<string, unknown>).name;
  }
  const oc = json.output_config as Record<string, unknown> | null | undefined;
  const format = (oc && typeof oc === "object" ? oc.format : undefined) as { type?: unknown; schema?: unknown } | null | undefined;
  if (format?.type === "json_schema") {
    ask.push(`Your final answer must be one JSON value that matches this JSON Schema, with no other text and no code fence:\n${JSON.stringify(format.schema)}`);
    delete oc!.format;
    if (!Object.keys(oc!).length) delete json.output_config;
  }
  if (ask.length) {
    const before = typeof json.system === "string" ? (json.system ? [{ type: "text", text: json.system }] : []) : Array.isArray(json.system) ? json.system : [];
    json.system = [...before, ...ask.map((text) => ({ type: "text", text }))];
  }
  return ask.length > 0 || choice?.type === "none" || gone;
}

/**
 * Reshape a request body for a provider (its `send`), in place. True when
 * anything changed. What a provider's schema does not list is not sent,
 * rather than trusted to be ignored; an effort word it does not spell is
 * sent as the nearest one it does.
 */
export function shapeRequest(p: SupplyProvider, json: Record<string, unknown>): boolean {
  const shape = p.send;
  if (!shape) return false;
  let changed = false;
  if (shape.fields) {
    for (const k of Object.keys(json)) if (!shape.fields.includes(k)) (delete json[k], (changed = true));
  }
  for (const k of shape.drop ?? []) if (k in json) (delete json[k], (changed = true));
  if (shape.thinking !== undefined && "thinking" in json) {
    if (shape.thinking === null) {
      delete json.thinking;
      changed = true;
    } else if (json.thinking && typeof json.thinking === "object") {
      const t = json.thinking as Record<string, unknown>;
      for (const k of Object.keys(t)) if (!shape.thinking.includes(k)) (delete t[k], (changed = true));
    }
  }
  const own = modelShape(p, json.model);
  // A model that cannot stop thinking refuses `disabled`: it thinks as little as it can.
  if (own?.alwaysThinks && (json.thinking as Record<string, unknown> | null | undefined)?.type === "disabled") {
    json.thinking = { type: "enabled" };
    const o = json.output_config;
    json.output_config = { ...(o && typeof o === "object" ? o : {}), effort: "low" };
    changed = true;
  }
  if (shape.thinkingType && json.thinking && typeof json.thinking === "object") {
    const t = json.thinking as Record<string, unknown>;
    const to = typeof t.type === "string" ? shape.thinkingType[t.type] : undefined;
    if (to !== undefined && to !== t.type) {
      t.type = to;
      changed = true;
    }
  }
  // A tool the request names outright is needed now, deferred or not; so is
  // every tool when one must be called and all of them are deferred.
  const choice = json.tool_choice as { type?: unknown; name?: unknown } | null | undefined;
  if (shape.askInWords && (choice?.type === "tool" || choice?.type === "any") && Array.isArray(json.tools)) {
    const all = choice.type === "any" && json.tools.every((t) => t?.defer_loading);
    json.tools = json.tools.map((t) => {
      if (!t?.defer_loading || !(all || t.name === choice.name)) return t;
      const { defer_loading: _, ...now } = t;
      return now;
    });
  }
  if (shape.dropDeferredTools) {
    const resolved = resolveDeferredTools(json);
    if (resolved !== json) {
      if (resolved.messages !== json.messages) json.messages = resolved.messages;
      if (resolved.tools !== json.tools) json.tools = resolved.tools;
      changed = true;
    }
  }
  if (shape.mergeSystemMessages && Array.isArray(json.messages)) {
    const out: Record<string, unknown>[] = [];
    const blocksOf = (c: unknown): Record<string, unknown>[] =>
      typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? (c as Record<string, unknown>[]) : [];
    for (const m of json.messages as Record<string, unknown>[]) {
      if (!m || m.role !== "system") {
        out.push(m);
        continue;
      }
      changed = true;
      // Its words only: an effort-only system message carries none.
      const text = blocksOf(m.content).filter((b) => b && b.type === "text" && typeof b.text === "string" && b.text).map((b) => ({ type: "text", text: b.text }));
      if (!text.length) continue;
      const prev = out[out.length - 1];
      if (prev && prev.role === "user") prev.content = [...blocksOf(prev.content), ...text];
      else out.push({ role: "user", content: text });
    }
    json.messages = out;
  }
  if (shape.askInWords && askInWords(json)) changed = true;
  const oc = json.output_config;
  const efforts = own?.effort ?? shape.effort;
  if (efforts && oc && typeof oc === "object" && typeof (oc as Record<string, unknown>).effort === "string") {
    const word = (oc as Record<string, unknown>).effort as string;
    const to = Object.hasOwn(efforts, word) ? efforts[word] : undefined;
    if (to === undefined) {
      delete (oc as Record<string, unknown>).effort;
      if (own && !Object.keys(oc).length) delete json.output_config;
      changed = true;
    } else if (to !== word) {
      (oc as Record<string, unknown>).effort = to;
      changed = true;
    }
  }
  return changed;
}

/** DeepSeek takes every foldrun word but runs three levels (its docs:
 *  "medium and xhigh both map to high"). Said, not rewritten. */
const DEEPSEEK_RUNS: Record<string, string> = { low: "low", medium: "high", high: "high", xhigh: "high", max: "max" };

/** Qwen 3.8 runs xhigh, medium and low ("max and high map to xhigh",
 *  Alibaba's Anthropic API page, 5 Nov 2026). Its other models' levels are
 *  not documented: said as written. */
const QWEN38_RUNS: Record<string, string> = { low: "low", medium: "medium", high: "xhigh", xhigh: "xhigh", max: "xhigh" };

/**
 * The effort a foldrun level actually runs at on one of foldrun's models:
 * the provider's own aliases (DeepSeek), its reshaping (Kimi), the model's
 * levels on an OpenAI-shaped endpoint (OpenAI, Gemini), or the level itself
 * (Claude takes all five). Null for a word that is not one of ours. What a
 * check tells a developer, from the same tables the wire uses.
 */
export function effortRunsAs(provider: SupplyProviderName, model: string, word: string): string | null {
  if (!(EFFORT_ORDER as readonly string[]).includes(word)) return null;
  const p = SUPPLY_PROVIDERS[provider];
  if ((p.send?.fields && !p.send.fields.includes("output_config")) || p.send?.drop?.includes("output_config")) return null;
  const own = modelShape(p, model)?.effort;
  if (own) return own[word] ?? null;
  if (p.send?.effort) return p.send.effort[word] ?? null;
  if (provider === "deepseek") return DEEPSEEK_RUNS[word] ?? null;
  if (provider === "qwen" && /^qwen3\.8/i.test(model)) return QWEN38_RUNS[word] ?? null;
  if (p.format === "anthropic") return word;
  return fitEffort(model, word);
}
