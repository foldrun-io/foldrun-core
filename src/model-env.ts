// The model environment for work an ACCOUNT asks for outside a step: an eval's
// judge, the dashboard's "draft a flow with AI". Resolved the way a step
// resolves it — the workspace's provider: block, else the account's, else the
// account's own key from Settings → Models — and only then the platform's own
// credential, which a hosted platform keeps for its operator's accounts
// (platform.platformKeyAllowed). Every other account brings an API key;
// asking for the platform's here is refused, not quietly billed to it.

import { accountDir, workspaceDir } from "./places.ts";
import { parseProvider, providerEnvFor } from "./store.ts";
import { readAgentsMd } from "./agents-md-read.ts";
import { getSecret } from "./secrets.ts";
import { platform, hostUrlProblem } from "./platform.ts";
import { accountModelBlock, OWN_KEYS_OFF } from "./model-credential.ts";
import { providerPreset } from "./providers.ts";
import { startTranslator, translatorSpecFor, type TranslatorSpec } from "./translator.ts";
import { supplyModelName, namedSupplyModel, operatorDoorEnv, supplyProviderBlock, type SupplyAnswer } from "./model-supply.ts";
import { MODEL_KEY_NAME, grantModelKey, hostOf, type EgressGrant } from "./egress.ts";

/** Refused for want of a usable key; `status` is what an HTTP layer answers. */
export class ModelKeyError extends Error {
  readonly status: number;
  constructor(message: string, status = 402) {
    super(message);
    this.status = status;
  }
}

export const NO_MODEL_KEY =
  "no model key: this organization runs on its own API key, and none is set — add one in Settings → Models " +
  "(or `foldrun organization model set <provider> --key …`), or write a provider: block in AGENTS.md";

/** The same refusal where own keys are off (models.byok): the account has no
 *  key to add, so it is told what it can do — get a plan. Never "add an API
 *  key" to a customer who is not allowed to. */
export const NO_PLAN =
  "no plan: this platform runs every model call on its own models, and this organization has no plan — pick one in Billing → Plans";

/** The refusal for an account with no way to pay for a model call. */
export const noModelKeyMessage = (ownKeys: boolean): string => (ownKeys ? NO_MODEL_KEY : NO_PLAN);

/**
 * `platform` is a function: the caller's own way to build the platform's env
 * (a step's, or the SDK's host env), called only when this account may use
 * it. `format` says what the endpoint speaks; `translator` is set when it is
 * not Anthropic's, and `withModelEnv` puts the step's translator in front of
 * it, so a judge or a draft works on any key a run works on (FOL-16).
 */
export function accountModelEnv(
  tenant: string,
  workspace: string,
  platformEnv: () => Record<string, string | undefined>,
  model?: string,
): {
  env: Record<string, string | undefined>;
  /** "foldrun": the platform's key for a provider the account chose —
   *  withModelEnv sends it through the egress proxy, which meters and bills
   *  each call; the caller charges nothing for it itself. */
  supply: "provider" | "platform" | "foldrun";
  format: string;
  translator: TranslatorSpec | null;
  tenant?: string;
  wireModel?: string;
} {
  const writtenBlock =
    (readAgentsMd(workspaceDir(tenant, workspace))?.data?.provider as Record<string, unknown> | undefined) ??
    (readAgentsMd(accountDir(tenant))?.data?.provider as Record<string, unknown> | undefined);
  // Own keys as the platform admin allows them (models.byok), as a step
  // takes them (runner.ts): off, a written block is refused and the stored
  // key never read.
  const ownKeys = platform.ownModelKeys?.(tenant) ?? true;
  if (writtenBlock && !ownKeys) throw new ModelKeyError(OWN_KEYS_OFF, 403);
  const written = writtenBlock;
  // foldrun's models, the same rung a step takes (runner.ts agentContext):
  // after the written blocks, before the account's stored key; chosen but
  // refused fails here, never onto the stored key or the operator's.
  let supply: SupplyAnswer = written ? { kind: "none" } : platform.modelSupply?.(tenant) ?? { kind: "none" };
  // A judge pin can name a different provider than the project default.
  // Resolve it before minting the lease. Written and stored BYOK stay local.
  const raw = written ?? (ownKeys && supply.kind === "none" ? accountModelBlock((name) => getSecret(tenant, name)?.value ?? null) : undefined);
  const named = !raw && (supply.kind !== "none" || platform.platformKeyAllowed(tenant)) ? namedSupplyModel(model) : null;
  if (named && platform.modelSupply) supply = platform.modelSupply(tenant, named);
  if (supply.kind === "refused") throw new ModelKeyError(`foldrun's models: ${supply.reason}`, 403);
  if (supply.kind === "foldrun") {
    const s = parseProvider(supplyProviderBlock(supply.provider, supply.tiers, supply.via, supply.door))!;
    const preset = providerPreset(s.name);
    return {
      env: providerEnvFor({ baseUrl: s.baseUrl!, token: s.token, auth: s.auth, models: s.models, headers: {} }),
      supply: "foldrun",
      wireModel: named && supply.door ? supplyModelName(named.provider, named.model) : named?.model,
      format: s.format,
      translator: translatorSpecFor({
        format: s.format,
        baseUrl: s.baseUrl!,
        token: s.token,
        headers: {},
        params: s.params,
        name: s.name,
        maxTokensParam: preset?.maxTokensParam,
        reasoningEffort: preset?.reasoningEffort,
      }),
      tenant,
    };
  }
  const spec = parseProvider(raw);
  if (!spec?.baseUrl) {
    if (!platform.platformKeyAllowed(tenant)) throw new ModelKeyError(noModelKeyMessage(platform.ownModelKeys?.(tenant) ?? true));
    // One door (23 Nov 2026): where the platform's egress proxy answers
    // foldrun's door, a host job on the operator's credential goes there as
    // a step does — through a job lease, the door holding the credential and
    // metering the call (withSupply). Never sent from here with the key.
    if (platform.operatorDoor?.(tenant)) return { env: operatorDoorEnv(platformEnv(), platform.operatorFamilyModels?.()), supply: "foldrun", format: "anthropic", translator: null, tenant };
    return { env: platformEnv(), supply: "platform", format: "anthropic", translator: null };
  }
  // A host-side call to a URL the tenant wrote: on a platform, https only
  // (platform.ts hostUrlProblem); withModelEnv asks the platform's own check
  // too, and the guard sees every byte (FOL-95). A step resolves its
  // provider elsewhere (runner.ts) and is not touched by this.
  const refused = hostUrlProblem(spec.baseUrl);
  if (refused) throw new ModelKeyError(`provider base_url refused: ${refused}`, 422);
  const sub = (text: string) =>
    text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, name) => getSecret(tenant, name, workspace)?.value ?? whole);
  const token = sub(spec.token);
  if (token.includes("${")) throw new ModelKeyError("the provider's token secret is not set — `foldrun secrets` sets it", 422);
  const headers = Object.fromEntries(Object.entries(spec.headers).map(([k, v]) => [k, sub(v)]));
  const preset = providerPreset(spec.name);
  return {
    env: providerEnvFor({ baseUrl: spec.baseUrl, token, auth: spec.auth, models: spec.models, headers }),
    supply: "provider",
    format: spec.format,
    translator: translatorSpecFor({
      format: spec.format,
      baseUrl: spec.baseUrl,
      token,
      headers,
      params: spec.params,
      name: spec.name,
      maxTokensParam: preset?.maxTokensParam,
      reasoningEffort: preset?.reasoningEffort,
    }),
  };
}

/**
 * Run `fn` with the model env, through a translator on this host — the one a
 * step uses (runner.ts) when the provider speaks Chat Completions or
 * Responses, and a passthrough when it speaks Anthropic's Messages (FOL-95):
 * either way the SDK talks only to loopback, and the tenant's endpoint is
 * reached through fetchUntrusted, after the platform's check of its URL.
 * The platform's own credential (`supply: "platform"`) goes as it always did.
 * Started for this call and closed after it.
 */
export async function withModelEnv<T>(
  m: { env: Record<string, string | undefined>; translator?: TranslatorSpec | null; supply?: "provider" | "platform" | "foldrun"; tenant?: string },
  fn: (env: Record<string, string | undefined>) => Promise<T>,
  /** What is asking, for the gateway's record of a foldrun's-models call. */
  job: { kind: HostJobKind; name?: string } = { kind: "judge" },
): Promise<T> {
  if (m.supply === "foldrun") return withSupply(m, fn, job);
  const spec = m.translator ?? (m.supply === "provider" ? anthropicPassthrough(m.env) : null);
  if (!spec) return fn(m.env);
  const why = await platform.checkUntrustedUrl(spec.upstreamBase);
  if (why) throw new ModelKeyError(`provider base_url refused: ${why}`, 422);
  const t = await startTranslator(spec);
  try {
    return await fn({ ...m.env, ...t.env });
  } finally {
    await t.close();
  }
}

export type HostJobKind = "grade" | "judge" | "draft" | "assistant";

/**
 * A host-side call on foldrun's models (an eval's judge, a grader, a draft):
 * through a short lease on the egress proxy, like a step's — the platform's
 * key is filled there and every call metered and billed by the gateway. No
 * proxy: refused, never sent with the key from here.
 */
async function withSupply<T>(
  m: { env: Record<string, string | undefined>; translator?: TranslatorSpec | null; tenant?: string },
  fn: (env: Record<string, string | undefined>) => Promise<T>,
  job: { kind: HostJobKind; name?: string },
): Promise<T> {
  const spec = m.translator ?? anthropicPassthrough(m.env);
  const host = spec ? hostOf(spec.upstreamBase) : null;
  if (!spec || !host || !m.tenant) throw new ModelKeyError("foldrun's models: no endpoint for this call", 500);
  // enforce: a host job only calls its model, so the proxy's forward door
  // refuses any other site for this lease (it has no network: list), rather
  // than only naming it — the pod that asked may be walled to its model host.
  const grant: EgressGrant = { secrets: {}, enforce: true };
  grantModelKey(grant, MODEL_KEY_NAME, spec.upstreamKey, host);
  const lease = await platform.egress.lease({ tenant: m.tenant, runId: `${job.kind}:${job.name ?? "-"}`, grant, job });
  if (!lease) throw new ModelKeyError("foldrun's models need the platform's egress proxy, and this install has none", 503);
  const t = await startTranslator({ ...spec, egress: lease.url, upstreamKey: `\${${MODEL_KEY_NAME}}` });
  try {
    return await fn({ ...m.env, ...t.env });
  } finally {
    await t.close();
    await lease.release().catch(() => {});
  }
}

/** The passthrough for an Anthropic-format provider, read back from the env
 *  providerEnvFor (store.ts) built for it: the base URL, the key in the slot
 *  that names its header, and ANTHROPIC_CUSTOM_HEADERS. Null with no base. */
export function anthropicPassthrough(env: Record<string, string | undefined>): TranslatorSpec | null {
  const base = env.ANTHROPIC_BASE_URL;
  if (!base) return null;
  const apiKey = env.ANTHROPIC_API_KEY ?? "";
  const headers: Record<string, string> = {};
  for (const line of (env.ANTHROPIC_CUSTOM_HEADERS ?? "").split("\n")) {
    const at = line.indexOf(":");
    if (at > 0) headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return {
    wire: "anthropic",
    upstreamBase: base,
    upstreamKey: apiKey || (env.ANTHROPIC_AUTH_TOKEN ?? ""),
    upstreamAuth: apiKey ? "x-api-key" : "bearer",
    headers,
    label: base,
  };
}
