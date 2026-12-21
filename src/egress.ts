// Egress: the run sandbox never holds a credential it only ever puts in a
// header.
//
// Until now a step's secrets were decrypted host-side and copied into the
// sandbox as environment variables. The model never saw a value — only the
// names — but every program in the pod could read them: a script tool, a
// bash grant, a dependency `runtime:` installed. The pod was the blast
// radius, and the credential was inside it.
//
// The egress proxy moves the credential to the boundary. The pod is handed
// a per-step address (`http://<worker>/e/<lease>`) and a set of
// placeholders (`${RESEND_API_KEY}`), and sends every API request through
// that address with the placeholder still in the header. The worker holds
// the lease, swaps the placeholder for the value on the way out — for the
// host that secret was granted to, and no other — forwards the request, and
// streams the answer back. The value exists in the worker's memory and on
// the wire to the provider. Never in the pod.
//
// Three consumers, in the pod:
//   - the http tools (api-tools.ts): every declared API
//   - the translator (translator.ts): the model key, for Chat Completions
//     and Responses providers
//   - the Agent SDK itself, for Anthropic-shaped providers: its base URL is
//     pointed through the proxy and its key IS the placeholder
//
// Script tools are the exception, on purpose: a script reads secrets from
// its environment and may need the real value in process (a browser seeding
// cookies, an ssh key). A step that grants such a script materialises its
// secrets into the pod as before, and the run record says so. A script that
// declares `secrets: proxied` in its tool file gets the placeholders and
// `FOLDRUN_EGRESS` instead, and sends through the proxy like everything
// else.
//
// A secret BOUND to sites in the vault (`foldrun secrets set NAME --site
// api.example.com`) is never materialised, whatever the step grants: the
// pod's programs all send through the proxy's forward door (HTTPS_PROXY),
// and for a bound site the door terminates TLS with the platform's egress CA
// — which the sandbox trusts — and fills `${NAME}` in the URL and headers on
// the way out, the way Anthropic's cloud sandboxes attach a network secret.
// Every other site is a tunnel the proxy does not read.
//
// This file is the vocabulary both sides share. The server is the
// platform's (it needs a long-lived process and a Service); the pod side is
// here in core, because it is what the runner image runs.

import { supplyMeteredOfToken, supplyProviderOfToken, supplyViaOfToken } from "./model-supply.ts";
import type { DelegationResult, PeerInfo } from "./operator.ts";
import { trimSlashes } from "./paths.ts";
import type { TestEffect } from "./test-mode.ts";
import { siteCovers, type NetworkLevel } from "./network.ts";

/** `${NAME}` — the shape a secret reference takes everywhere in foldrun. */
export const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]*)\}/g;

/** The env var the pod reads to know it should send through a proxy. */
export const EGRESS_ENV = "FOLDRUN_EGRESS";

/** The placeholder name the platform's own model key travels under. */
export const MODEL_KEY_NAME = "FOLDRUN_MODEL_KEY";

/**
 * The address a request to `target` should actually be sent to. With no
 * proxy configured, the target itself — every caller works unchanged on a
 * machine with no worker, which is the CLI and every test.
 */
export function viaEgress(egress: string | undefined | null, target: string): string {
  if (!egress) return target;
  return `${trimSlashes(egress)}/${target}`;
}

/** The names referenced by placeholders in a string. */
export function placeholderNames(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(PLACEHOLDER)) out.add(m[1]);
  return [...out];
}

/** Replace the placeholders in `text` whose names `values` knows. Unknown
 *  names stay literal, so a wrong grant fails loudly at the provider
 *  instead of silently sending nothing. */
export function substitutePlaceholders(text: string, values: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => (name in values ? values[name] : whole));
}

/** The host a granted secret may be sent to. Compared case-insensitively;
 *  a port is part of the host. */
export function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * What one step is allowed to send, and where. The runner builds this
 * from the step's declared secrets and the hosts its tools and provider
 * name; the proxy enforces it per request.
 */
/** Which workload a lease is for — the runner's word, never the pod's: what
 *  an identity token's subject is built from (oidc-issuer.ts). */
export interface LeaseWho {
  attempt?: string;
  workspace: string;
  agent: string;
  flow?: string;
}

export interface EgressGrant {
  /** Only a step granted both ask and browse can request a person on its live page. */
  browserAskSec?: number;
  /** Secret name → the hosts that secret may be substituted for. */
  /** `https`: bound to sites in the vault — filled over TLS only, never into
   *  a plain http:// request (FOL-677). */
  secrets: Record<string, { value: string; hosts: string[]; supply?: SupplyGrant; https?: true }>;
  /** Secret name → the vault entry it came from, as secret-health keys it:
   *  "account:NAME" or "workspace:<ws>:NAME". Two workspaces each holding an
   *  API_KEY are two credentials, and one's refusal must not paint the
   *  other red. Absent for a secret whose origin the runner did not know. */
  healthKeys?: Record<string, string>;
  /** The step's own timezone, from the clock cascade. The proxy is the only
   *  party that sees an upstream response's headers, so it is the party
   *  that has to put a rate-limit reset into words — and a reset time is
   *  only useful in the calendar the step works to. See refusal.ts. */
  timezone?: string;
  /** FOL-168: the end customer the run is for — written by the worker from
   *  the run record, never by the sandbox. The proxy refuses a blocked one's
   *  model calls and tells the provider its hashed end-user id. */
  customer?: string;
  /** FOL-595: the member who pays for the run (RunRecord.payer, a user
   *  id) — written by the worker from the run record, never by the
   *  sandbox. The proxy writes it on every call it meters for the run. */
  payer?: string;
  /** Which sites the step may reach through the proxy's forward door
   *  (network.ts). Absent on a grant from a runner that predates it: the
   *  forward door then allows only the hosts the secrets were granted to. */
  network?: {
    level: NetworkLevel;
    hosts: string[];
    /** Sites refused whatever the level (a browse job's blocked_domains,
     *  FOL-313): the proxy refuses them even where it only reports. */
    deny?: string[];
  };
  /** Refuse a site off the list (true), or allow it and name it in the
   *  trace (false: report only). Set by the platform when it leases. */
  enforce?: boolean;
  /** Identity name → the audience its tokens are for: the only identities
   *  this step may ask the proxy's /identity door to mint (oidc-issuer.ts). */
  identities?: Record<string, { audience: string }>;
  /** The proxy's search door is open for this step (search-egress.ts
   *  searchDoorWanted): a held step's way to the account's search engine.
   *  `max` caps how many searches go through it. Absent: the door refuses. */
  search?: { max?: number };
  /** FOL-145: a step whose vendor browser is held to its list. The proxy
   *  applies the vendor's session rules (foldrun-platform
   *  vendor-session-policy.ts) to that vendor's API calls on the /e/ door —
   *  the call that starts a browser gets `server`, foldrun's vendor egress
   *  door, as its only proxy. Absent: nothing changes. */
  vendorDoor?: { vendor: string; server: string };
  /** A lease with no run behind it, for one job (FOL-313): `browse-job`, a
   *  single cloud browser call from /v1/messages or the laptop. The proxy
   *  opens such a lease on its forward door alone, refuses it on every other
   *  (the /e/ door, live frames, identity, operator, search, text, browse),
   *  never on a copy that may reach private addresses, and not after
   *  `expiresAt`. A purpose the proxy does not know opens nothing. */
  /** "run-hosts" (FOL-695): an ordinary step's lease, held to `runAllow`.
   *  Set for this reason alone: a proxy from before held runs knows no such
   *  purpose and opens nothing for it — a rollout fails closed, never runs a
   *  held step through a proxy that would ignore its list (Codex r2). */
  /** "guarded": an ordinary step's lease that carries `hooks` (and
   *  `runAllow` too, when the run was started with hosts): a proxy from
   *  before secret.before / network.before knows no such purpose and opens
   *  nothing, so a rollout never fills a secret past a hook it ignores. */
  purpose?: "browse-job" | "run-hosts" | "guarded";
  /** secret.before / network.before hooks for this agent, resolved by the
   *  runner (platform-hooks.ts leaseHooksFor): the proxy asks them in its
   *  engine. Written by the worker; a step cannot change it. */
  hooks?: import("./platform-hooks.ts").LeaseHooks;
  /** FOL-695: the hosts the run was started with (`allowedHosts`), exact
   *  names. Present (even `[]`): every connection this lease opens must be to
   *  one of them, refused otherwise whatever `network`, `enforce` or a
   *  secret's hosts say — the platform's own model call alone excepted. The
   *  proxy terminates TLS for each, so the name inside the tunnel is held
   *  too. Written by the worker; a step cannot change it. */
  runAllow?: string[];
  /** With `purpose`: the absolute end of the lease (ms since the epoch),
   *  never renewed. Required with a purpose: one without is refused. */
  expiresAt?: number;
}

export interface EgressLease {
  /** The base the pod sends through: `http://…/e/<token>`. */
  url: string;
  /** The forward-proxy address for HTTP_PROXY / HTTPS_PROXY —
   *  `http://foldrun:<token>@host:port` — when the platform's proxy has the
   *  forward door. Absent on an older proxy: programs then go direct. */
  proxy?: string;
  /** The PEM of the CA the forward door signs with for a host a secret is
   *  bound to, so the sandbox can trust exactly those interceptions. */
  ca?: string;
  /** The proxy's search door for this lease (`…/s/<token>`), when the
   *  proxy has one: where a held step's web search is sent. */
  search?: string;
  /** Whether a site off the step's list is refused (true) or only named
   *  in the trace (false). */
  enforce?: boolean;
  /** The grant is finished being built — publish it. The runner keeps
   *  adding grants after the lease exists (the model key's host needs the
   *  lease URL first), so a store that is not this process's memory has
   *  to be told when the grant is complete. Call before every attempt. */
  commit(): Promise<void>;
  /** Bind live viewing only for the lifetime of this sandbox go. */
  liveAttempt?(id: string | null): Promise<void>;
  /** One line per request, for the run trace. Drained by the runner. A
   *  line may carry a test-mode effect beside its text — what the proxy
   *  refused or redirected on a test lease — for the run page to list. */
  drainLog(): Promise<EgressLogLine[]>;
  /** What this step's relays moved through the proxy so far, wire bytes,
   *  every lease of the step together, kept after release: billable and
   *  exempt (inside another price) apart. Null where the proxy has no
   *  receipt. Absent on a proxy that does not count (traffic plan, slice 2). */
  traffic?(): Promise<ProxyTraffic | null>;
  /** The step is over: the lease is void and its values are dropped. */
  release(): Promise<void>;
}

/** A line may carry a test-mode effect, or the record of a hook the proxy
 *  asked (secret.before, network.before) or a person's decision carried
 *  (approval.*), for the run page. */
export type EgressLogLine = string | { text: string; effect: TestEffect } | { text: string; hook: { hook: string; event: string; did: string; reason?: string; ms: number } };

/** A step's traffic as the egress proxy counted it (wire bytes). */
export interface ProxyTraffic {
  rxBytes: number;
  txBytes: number;
  exemptRxBytes: number;
  exemptTxBytes: number;
}

/**
 * The seam the platform fills. `null` from `lease` (or no `egress` at all)
 * means "no proxy here" and the runner falls back to materialising, exactly
 * as it always did.
 */

export interface EgressHooks {
  /** `test` — the run is a test run: the proxy applies the outward-write
   *  policy in test-mode.ts to every request on this lease. Carried on the
   *  lease, not the request, because the pod is the party not trusted to
   *  say so. */
  /** `step` — the step's index in run.steps; keys that step's operator inbox.
   *  `agent` and `peers` — this step's agent and the other steps of its
   *  parallel group (tools: [peers]): the proxy serves the roster and
   *  addresses a colleague's message to the right inbox.
   *  `delegates` — the `sandbox: own` sub-agents this step may hand a job
   *  to over the delegate door (delegate-tools.ts); the proxy refuses any
   *  other name.
   *  `text` — the step's agent holds tools: [text] (text-tool.ts): the proxy
   *  serves its `POST /text/<lease>` door to the extraction service, and
   *  refuses it on every other lease. */
  /** `job` — a lease for a host-side model call (an eval's judge, a
   *  grader, a draft, the assistant) rather than a step: what the model
   *  gateway records the call against. */
  lease(args: { tenant: string; runId: string; grant: EgressGrant; test?: boolean; step?: number; meter?: string; agent?: string; peers?: PeerInfo[]; who?: LeaseWho; delegates?: string[]; text?: boolean; generate?: { limits: Record<string, number>; maxUsd: number | null }; secondModel?: { tools: ("debate" | "review")[]; model: string; firstProvider?: string; maxUsd?: number | null; uses?: Partial<Record<"debate" | "review", number>> }; job?: { kind: "grade" | "judge" | "draft" | "assistant"; name?: string } }): Promise<EgressLease | null>;
  /** The run is still being driven: renew its leases' heartbeat. Optional —
   *  an install without leases has nothing to renew. */
  renew?(runId: string): Promise<number>;
  /** The step is over — every attempt, however it ended (tools: [peers]).
   *  A lease comes and goes per attempt, so it cannot say this: a sibling
   *  between retries, or waiting for a slot, holds none and is not done.
   *  Optional: a platform without it keeps every sibling reachable. */
  stepEnded?(args: { tenant: string; runId: string; step: number }): Promise<void>;
  /** These questions' attempt ended with no answer (FOL-655): close them on
   *  the live line, so no dashboard offers to answer a step that is gone and a
   *  late answer is refused. With `step` (its index in run.steps), every
   *  question still open under that step goes too, ids or not. With
   *  `attempt` (the sandbox's FOLDRUN_STEP_ATTEMPT_ID), that attempt is
   *  marked over and every question it asked is closed; one it posts after
   *  is refused. Optional:
   *  without it they expire with the line. */
  closeQuestions?(args: { tenant: string; runId: string; ids: string[]; step?: number; attempt?: string }): Promise<void>;
  /** Serve the jobs a step posts to the delegate door while it runs
   *  (`sandbox: own` sub-agents): each is handed to `run`, whose result the
   *  door then answers the step's long-poll with. `close()` stops serving
   *  and settles anything unfinished as skipped. Optional: a platform
   *  without it offers no delegate tools, and the runner says so. */
  delegations?(
    args: { tenant: string; runId: string; step: number; resuming?: boolean },
    run: (job: DelegationJob) => Promise<DelegationResult>,
  ): { close(): Promise<void> };
}

/** One job posted to the delegate door. */
export interface DelegationJob {
  id: string;
  agent: string;
  job: string;
  /** Set when the step cancelled it (the delegate tool timed out). */
  cancelled?: () => boolean;
  /** A worker taking the step over found this job running: the one before
   *  it died. Re-attach to the job's sandbox if it still stands, else fail
   *  the job (FOL-457). */
  resume?: boolean;
}

/** Strip a header set of the proxy's own and hop-by-hop headers. */
export const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "host", "content-length",
]);

const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";

/**
 * A model env (the SDK's ANTHROPIC_* variables) rewritten to send through
 * a lease: the base URL goes via the proxy, and whichever credential is
 * set becomes the `${FOLDRUN_MODEL_KEY}` placeholder — the SDK only ever
 * puts it in a header, and the proxy fills it for that one host. Provider
 * headers that carried a secret's value get the value swapped back for
 * its `${NAME}`, so the pod holds the name and the proxy holds the value.
 * Adds the grants it needs to `grant`. Pure apart from that.
 */
export function proxyModelEnv(
  env: Record<string, string | undefined>,
  leaseUrl: string,
  grant: EgressGrant,
  knownSecrets: Record<string, string> = {},
  name: string = MODEL_KEY_NAME,
): Record<string, string | undefined> {
  const base = env.ANTHROPIC_BASE_URL || ANTHROPIC_DEFAULT_BASE;
  const host = hostOf(base);
  if (!host) return env;
  const out: Record<string, string | undefined> = { ...env, ANTHROPIC_BASE_URL: viaEgress(leaseUrl, base) };
  const credentialKeys = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
  for (const key of credentialKeys) {
    const value = env[key];
    if (typeof value === "string" && value.length) {
      if (inheritCeiling(grant, knownSecrets, value, name)) grantModelKey(grant, name, value, host);
      else refuseGrant(grant, name, host);
      out[key] = `\${${name}}`;
    }
  }
  if (typeof env.ANTHROPIC_CUSTOM_HEADERS === "string") {
    // One "Name: value" per line: only the values are searched, so a short
    // bound value never rewrites a header's name.
    const known = knownEntries(knownSecrets, grant);
    const put = putBackInHeaderBlock(env.ANTHROPIC_CUSTOM_HEADERS, known);
    for (const [name, value] of known) if (put.hits.has(name)) addGrant(grant, name, value, host);
    out.ANTHROPIC_CUSTOM_HEADERS = put.out;
  }
  return out;
}

/** A model credential granted under its own name (FOLDRUN_MODEL_KEY) whose
 *  value came from site-bound vault secrets — the whole token, or a token
 *  composed around them (`prefix-${PIN}`) — keeps their ceiling: the sites
 *  every one of them allows (wildcards read as siteCovers reads them), https
 *  only. False when they allow no common site. The model key's own names
 *  are the platform's: a step secret by that name is refused before any
 *  grant (runner.ts), so a new value never inherits another's hosts. */
export function inheritCeiling(grant: EgressGrant, knownSecrets: Record<string, string>, value: string, name: string): boolean {
  const cap = CEILINGS.get(grant) ?? {};
  const lists = Object.entries(knownSecrets).filter(([source, v]) => v.length > 0 && value.includes(v) && cap[source]?.length).map(([source]) => cap[source]!);
  if (!lists.length) return true;
  // A name that already holds a grant or a ceiling is never inherited into:
  // the new value would keep its hosts (Codex, fix-secret-binding-3).
  const prior = grant.secrets[name];
  if ((prior && prior.value !== value) || (cap[name] && !prior)) return false;
  const candidates = [...new Set(lists.flat())];
  const sites = candidates.filter((x) => lists.every((l) => l.some((site) => site === x || siteCovers(site, x.replace(/^\*\./, "")) && (!x.startsWith("*.") || site.startsWith("*.")))));
  if (!sites.length) return false;
  capGrantSites(grant, { [name]: sites });
  return true;
}

/** Every known value put back as `${NAME}` in one pass over the ORIGINAL
 *  text: longest first, spans never overlap, and what one replacement
 *  emitted is never searched again (a short value never rewrites another's
 *  placeholder, and literal `${X}` inside a stored value is still matched
 *  whole). `allowed` may refuse a span by where it sits. */
export function replaceSpans(
  text: string,
  entries: Array<[string, string]>,
  allowed: (value: string, start: number) => boolean = () => true,
): { out: string; hits: Set<string> } {
  const spans: Array<{ start: number; end: number; name: string }> = [];
  const hits = new Set<string>();
  // Characters already claimed, so each overlap check is one lookup (a
  // short repeated value stays linear, Codex r5).
  const taken = new Uint8Array(text.length);
  for (const [name, value] of [...entries].filter(([, v]) => v.length > 0).sort((x, y) => y[1].length - x[1].length)) {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
      const end = at + value.length;
      if (taken[at] || taken[end - 1] || !allowed(value, at)) continue;
      // Spans are claimed longest first, so a shorter one cannot hold a whole
      // longer one inside it: checking both ends finds every overlap.
      taken.fill(1, at, end);
      spans.push({ start: at, end, name });
      hits.add(name);
      at = end - 1;
    }
  }
  spans.sort((x, y) => x.start - y.start);
  let out = "";
  let from = 0;
  for (const s of spans) {
    out += `${text.slice(from, s.start)}\${${s.name}}`;
    from = s.end;
  }
  return { out: out + text.slice(from), hits };
}

/** replaceSpans over a block of "Name: value" lines, each value on one line
 *  (safeHeaders drops a header whose filled value holds a line break): a
 *  known value is put back only inside one line's value — never across a
 *  separator, never in a header's name. */
export function putBackInHeaderBlock(block: string, entries: Array<[string, string]>): { out: string; hits: Set<string> } {
  const starts: number[] = [];
  const values: Array<[number, number]> = [];
  let lineStart = 0;
  for (const line of block.split("\n")) {
    const colon = line.indexOf(":");
    starts.push(lineStart);
    values.push(colon >= 0 ? [lineStart + colon + 1, lineStart + line.length] : [-1, -1]);
    lineStart += line.length + 1;
  }
  return replaceSpans(block, entries.filter(([, v]) => !/[\r\n]/.test(v)), (value, start) => {
    // The line holding `start`, by binary search: linear over many headers.
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= start) lo = mid;
      else hi = mid - 1;
    }
    const [from, to] = values[lo]!;
    return from >= 0 && start >= from && start + value.length <= to;
  });
}

/** The grant names foldrun gives a model's key: never a step secret's. */
export function isModelKeyName(name: string): boolean {
  return name === MODEL_KEY_NAME || name === `${MODEL_KEY_NAME}_FALLBACK`;
}

/** Grant a model credential under `name`: the platform's key when `value`
 *  is a supply marker (foldrun's models — the proxy fills it and meters
 *  the call), else the value itself. */
export function grantModelKey(grant: EgressGrant, name: string, value: string, host: string): void {
  const supply = supplyProviderOfToken(value);
  if (supply) addSupplyGrant(grant, name, supply, host, supplyViaOfToken(value) ?? undefined, supplyMeteredOfToken(value));
  else addGrant(grant, name, value, host);
}

/** Put the `${NAME}` back where a known secret's value sits in `text`,
 *  granting the name to `host`. Longest values first, so one that contains
 *  another is replaced whole. */
/** The known values worth putting back: 8+ characters, or site-bound however
 *  short — one left in the text would cross into the sandbox with it
 *  (Codex, fix-secret-binding-3). */
function knownEntries(knownSecrets: Record<string, string>, grant: EgressGrant): Array<[string, string]> {
  const cap = CEILINGS.get(grant) ?? {};
  return Object.entries(knownSecrets).filter(([n, v]) => v.length >= 8 || (v.length > 0 && cap[n]?.length));
}

export function unsubstitute(text: string, knownSecrets: Record<string, string>, host: string, grant: EgressGrant): string {
  const known = knownEntries(knownSecrets, grant);
  const { out, hits } = replaceSpans(text, known);
  for (const [name, value] of known) if (hits.has(name)) addGrant(grant, name, value, host);
  return out;
}

/** A grant of one of the PLATFORM's model keys ("foldrun's models",
 *  model-supply.ts). It carries no value: the proxy reads the key from its
 *  own environment per request, so the key is never in a lease, never in
 *  Redis and never in the pod. The proxy fills it only in the provider's
 *  auth header on the provider's model routes, and meters every call it
 *  makes (foldrun-platform model-gateway.ts) — the bill comes from there,
 *  not from what the step reports. */
export interface SupplyGrant {
  provider: string;
  /** "operator": the operator's own credential (one door, 23 Nov 2026) —
   *  served only at foldrun's door, which reads the credential itself and
   *  asks the platform whether the account may use it; not metered (the
   *  step's own tokens are billed, store.ts supplyBillsTokens). */
  /** "login": the account's Claude subscription — the proxy sends the call
   *  on one of the platform's Claude logins (the gateway's login path),
   *  after checking the account still holds a plan; nothing is metered on
   *  an API key. Absent: the platform's API key for `provider`, metered. */
  via?: "login" | "operator";
  /** With via "operator": the door meters every call (one meter); absent,
   *  a lease from an older worker, served unmetered as it was. */
  metered?: boolean;
}

/** Grant the platform's key for `provider` under `name`, to its host. */
export function addSupplyGrant(grant: EgressGrant, name: string, provider: string, host: string, via?: "login" | "operator", metered?: boolean): void {
  const h = host.toLowerCase();
  const existing = grant.secrets[name];
  // A name already granted as an ordinary secret is never turned into the
  // platform's key, nor the other way round: two meanings under one name
  // is how a value would be filled where it was not meant to be. Nor is a
  // subscription grant the API key's, or the other way round.
  if (existing && (existing.supply?.provider !== provider || existing.supply?.via !== via || (existing.supply?.metered === true) !== (metered === true))) throw new Error(`egress: ${name} is already granted as another credential`);
  if (existing) {
    if (!existing.hosts.includes(h)) existing.hosts.push(h);
  } else grant.secrets[name] = { value: "", hosts: [h], supply: { provider, ...(via ? { via } : {}), ...(metered ? { metered: true } : {}) } };
}

/** The sites each secret is bound to in the vault, per grant: the most a
 *  grant may ever hand that secret to. Kept beside the grant (not on it), so
 *  nothing in a sandbox or a lease can widen or read it. */
const CEILINGS = new WeakMap<EgressGrant, Record<string, string[]>>();
const REFUSED = new WeakMap<EgressGrant, { name: string; host: string }[]>();

/** A secret bound to sites (`foldrun secrets sites`) is filled at those sites
 *  and nowhere else, whatever a tool, an MCP server or a remote names: set
 *  once the step knows the vault's sites, before any grant is added. */
export function capGrantSites(grant: EgressGrant, sites: Record<string, string[]>): void {
  const cap = { ...(CEILINGS.get(grant) ?? {}) };
  for (const [name, list] of Object.entries(sites)) if (list.length) cap[name] = [...list];
  CEILINGS.set(grant, cap);
}

/** Record a grant refused outright (a model key that may not inherit). */
export function refuseGrant(grant: EgressGrant, name: string, host: string): void {
  const refused = REFUSED.get(grant) ?? [];
  if (!refused.some((r) => r.name === name && r.host === host)) refused.push({ name, host: host.toLowerCase() });
  REFUSED.set(grant, refused);
}

/** What addGrant refused because a secret's sites do not cover the host. */
export function grantRefusals(grant: EgressGrant): { name: string; host: string }[] {
  return [...(REFUSED.get(grant) ?? [])];
}

export function addGrant(grant: EgressGrant, name: string, value: string, host: string): void {
  const h = host.toLowerCase();
  const cap = CEILINGS.get(grant)?.[name];
  if (cap && !cap.some((site) => siteCovers(site, h))) {
    const refused = REFUSED.get(grant) ?? [];
    if (!refused.some((r) => r.name === name && r.host === h)) refused.push({ name, host: h });
    REFUSED.set(grant, refused);
    return;
  }
  const existing = grant.secrets[name];
  if (existing?.supply) throw new Error(`egress: ${name} is the platform's model key and cannot be granted a value`);
  if (existing) {
    if (!existing.hosts.includes(h)) existing.hosts.push(h);
    // A name granted again with a different value is a rotation: the
    // runner re-grants the model key after awaitRotatedCredential, on the
    // same grant object the lease holds by reference. Keeping the first
    // value here meant the "retry on the new one" sent the revoked token —
    // every 4-hourly refresh on 2026-09-18..22 failed the step it landed on.
    existing.value = value;
    if (cap) existing.https = true;
  } else grant.secrets[name] = { value, hosts: [h], ...(cap ? { https: true as const } : {}) };
}
