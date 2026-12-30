// Telling a person what their agents did while they were not looking.
//
// An agent that runs when the laptop is closed needs a way to say "I
// finished", "I failed", and above all "I am waiting for you" — a parked
// approval nobody hears about is a run that never happens. The channel is a
// webhook out: one URL, declared in AGENTS.md frontmatter, POSTed a small
// JSON body. Slack, Discord, ntfy, a phone-push relay and a plain inbox
// service all speak that; building any one of them natively would just be
// this plus vendor formatting.
//
//   notify:
//     url: ${SLACK_WEBHOOK_URL}       # a secret name, or a literal URL
//     events: [failed, awaiting-approval, completed, blocked]
//
// Or, for people who live in an inbox rather than a channel:
//
//   notify:
//     email: ops@example.com          # sent via the RESEND_API_KEY connection
//     events: [failed, completed]
//
// Email is the one vendor worth speaking natively: the platform already
// holds a Resend connection for its email tool, and "just email me" is the
// notification default for most of the world. Everything else stays a
// webhook — one URL covers Slack, Discord, ntfy and every relay.
//
// Workspace config replaces account config whole, like provider: — a URL is
// a destination, and merging two destinations sends half your alerts to a
// channel you stopped reading.
//
// Defaults: failed and awaiting-approval. Completed is opt-in — a schedule
// that works is the quiet kind of good news, and a channel that pings on
// every success gets muted, which un-pings the failures too.

import { formatMoney, usdToCredits } from "./credits.ts";
import { standardHeaders } from "./standard-webhooks.ts";
import { WEBHOOK_EVENT_NAMES } from "./webhook-events.ts";
import { opsLog, opsError } from "./ops-log.ts";
import crypto from "node:crypto";
import { readAgentsMd } from "./agents-md-read.ts";
import { accountDir, workspaceDir } from "./places.ts";
import { runCost, readRunFlow, readRun, runVerdict, hookGateOpen, type RunRecord } from "./store.ts";
import { getSecret, secretSites, signingSecretShown, accountSecretUsableIn } from "./secrets.ts";
import { siteCovers } from "./network.ts";
import { publicUrl } from "./webhook.ts";
import { approveLinkPath, approveLinkTtlMs, startAskText } from "./approvals.ts";
import { legacyGateMark, legacyGateWaiting, legacyStepGateId } from "./gate-answer.ts";
import { noteSecretUse, healthKey } from "./secret-health.ts";
import { fetchUntrusted } from "./untrusted-fetch.ts";
import { processState } from "./process-state.ts";
import { platform, type MailFace } from "./platform.ts";
import { readMailFace, sendMail, type MailCategory } from "./mail.ts";
import { contentFromText, faNum, faUsd, faWhen, type MailBlock } from "./mail-layout.ts";
import { personStopped } from "./failure.ts";
import { askNotifyBefore, noteOnRun, type NotifyHookInput } from "./platform-hooks.ts";

/**
 * notify.before, for one message about to leave through notify: — a
 * webhook's JSON body, or an email's subject and text. Nothing is sent when
 * a hook refuses or fails (said in the ops log, and on the run when the
 * message is about a finished run: `onRun`). The words sent are the hook's
 * when it answered a body; a body of another shape than the one it was
 * handed is refused rather than half-sent.
 */
async function notifyHooks(
  tenant: string,
  workspace: string,
  input: Omit<NotifyHookInput, "account" | "project">,
  onRun?: RunRecord,
): Promise<{ send: boolean; body: Record<string, unknown> }> {
  // Signed approval links are never in `input`: they decide as the reader,
  // so project code neither reads them (its notes are written on the run)
  // nor places them (a link moved into another URL would hand the reader's
  // decision to that site). The caller adds them after, where the platform
  // puts them (Codex, 13 Dec 2026, rounds 1 and 2).
  const v = await askNotifyBefore(tenant, workspace, { account: tenant, project: workspace, ...input });
  if (onRun && v.events.length) await noteOnRun(tenant, workspace, onRun.id, v.events);
  else for (const e of v.events) opsLog("info", "notify.hook", { tenant, workspace, text: e.text.slice(0, 300) });
  if (v.send && input.channel === "email") {
    const { subject, text } = v.body;
    if (typeof subject !== "string" || typeof text !== "string") {
      opsLog("warn", "notify.hook_bad_body", { tenant, workspace, kind: input.status });
      return { send: false, body: input.body };
    }
  }
  return v;
}

/** The host of a webhook URL, never its path or query (a token rides there). */
function hostOfUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/**
 * The platform's own mail: an invite, a password reset, a low balance.
 *
 * An account that configured its own mail — RESEND_API_KEY and EMAIL_FROM
 * on the account — gets ALL of its mail from that sender, these included:
 * a business that sends from its own domain does not want a second, foreign
 * address turning up in its people's inboxes (2026-09-17, an owner found
 * foldrun.io mail beside their own and asked for none of it). Only an
 * account with no sender of its own falls to the platform's key and sender
 * (FOLDRUN_RESEND_API_KEY, FOLDRUN_EMAIL_FROM), so invites still work
 * before anyone has set mail up.
 */
export function platformMail(tenant: string): { key: string; from: string } | null {
  const own = accountMail(tenant);
  if (own && getSecret(tenant, "EMAIL_FROM")?.value?.trim()) return own;
  const key = process.env.FOLDRUN_RESEND_API_KEY;
  if (key) return { key, from: platform.setting("FOLDRUN_EMAIL_FROM") || "foldrun <hello@foldrun.io>" };
  return own;
}

/** The account's own Resend key and sender, or null when it has none.
 *  With a workspace — mail a workspace's run causes — an account key or
 *  sender limited to other workspaces is not used (30 Oct 2026); the
 *  account's own mail (resets, invites) names none and is not limited. */
export function accountMail(tenant: string, workspace?: string): { key: string; from: string } | null {
  const usable = (name: string) => !workspace || accountSecretUsableIn(tenant, name, workspace);
  const own = usable("RESEND_API_KEY") ? getSecret(tenant, "RESEND_API_KEY") : null;
  if (!own) return null;
  const from = (usable("EMAIL_FROM") ? getSecret(tenant, "EMAIL_FROM")?.value?.trim() : "") || "foldrun <onboarding@resend.dev>";
  return { key: own.value, from };
}

/**
 * A run notification is the account's mail, not the platform's: it is a
 * desk telling its owner what it found, and the owner chose the sender —
 * their RESEND_API_KEY and EMAIL_FROM on the account, the same connection
 * their agents' `email` tool uses. So it comes from the address they
 * expect, under their own domain's reputation and their own inbox rules;
 * 2026-09-06, every notification from the platform's address was in the
 * owner's bin. The platform's key is the fallback for an account that set
 * none, so `notify:` works before anyone has configured mail at all.
 */
export function notifyMail(tenant: string, workspace?: string): { key: string; from: string } | null {
  if (!workspace) return accountMail(tenant) ?? platformMail(tenant);
  // A workspace's notification: the account's sender only where it may be
  // used, else the platform's — never platformMail's fall back to the
  // account's own key, which would walk around the limit.
  const own = accountMail(tenant, workspace);
  if (own) return own;
  const key = process.env.FOLDRUN_RESEND_API_KEY;
  return key ? { key, from: platform.setting("FOLDRUN_EMAIL_FROM") || "foldrun <hello@foldrun.io>" } : null;
}

/** Was the mail sent on the account's own key? Only then is a refusal from
 *  Resend a fact about a secret the account holds. Recording a platform-key
 *  failure against a RESEND_API_KEY the account does not have would send
 *  them to rotate a key that does not exist. */
function noteMailUse(tenant: string, status: number): void {
  if (accountMail(tenant)) noteSecretUse(tenant, healthKey("RESEND_API_KEY", "account"), { host: "api.resend.com", status });
}

export interface NotifyConfig {
  url?: string;
  email?: string;
  events: string[];
  /** `signing_secret:` — the NAME of a vault secret, never its value. With
   *  one, every webhook carries an HMAC of the body it delivers, so the
   *  receiver can tell a real notification from anyone who learned the URL.
   *  Inbound hooks have verified a signature since they existed; a delivery
   *  going the other way is the same problem in the same shape. */
  signingSecret?: string;
}

const DEFAULT_EVENTS = ["failed", "awaiting-approval"];

const outbound = processState("outbound-notifications", () => ({ allowed: (_tenant: string, _workspace: string, _config: NotifyConfig | null): boolean => true }));
export function setOutboundNotificationGuard(allowed: typeof outbound.allowed) {
  outbound.allowed = allowed;
}

export function notifyConfig(tenant: string, workspace: string): NotifyConfig | null {
  const config = configuredNotifications(tenant, workspace);
  return outbound.allowed(tenant, workspace, config) ? config : null;
}

export function configuredNotifications(tenant: string, workspace: string): NotifyConfig | null {
  const raw =
    (readAgentsMd(workspaceDir(tenant, workspace))?.data.notify as unknown) ??
    (readAgentsMd(accountDir(tenant))?.data.notify as unknown);
  return parseNotifyConfig(raw);
}

export function parseNotifyConfig(raw: unknown): NotifyConfig | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    // A bare string is whichever destination it looks like.
    return raw.includes("@") && !raw.includes("/")
      ? { email: raw, events: DEFAULT_EVENTS }
      : { url: raw, events: DEFAULT_EVENTS };
  }
  if (typeof raw === "object" && raw !== null) {
    const o = raw as { url?: unknown; email?: unknown; events?: unknown; signing_secret?: unknown };
    const url = typeof o.url === "string" ? o.url : undefined;
    const email = typeof o.email === "string" ? o.email : undefined;
    if (!url && !email) return null;
    return {
      url,
      email,
      events: Array.isArray(o.events) && o.events.length ? o.events.map(String) : DEFAULT_EVENTS,
      signingSecret:
        typeof o.signing_secret === "string" ? o.signing_secret.trim().replace(/^\$\{|\}$/g, "") || undefined : undefined,
    };
  }
  return null;
}

// Said once per process, not once per run: the fix is one env edit, and a
// line per parked run would bury the failures around it.
let warnedNoPublicUrl = false;

/**
 * The version of the webhook body's shape, sent on every delivery as
 * `x-foldrun-webhook-version` (and in the user agent). Within a version the
 * body only gains fields — a receiver must ignore the ones it does not know.
 * A field removed, renamed or retyped is a new version, announced in What's
 * new at least six months before the old shape stops being sent.
 */
export const WEBHOOK_PAYLOAD_VERSION = 1;

/**
 * The headers that prove a delivery came from this install.
 *
 * `x-foldrun-signature` is a hex SHA-256 HMAC over "<timestamp>.<body>",
 * keyed by the named vault secret — the timestamp is inside the signed
 * string so a captured delivery cannot be replayed later with a fresh one.
 * `x-signature` is the plain HMAC of the body beside it, the scheme the
 * inbound `signature: hmac` verifies.
 *
 * No secret named, no headers: signing is opt-in, and a receiver that does
 * not check one is no worse off than before.
 */
export function signatureHeaders(
  tenant: string,
  workspace: string,
  config: NotifyConfig,
  body: string,
  /** The delivery's id: given, the Standard Webhooks headers are added
   *  (webhook-id, webhook-timestamp, webhook-signature), which any
   *  receiver's `standardwebhooks` library checks as they come. */
  id?: string,
): Record<string, string> {
  if (!config.signingSecret) return {};
  const secret = getSecret(tenant, config.signingSecret, workspace);
  if (!secret) {
    opsLog("warn", "notify.signing_secret_missing", { tenant, workspace, outcome: "sent_unsigned" });
    return {};
  }
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const mac = crypto.createHmac("sha256", secret.value).update(`${timestamp}.${body}`).digest("hex");
  // Two headers. `x-foldrun-signature` is the timestamped one, and what a
  // receiver should check. `x-signature` is the plain HMAC of the body,
  // which is what the inbound `signature: hmac` verifies — so a foldrun
  // notification pointed at another foldrun webhook flow is accepted, and
  // any receiver written against the plain scheme keeps working.
  const plain = crypto.createHmac("sha256", secret.value).update(body).digest("hex");
  const standard = id ? standardHeaders(secret.value, id, body, Number(timestamp) * 1000) : {};
  return { "x-foldrun-timestamp": timestamp, "x-foldrun-signature": `sha256=${mac}`, "x-signature": plain, ...standard };
}

// ------------------------------------------------------------ deliveries
//
// A webhook used to be one POST with a timeout: a receiver that was down
// for the minute a run failed never heard about it, and nothing anywhere
// said so. Now every send is a DELIVERY with an id, attempted here and —
// on a platform — retried from the worker on the backoff below, each
// attempt recorded (webhook-deliveries.ts in the platform).

/** When each attempt is made, counted from the one before: at once, then
 *  1m, 5m, 30m, 2h and 6h. Six attempts over about eight and a half hours,
 *  then the delivery is given up and stays in the log to be redelivered. */
export const WEBHOOK_BACKOFF_MS = [0, 60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000] as const;

/** When attempt `n + 1` is due after attempt `n` (1-based) failed at
 *  `at`, or null when `n` was the last. */
export function nextAttemptAt(n: number, at: number): number | null {
  return n < WEBHOOK_BACKOFF_MS.length ? at + WEBHOOK_BACKOFF_MS[n] : null;
}

/** The delivery id: sent as X-Foldrun-Delivery on every attempt of one
 *  delivery, redeliveries included, so a receiver dedupes on it. */
export function newDeliveryId(): string {
  return `dlv_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** The URL with ${SECRET}s resolved, and how it may be shown: a Slack hook
 *  URL is itself a credential, so it is never echoed resolved.
 *
 *  A secret bound to sites (`foldrun secrets sites`) is filled only when the
 *  resolved URL's host is one of them — the rule the egress proxy and the
 *  tool tester keep (30 Oct 2026). Before, notify.url filled any secret into
 *  any host, so an editor could write `https://their.server/?k=${STRIPE_KEY}`
 *  and press Test. The host is read AFTER filling, because the usual shape is
 *  the whole URL as one secret (`${SLACK_WEBHOOK_URL}`, bound to
 *  hooks.slack.com). An unbound secret fills as it does for an agent's
 *  `secrets:` and a tool test — workspace first, then the account — since
 *  binding is how an account says where a value may go. `refused` says why
 *  `url` is null when a binding stopped it; `filled` maps each value put
 *  into the URL to its name, so an error that echoes the URL can be scrubbed. */
export function webhookTarget(
  tenant: string,
  workspace: string,
  config: NotifyConfig | null = notifyConfig(tenant, workspace),
): { url: string | null; shown: string; refused?: string; filled: Record<string, string> } {
  const raw = config?.url ?? "";
  const filled: Record<string, string> = {};
  // Every name put in, kept apart from `filled` (value → name, for
  // scrubbing): two secrets with the same value would otherwise leave only
  // the last name there, and the first one's binding would go unchecked.
  const used = new Set<string>();
  const url = raw.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, name) => {
    const hit = getSecret(tenant, name, workspace);
    if (hit) {
      filled[hit.value] = name;
      used.add(name);
    }
    return hit ? hit.value : whole;
  });
  const shown = raw.includes("${") ? raw : raw ? `${raw.slice(0, 40)}${raw.length > 40 ? "…" : ""}` : "none";
  if (!url || url.includes("${")) return { url: null, shown, filled: {} };
  const bound = secretSites(tenant, [...used], workspace);
  if (Object.keys(bound).length) {
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      // Not a URL: no host can be one of its sites.
    }
    const offSite = Object.entries(bound).filter(([, sites]) => !host || !sites.some((site) => siteCovers(site, host))).map(([n]) => n);
    if (offSite.length) {
      return {
        url: null,
        shown,
        filled: {},
        // The host is not echoed: it is read from the FILLED url, so
        // `https://${KEY}.their.server/` would print the key back.
        refused: `${offSite.join(", ")} ${offSite.length === 1 ? "is" : "are"} bound to other sites than notify.url's host — not sent`,
      };
    }
  }
  return { url, shown, filled };
}

/** An error about a request to a resolved notify.url, with every secret value
 *  put back as its ${NAME} — a redirect refusal quotes the URL it was sent to,
 *  and the delivery log that keeps it is read by every viewer. */
function scrubTarget(text: string, filled: Record<string, string>): string {
  let out = text;
  // Longest first, so a value inside another is not half-replaced.
  for (const value of Object.keys(filled).sort((a, b) => b.length - a.length)) {
    if (!value) continue;
    const variants = new Set([value]);
    try {
      variants.add(encodeURI(value)).add(encodeURIComponent(value));
    } catch {
      // A lone surrogate cannot be encoded, so it cannot appear encoded.
    }
    for (const v of variants) out = out.split(v).join(`\${${filled[value]}}`);
  }
  return out;
}

export interface WebhookAttempt {
  /** 1-based. */
  n: number;
  at: string;
  /** The receiver's status, or null when none came back (a timeout, DNS). */
  statusCode: number | null;
  durationMs: number;
  /** The first 500 characters of what the receiver answered. */
  response: string | null;
  error: string | null;
  /** A person pressed redeliver or test; not part of the backoff. */
  manual?: boolean;
}

/**
 * One attempt at one delivery, against the workspace's notify: as it reads
 * NOW — a URL fixed between attempts is the one the retry goes to. Signed
 * afresh each time (the timestamp is inside the signature, so a stale
 * signature is one a receiver should refuse). Never throws.
 */
export async function attemptWebhook(
  tenant: string,
  workspace: string,
  d: { id: string; event: string; body: string; attempt: number; manual?: boolean },
): Promise<WebhookAttempt & { ok: boolean }> {
  const at = new Date().toISOString();
  const started = Date.now();
  const config = notifyConfig(tenant, workspace);
  const base = { n: d.attempt, at, ...(d.manual ? { manual: true } : {}) };
  if (!config?.url) {
    return { ...base, ok: false, statusCode: null, durationMs: 0, response: null, error: "this project's notify: has no url any more" };
  }
  const { url, refused, filled } = webhookTarget(tenant, workspace, config);
  if (!url) {
    return { ...base, ok: false, statusCode: null, durationMs: 0, response: null, error: refused ?? "the secret named in notify.url is not in this organization's vault" };
  }
  // A URL that carries a secret is a credential: a redirect is followed only
  // within the origin it was sent to, as the tool tester does.
  // A signing secret that cannot be read is this attempt's failure, recorded
  // and backed off like any other, never a throw that leaves it unrecorded.
  let signed: Record<string, string>;
  try {
    signed = signatureHeaders(tenant, workspace, config, d.body, d.id);
  } catch (err) {
    return { ...base, ok: false, statusCode: null, durationMs: Date.now() - started, response: null, error: `could not sign the delivery: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) };
  }
  return postWebhook(url, d, signed, filled, { sameOrigin: Object.keys(filled).length > 0, base, started });
}

/**
 * The POST itself, for a notify: webhook and an account subscription alike:
 * the delivery headers, the body, the 8-second timeout, through
 * fetchUntrusted (private and cluster addresses refused, redirects checked
 * hop by hop). Never throws; an error quoting the URL is scrubbed of every
 * value in `filled`.
 */
async function postWebhook(
  url: string,
  d: { id: string; event: string; body: string; attempt: number },
  signed: Record<string, string>,
  filled: Record<string, string>,
  opts: { sameOrigin: boolean; noRedirects?: boolean; base: { n: number; at: string; manual?: boolean }; started: number; extra?: Record<string, string> },
): Promise<WebhookAttempt & { ok: boolean }> {
  const { base, started } = opts;
  try {
    const res = await fetchUntrusted(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": `foldrun-webhooks/${WEBHOOK_PAYLOAD_VERSION}`,
        "x-foldrun-webhook-version": String(WEBHOOK_PAYLOAD_VERSION),
        "x-foldrun-delivery": d.id,
        "x-foldrun-event": d.event,
        "x-foldrun-attempt": String(d.attempt),
        ...(opts.extra ?? {}),
        ...signed,
      },
      body: d.body,
      signal: AbortSignal.timeout(Number(process.env.FOLDRUN_WEBHOOK_TIMEOUT_MS) || 8000),
    }, { sameOrigin: opts.sameOrigin, ...(opts.noRedirects ? { noRedirects: true } : {}) });
    const text = (await res.text().catch(() => "")).slice(0, 500);
    return {
      ...base,
      ok: res.ok,
      statusCode: res.status,
      durationMs: Date.now() - started,
      response: text || null,
      error: res.ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    const why = err instanceof Error ? (err.name === "TimeoutError" ? "timed out" : err.message) : String(err);
    return { ...base, ok: false, statusCode: null, durationMs: Date.now() - started, response: null, error: scrubTarget(why, filled).slice(0, 500) };
  }
}

/** An account's webhook subscription (POST /v1/webhooks), as one attempt
 *  needs it: where, and the secret it is signed with (`whsec_…`). */
export interface SubscriptionTarget {
  id: string;
  url: string;
  secret: string;
}

/**
 * One attempt at one delivery to an account subscription: the same POST,
 * headers, timeout and address guards as a notify: webhook, always signed
 * to the Standard Webhooks spec with the subscription's own secret, and
 * `X-Foldrun-Subscription` naming it. No redirect is followed: a 3xx is a
 * failed attempt, so the body never goes anywhere but the https URL the API
 * checked — not to another origin unsigned, not down to plain http (Codex
 * review). Never throws.
 */
export async function attemptSubscriptionWebhook(
  sub: SubscriptionTarget,
  d: { id: string; event: string; body: string; attempt: number; manual?: boolean },
): Promise<WebhookAttempt & { ok: boolean }> {
  const started = Date.now();
  const base = { n: d.attempt, at: new Date(started).toISOString(), ...(d.manual ? { manual: true } : {}) };
  return postWebhook(sub.url, d, standardHeaders(sub.secret, d.id, d.body), {}, {
    sameOrigin: false,
    noRedirects: true,
    base,
    started,
    extra: { "x-foldrun-subscription": sub.id },
  });
}

/** Hand an event to the account's webhook subscriptions, where the platform
 *  has them; how many now hold it (delivered, or retrying in their log), -1
 *  when one that should have it could not be recorded.
 *  Never throws: a broken subscription must not fail the run or the notify:
 *  send beside it. */
async function publish(tenant: string, workspace: string, event: string, body: Record<string, unknown>, asking = false): Promise<number> {
  // Only the events the list names: a run status that is not one (a run
  // stopped by a person) is no subscriber's news, `*` included.
  if (!platform.publishEvent || !WEBHOOK_EVENT_NAMES.includes(event) || event === "test") return 0;
  try {
    // A question says so in its body too (`asking: true`): a retry checks it
    // against the subscription's events as they are then (Codex review).
    return Number(await platform.publishEvent(tenant, workspace, { event, body: JSON.stringify(asking ? { ...body, asking: true } : body), ...(asking ? { asking: true } : {}) })) || 0;
  } catch (err) {
    opsError("notify.publish_failed", err, { tenant, workspace, kind: event });
    return -1;
  }
}

/** One waiting step's pair of links. */
export interface StepLinks {
  /** Index into run.steps. */
  step: number;
  agent: string;
  /** FOL-793: the gate opening the links decide (StepRecord.gate.id). */
  gate?: string;
  approveUrl: string;
  rejectUrl: string;
}

/**
 * The approve/reject links for a run waiting on a person, or null when the
 * install cannot say where it lives. A notification that only says "waiting
 * for you" sends the reader to find a laptop; one that carries the decision
 * lets them make it where they read it.
 *
 * One pair per waiting step, each bound to that step and to a moment (the
 * flow's `approve_within:`, else a week) — see approvals.ts. A link bound
 * to the run alone approved every later gate of the run for as long as it
 * ran. When the notification goes to a named approver — an address in the
 * flow's `approvers:` — the links are bound to that person too, so a
 * forwarded mail decides as nobody. `approveUrl`/`rejectUrl` on the result
 * are the first waiting step's pair, for receivers written against that.
 *
 * The reject link goes to the same page with the choice pre-selected — a
 * GET must not decide anything, because inbox link-checkers follow links.
 */
export function approvalLinks(
  tenant: string,
  workspace: string,
  run: RunRecord,
  /** Who the notification is going to, when it is going to one address. */
  recipient: string | null = null,
  /** The team's own address (platform.mailFace), else the install's. */
  origin: string | null = null,
): { approveUrl: string; rejectUrl: string; links: StepLinks[] } | null {
  const base = origin ? origin.replace(/\/+$/, "") : publicUrl();
  if (!base) {
    if (!warnedNoPublicUrl) {
      warnedNoPublicUrl = true;
      console.error(
        "[foldrun] notify: approval links need FOLDRUN_PUBLIC_URL (the install's public origin); sending without them",
      );
    }
    return null;
  }
  const flow = readRunFlow(tenant, workspace, run, true);
  const to = (recipient ?? "").trim().toLowerCase();
  const approver = to && flow?.approvers?.includes(to) ? to : null;
  const expiresAt = Date.now() + approveLinkTtlMs(flow);
  const links: StepLinks[] = [];
  run.steps.forEach((s, i) => {
    if (s.status !== "awaiting-approval" || s.waitFor === "event") return;
    // A hook's question (FOL-794) is answered by a person foldrun can name, by naming it: a link carries neither.
    if (hookGateOpen(s)) return;
    // A budget gate (FOL-669) is answered on the run page, the API or the
    // CLI by naming it; a link decides a step, and gets none.
    if (s.budgetGate && !s.budgetGate.answeredAt) return;
    // FOL-793: bound to this opening, so it never decides a later one.
    const approveUrl = `${base}${approveLinkPath(tenant, workspace, run.id, { step: i, expiresAt, approver, gate: s.gate ? (s.gate.answer ? null : s.gate.id) : legacyGateWaiting(s) ? legacyStepGateId(run.id, i, legacyGateMark(run, s)) : null })}`;
    links.push({ step: i, agent: s.agent, ...(s.gate ? { gate: s.gate.id } : {}), approveUrl, rejectUrl: `${approveUrl}&decision=reject` });
  });
  if (links.length === 0) return null;
  return { approveUrl: links[0].approveUrl, rejectUrl: links[0].rejectUrl, links };
}

/**
 * Fire the webhook for a run's state, if the workspace asked to hear about
 * it. Failures are logged and swallowed — a broken Slack hook must never
 * fail the run it is reporting on.
 */
/** Flows whose completion is nobody's news: eval cases and adhoc runs. */
export function isQuietFlow(flow: string): boolean {
  return /^(eval|adhoc):/.test(flow);
}

/** What an alert says. A webhook carries `headline` and `detail` as they are;
 *  a mail to an organization whose brand writes in Persian uses `fa`, and its
 *  one button is `act`, or the page of the run or project it is about. */
export interface PlainMessage {
  event: string;
  headline: string;
  detail: string;
  flow?: string;
  runId?: string;
  fa?: { headline: string; detail: string };
  act?: { en: string; fa: string; url: string };
}

/** The lines that say what an alert is about, in the mail's language. */
const about = (fa: boolean, d: { workspace: string; flow?: string; run?: string }) =>
  `${fa ? "پروژه" : "Project"}: ${d.workspace}\n${d.flow ? `${fa ? "فلو" : "Flow"}: ${d.flow}\n` : ""}${d.run ? `${fa ? "اجرا" : "Run"}: ${d.run}\n` : ""}`;

/** "Thu, 24 Dec 2026 05:30 UTC". */
const utc = (iso: string) => new Date(iso).toUTCString().replace(/:\d\d GMT$/, " UTC");

/** A project's page, or one run's, on the brand's own dashboard; null with no address set. */
function pageOf(tenant: string, workspace: string, runId: string | undefined, origin: string | null | undefined): string | null {
  const base = (origin ?? publicUrl())?.replace(/\/+$/, "");
  return base ? `${base}/dashboard/${encodeURIComponent(workspace)}${runId ? `/runs/${encodeURIComponent(runId)}` : ""}${tenant !== "default" ? `?tenant=${encodeURIComponent(tenant)}` : ""}` : null;
}

/**
 * A notification that is not about one run finishing.
 *
 * Three things need to say something to the same destination a run
 * notification goes to, and none of them has a RunRecord to hand: a flow
 * that has been quarantined, a run that has outlived its `sla:`, and a
 * budget that is nearly spent. They are the messages a person most needs
 * and least expects, because each one is about something NOT happening —
 * the failure mode that never sends mail is the one that costs a week.
 *
 * The event name is matched against `events:` exactly like a run status,
 * so a workspace that wants none of this writes its own list and gets none
 * of it. They are on by default: an alert nobody opted into is the point.
 */
export async function sendPlainNotification(
  tenant: string,
  workspace: string,
  msg: PlainMessage,
  /** FOL-159, its own trailing argument so the signature only widened:
   *  `asking` — a question an agent asked, which also matches `events: [asking]`;
   *  `extra` — fields the webhook body gains (bodies only ever gain fields);
   *  `accountWide` — about the whole account, sent through `workspace`'s
   *  notify: only for want of an account one (FOL-683). */
  opts: { asking?: boolean; extra?: Record<string, unknown>; accountWide?: boolean; face?: MailFace | null | "unread" } = {},
): Promise<boolean> {
  return (await sendPlainNotificationOutcome(tenant, workspace, msg, opts)).ok;
}

/**
 * The same send, saying what became of it: `ok` when it arrived, `retrying`
 * when a webhook's first attempt failed and the delivery log holds it for
 * another (FOL-58 — a caller that would retry on its own must not start a
 * second chain).
 */
export async function sendPlainNotificationOutcome(
  tenant: string,
  workspace: string,
  msg: PlainMessage,
  /** FOL-159, its own trailing argument so the signature only widened:
   *  `asking` — a question an agent asked, which also matches `events: [asking]`;
   *  `extra` — fields the webhook body gains (bodies only ever gain fields). */
  /** `face` — the team's mail face the text was written with (readMailFace):
   *  the mail wears it; "unread": no mail (a webhook still goes). */
  opts: { asking?: boolean; extra?: Record<string, unknown>; accountWide?: boolean; face?: MailFace | null | "unread" } = {},
): Promise<{ ok: boolean; retrying: boolean; missed?: boolean }> {
  const no = { ok: false, retrying: false };
  const body = {
    ...(opts.extra ?? {}),
    text: `${msg.headline} — ${msg.detail} · ${workspace}`,
    workspace,
    status: msg.event,
    summary: msg.detail,
    ...(msg.flow ? { flow: msg.flow } : {}),
    ...(msg.runId ? { runId: msg.runId } : {}),
  };
  // The account's subscriptions hear it whether or not this workspace has a
  // notify: (FOL-683); each takes only the events it listed. Held by one is
  // told, for a caller that repeats what nobody heard: with no notify: of
  // its own to send to, sending again would only give the subscriptions a
  // second copy under a new delivery id (Codex review).
  // An account-wide notice (a provider down, the account's budget) is
  // published under no project: only a subscription to every project hears
  // it, never one scoped to whichever project happens to be first.
  // Its body names no project either (`workspace: null`), where notify:'s
  // keeps the one it was sent through, as it always has.
  const held = opts.accountWide
    ? await publish(tenant, "", msg.event, { ...body, text: `${msg.headline} — ${msg.detail}`, workspace: null }, opts.asking === true)
    : await publish(tenant, workspace, msg.event, body, opts.asking === true);
  // `missed`: a subscription that should have it could not be recorded, so
  // a caller dropping the event by the workspace's own choice keeps it.
  const told = { ok: held > 0, retrying: false, ...(held < 0 ? { missed: true } : {}) };
  // Every answer says so, the notify: one too: a caller that clears what was
  // told must not clear what a subscription never got (Codex review).
  const mark = (o: { ok: boolean; retrying: boolean }) => (held < 0 ? { ...o, missed: true } : o);
  // No project to send through (an account with none yet): the
  // subscriptions alone, for an account-wide notice.
  const config = workspace ? notifyConfig(tenant, workspace) : null;
  if (!config) return told;
  // These follow `failed`. Each one IS a failure — a flow that stopped
  // running, a run that has stalled, a budget about to refuse work — that
  // happens to produce no failed run for the normal path to report. A
  // destination hearing about failures hears about these; naming one
  // explicitly also turns it on; leaving `failed` out silences them.
  if (!config.events.includes(msg.event) && !(opts.asking && config.events.includes("asking")) && !config.events.includes("failed")) return told;
  try {
    // A message about a run (a question an agent asks, a held tool call)
    // names the run alone: its flow and whether it is a test come from its
    // record, so the flow's notify.before is asked as for the run's other
    // messages (Codex r2, 13 Dec 2026).
    let its: RunRecord | null = null;
    if (msg.runId) {
      try {
        its = readRun(tenant, workspace, msg.runId);
      } catch {
        its = null;
      }
    }
    const hookBase = { kind: "alert" as const, status: msg.event, run_id: msg.runId ?? null, flow: msg.flow ?? its?.flow ?? null, test: its?.test === true };
    if (config.email) {
      const mail = notifyMail(tenant, workspace);
      if (!mail || opts.face === "unread") return mark(no);
      const read = opts.face !== undefined ? { face: opts.face } : await readMailFace(tenant);
      if (!read) return mark(no);
      const fa = read.face?.lang === "fa" && msg.fa !== undefined;
      const { headline, detail } = fa ? msg.fa! : msg;
      const page = pageOf(tenant, workspace, msg.runId, read.face?.origin);
      const button = msg.act && /^https?:\/\//i.test(msg.act.url) ? { label: fa ? msg.act.fa : msg.act.en, url: msg.act.url }
        : page ? { label: msg.runId ? (fa ? "باز کردن اجرا" : "Open the run") : fa ? "باز کردن پروژه" : "Open the project", url: page } : null;
      // notify.before: the project's own code may stop it or change its words.
      const gate = await notifyHooks(tenant, workspace, {
        ...hookBase,
        channel: "email",
        to: config.email,
        body: {
          subject: headline.slice(0, 160),
          text: `${headline}\n\n${detail}\n\n${about(fa, { workspace, flow: msg.flow, run: msg.runId })}`,
        },
      });
      if (!gate.send) return mark(no);
      const subject = String(gate.body.subject).slice(0, 160), text = String(gate.body.text);
      const said = contentFromText(subject, text, fa ? "fa" : "en", { plainLinks: true }).blocks;
      const r = await sendMail({
        tenant,
        mail,
        face: read.face,
        to: config.email,
        category: "run-alerts",
        workspace,
        subject,
        text,
        // Our own link alone is a button: the words may be an agent's.
        blocks: [...said, ...(button ? [{ button }] : [])],
      });
      return mark({ ok: r.ok, retrying: false });
    }
    const target = webhookTarget(tenant, workspace, config);
    if (!target.url) return mark(no);
    const gate = await notifyHooks(tenant, workspace, { ...hookBase, channel: "webhook", to: hostOfUrl(target.url), body });
    if (!gate.send) return mark(no);
    const r = await platform.deliverWebhook(tenant, workspace, { event: msg.event, body: JSON.stringify(gate.body), retry: true });
    return mark({ ok: r.ok, retrying: r.retrying === true });
  } catch (err) {
    opsError("notify.event_failed", err, { tenant, workspace, kind: msg.event });
    return mark(no);
  }
}

/**
 * Prove the notification path works, now, while someone is looking.
 *
 * Every run notification is sent when nobody is watching, to a destination
 * nobody has tested, through a mail domain nobody has verified. On
 * 2026-09-06 every one of them had been going to a bin for weeks and the
 * only symptom was silence — which is indistinguishable from nothing having
 * gone wrong. An alert that has never been proven to arrive is not an alert.
 *
 * Unlike every other send here, this one reports its failure in full: the
 * provider's own words, which are what actually name the problem ("domain
 * not verified", "you can only send to your own address"). Swallowing them
 * is right for a run notification and useless for a test.
 */
export async function sendTestNotification(
  tenant: string,
  workspace: string,
): Promise<{ ok: boolean; destination: string; detail: string }> {
  const config = notifyConfig(tenant, workspace);
  if (!config) {
    return {
      ok: false,
      destination: "none",
      detail:
        "no notify: in this project's AGENTS.md or the organization's — nothing would be sent for a failure or a gate either",
    };
  }
  const sent = new Date().toISOString();
  const headline = "\u2713 test notification";
  const detail = `Sent from ${workspace} at ${sent}. If you are reading this, failures and approval gates will reach you here too.`;

  if (config.email) {
    const mail = notifyMail(tenant, workspace);
    if (!mail) {
      return {
        ok: false,
        destination: config.email,
        detail:
          "email is configured but there is no mail credential — set RESEND_API_KEY (and EMAIL_FROM) on the organization, or FOLDRUN_RESEND_API_KEY on the platform",
      };
    }
    // The team's mail face, read once: the mail wears it and the answer names it (platform.mailFace).
    const read = await readMailFace(tenant);
    if (!read) return { ok: false, destination: config.email, detail: "not sent: the organization's brand could not be read just now — try again" };
    const face = read.face;
    const words = face?.lang === "fa"
      ? { subject: "✓ اعلان آزمایشی", text: `✓ اعلان آزمایشی\n\nاین پیام از پروژهٔ «${workspace}» در ${faWhen(sent)} فرستاده شد. اگر آن را می‌خوانید، خبر خطاها و درخواست‌های تأیید هم به همین نشانی می‌رسد.\n` }
      : { subject: headline, text: `${headline}\n\n${detail}\n` };
    const r = await sendMail({ tenant, mail, face, to: config.email, category: "run-alerts", workspace, ...words });
    if (r.status !== undefined) noteMailUse(tenant, r.status);
    if (r.suppressed.length && !r.sent.length && !r.error) {
      return {
        ok: false,
        destination: config.email,
        detail: `not sent: ${r.suppressed.join(", ")} turned run alerts off — turn them back on in Profile → Notifications (or by \`${face?.cli ?? "foldrun"} notifications set run-alerts on\`)`,
      };
    }
    return r.ok
      ? { ok: true, destination: `${config.email} (from ${r.from ?? mail.from})`, detail: `accepted by Resend for delivery${r.suppressed.length ? ` — not to ${r.suppressed.join(", ")}, who turned run alerts off` : ""}` }
      : { ok: false, destination: config.email, detail: `${r.status ? `HTTP ${r.status} from Resend — ` : ""}${r.error ?? "not sent"}` };
  }

  // The destination is echoed back with the secret still unresolved: a
  // Slack webhook URL is itself a credential, and a page that prints it is
  // a page that leaks it into a screenshot.
  const { url, shown, refused } = webhookTarget(tenant, workspace, config);
  if (!url) {
    return { ok: false, destination: shown, detail: refused ?? `the secret named in notify.url is not in this organization's vault` };
  }
  const payload = JSON.stringify({ text: `${headline} — ${detail}`, workspace, status: "test", summary: detail });
  // One attempt, recorded in the delivery log like any other — and the way
  // back for an endpoint that was switched off after days of failures: a
  // test that is accepted turns it on again.
  const r = await platform.deliverWebhook(tenant, workspace, { event: "test", body: payload, retry: false });
  return r.ok
    ? {
        ok: true,
        destination: shown,
        detail: `${config.signingSecret ? "accepted, signed with " + signingSecretShown(config.signingSecret) : "accepted"} (delivery ${r.deliveryId})`,
      }
    : { ok: false, destination: shown, detail: `${r.statusCode ? `HTTP ${r.statusCode} — ` : ""}${r.detail.replace(/\s+/g, " ").slice(0, 400)}` };
}

export async function sendRunNotification(
  tenant: string,
  workspace: string,
  run: RunRecord,
): Promise<boolean> {
  // A completed run whose work refused itself — the verdict is BLOCKED — is
  // its own event, `blocked`. It follows `failed` the way the plain alerts
  // do: whoever hears about failures hears about it, because "nothing was
  // published" is the news a person needs whether a step crashed or an
  // agent stopped itself. Naming `blocked` turns it on alone; a list
  // without either stays silent.
  // A run a person stopped did not fail: it is no subscriber's news (publish
  // below says so) and no `failed` alert. It was sent as one, its status
  // being stored as failed (9 Dec 2026, a customer counting failures). The
  // run length limit's stop is a timeout, and still alerts.
  if (run.status === "failed" && personStopped(run)) return false;
  const blocked = run.status === "completed" && runVerdict(run) === "BLOCKED";
  // A test is not news. An eval case or an adhoc single-agent run is started
  // by a person who is watching it, and a desk that emails "completed" for
  // every one of them buries the weekly verdict under two hundred of these —
  // on 2026-09-06 the reader's inbox rule had sent the lot to the bin, the
  // real reports with them. Failures and gates still send: a person asked.
  // A test run sent nothing outward and this must not be the exception: it
  // reports only a failure, which is the one thing the person testing it
  // needs told about without watching. Its gate mail would ask a real
  // decision about a pretend send.
  const quiet = (run.status === "completed" && isQuietFlow(run.flow)) || (Boolean(run.test) && run.status !== "failed");
  const event = blocked ? "blocked" : run.status;

  const failed = run.steps.filter((s) => s.status === "failed").map((s) => s.agent);
  const waitingSteps = run.steps.filter((s) => s.status === "awaiting-approval");
  const waiting = waitingSteps.map((s) => s.agent);
  // A park on `wait: event` is not a question for the reader: the message
  // says what the run is waiting for, so nobody hunts for a button that
  // the outside world is meant to press.
  // FOL-669: a budget gate holds the run — a person's question, whatever
  // the steps it holds also say (`wait: event`).
  const budgetGate = waitingSteps.find((s) => s.budgetGate && !s.budgetGate.answeredAt)?.budgetGate ?? null;
  const onEvent = !budgetGate && waitingSteps.length > 0 && waitingSteps.every((s) => s.waitFor === "event" && !hookGateOpen(s));
  // FOL-794: the agents whose own hooks asked before they start.
  const heldAtStart = budgetGate ? [] : waitingSteps.filter((s) => hookGateOpen(s));
  const headline = blocked
    ? `⛔ ${run.flow} blocked`
    : run.status === "completed"
      ? `✓ ${run.flow} completed`
      : run.status === "failed"
        ? `✗ ${run.flow} failed${failed.length ? ` at ${failed.join(", ")}` : ""}`
        : budgetGate
          ? `⏸ ${run.flow} has spent ${formatMoney(budgetGate.spentUsd, budgetGate.creditsPerUsd)} of its ${formatMoney(budgetGate.ceilingUsd, budgetGate.creditsPerUsd)} budget — continue or stop?`
          : onEvent
          ? `⏳ ${run.flow} is waiting for an external event${waiting.length ? ` (${waiting.join(", ")})` : ""}`
          : `⏸ ${run.flow} is waiting for your approval${waiting.length ? ` (${waiting.join(", ")})` : ""}`;

  // What the run concluded, if it concluded anything. This is the whole point
  // of the message: "✓ health completed · $0.42" tells you a thing ran and
  // what it cost, and nothing at all about what it found. A scheduled desk
  // reporting only its own existence is a desk nobody reads by week three.
  const summary = run.summary?.trim() || null;

  // At a gate the reader is being asked something; the question goes in the
  // mail, and so does what the run has concluded so far — the last finished
  // step's first line, which is the proposal's own summary ("… ·
  // TARGETS-PROPOSAL: 1 change"). Without these a gate email said only
  // that a step was waiting, and the decision meant opening the dashboard.
  const asks = waitingSteps.flatMap((s) => (hookGateOpen(s) ? startAskText(s.gate!).split("\n") : [s.ask?.trim() ?? ""])).filter(Boolean);
  const soFar =
    run.status === "awaiting-approval" && !summary
      ? [...run.steps].reverse().find((s) => s.status === "completed" && s.result?.trim())?.result?.trim().split("\n")[0] ?? null
      : null;

  const baseBody = {
    // `text` is what Slack-shaped receivers render; the rest is for anything
    // that wants the data instead of the sentence.
    text: summary
      ? `${headline} — ${summary} · ${workspace}/${run.id} · $${runCost(run).toFixed(4)}`
      : `${headline} — ${workspace}/${run.id} · $${runCost(run).toFixed(4)}`,
    workspace,
    runId: run.id,
    flow: run.flow,
    status: run.status,
    verdict: runVerdict(run),
    summary,
    costUsd: runCost(run),
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    // FOL-669: why it waits, and the figures — answered with POST
    // …/runs/<id>/approve {gate, raise?} or `foldrun approve <id> --raise`.
    // FOL-793: each gate waiting on a person, by its id — what POST
    // …/runs/<id>/approve {gate} names, link or no link.
    ...(!budgetGate && waitingSteps.some((s) => s.gate && !s.gate.answer)
      ? { gates: run.steps.flatMap((s, i) => (s.status === "awaiting-approval" && s.gate && !s.gate.answer ? [{ gate: s.gate.id, step: i, agent: s.agent, ...(s.gate.kind === "hook" ? { kind: "hook", asks: (s.gate.asks ?? []).map(({ hook, reason }) => ({ hook, reason })) } : {}) }] : [])) }
      : {}),
    ...(budgetGate ? { reason: "budget", budget: { gate: budgetGate.id, spentUsd: budgetGate.spentUsd, ceilingUsd: budgetGate.ceilingUsd, steps: budgetGate.steps, ...(budgetGate.creditsPerUsd ? { creditsPerUsd: budgetGate.creditsPerUsd, spentCredits: usdToCredits(budgetGate.spentUsd, budgetGate.creditsPerUsd), budgetCredits: usdToCredits(budgetGate.ceilingUsd, budgetGate.creditsPerUsd) } : {}) } } : {}),
  };

  // The account's subscriptions (FOL-683) get the body without approve and
  // reject links: a link decides without a login, and a subscription is an
  // account-wide destination nobody chose for this workspace's gates. They
  // approve through the API, with the runId.
  // A run event has no caller to send it again: one a subscription should
  // have had and could not record is said in the ops log, by run.
  if (!quiet && (await publish(tenant, workspace, event, baseBody)) < 0) {
    opsLog("error", "notify.subscription_missed", { tenant, workspace, runId: run.id, kind: event });
  }

  const config = notifyConfig(tenant, workspace);
  if (!config) return false;
  if (blocked) {
    if (!config.events.includes("blocked") && !config.events.includes("failed")) return false;
  } else if (!config.events.includes(run.status)) return false;
  if (quiet) return false;

  // An emailed link is minted for its reader: a named approver's mail
  // carries links that decide as them. A webhook has no reader.
  // A CloudAgent team's links and commands are its own (platform.mailFace).
  // Read once: the mail wears the face its text was written for. Unreadable:
  // the install's for a webhook, and no mail at all (never one as foldrun).
  // Read only where it changes what is sent: a mail, or a gate's links. A
  // webhook-only failure alert does not wait on the brand store.
  const read = config.email || run.status === "awaiting-approval" ? await readMailFace(tenant) : { face: null };
  const faceUnread = read === null;
  const face = read?.face ?? null;
  const cli = face?.cli ?? "foldrun";
  const links = run.status === "awaiting-approval" ? approvalLinks(tenant, workspace, run, config.email ?? null, face?.origin ?? null) : null;
  // notify.before reads the message without the signed links; they are put
  // back after it, in the places the platform gives them (notifyHooks).
  const body = baseBody;
  const linkLines = links
    ? links.links.length === 1
      ? `\nApprove: ${links.approveUrl}\nReject: ${links.rejectUrl}\n`
      : links.links.map((l) => `\n${l.step + 1} · ${l.agent}\nApprove: ${l.approveUrl}\nReject: ${l.rejectUrl}\n`).join("")
    : "";

  try {
    if (config.email) {
      const mail = notifyMail(tenant, workspace);
      if (!mail) {
        // RESEND_API_KEY (and EMAIL_FROM) on the account, or
        // FOLDRUN_RESEND_API_KEY on the platform.
        opsLog("error", "notify.no_mail_credential", { tenant, workspace });
        return false;
      }
      // A gate is its own category: a person may want failures and not
      // the approval requests (they decide from the dashboard), or the
      // other way round.
      const category: MailCategory = run.status === "awaiting-approval" && !onEvent ? "approvals" : "run-alerts";
      if (faceUnread) {
        opsLog("error", "notify.email_failed", { tenant, workspace, reason: "brand_unreadable" });
        return false;
      }
      const fa = face?.lang === "fa";
      const names = (xs: string[]) => xs.join("، ");
      const title = !fa ? headline
        : blocked ? `⛔ فلو «${run.flow}» متوقف شد`
        : run.status === "completed" ? `✓ فلو «${run.flow}» کامل شد`
        : run.status === "failed" ? `✗ فلو «${run.flow}» ناموفق بود${failed.length ? ` (مرحلهٔ ${names(failed)})` : ""}`
        : budgetGate ? `⏸ فلو «${run.flow}» به سقف بودجهٔ خود رسید: ادامه یا توقف؟`
        : onEvent ? `⏳ فلو «${run.flow}» منتظر یک رویداد بیرونی است${waiting.length ? ` (${names(waiting)})` : ""}`
        : `⏸ فلو «${run.flow}» منتظر تأیید شماست${waiting.length ? ` (${names(waiting)})` : ""}`;
      const money = (usd: number) => (budgetGate?.creditsPerUsd ? `${faNum(usdToCredits(usd, budgetGate.creditsPerUsd).toLocaleString("en"))} اعتبار` : faUsd(usd));
      const resume = budgetGate ? `${cli} approve ${run.id} --raise <${budgetGate.creditsPerUsd ? "credits" : "usd"}>\n  ${cli} approve ${run.id}\n  ${cli} reject ${run.id}` : "";
      const budgetWords = !budgetGate ? ""
        : fa ? `\nتا اینجا ${money(budgetGate.spentUsd)} از ${money(budgetGate.ceilingUsd)} بودجه مصرف شده است. ادامه (یک بار یا با بودجهٔ بیشتر) یا توقف را در صفحهٔ اجرا انتخاب کنید، یا در ترمینال:\n\n  ${resume}\n`
        : `\nThe run asks before it starts ${budgetGate.steps === 1 ? "the next agent" : `the next ${budgetGate.steps} agents`}. Continue (once, or with more) or stop on the run's page, or in a terminal:\n\n  ${resume}\n`;
      // A hook's question has no link that answers it: said where it is answered.
      const answers = heldAtStart.map((s) => `${cli} approve ${run.id} --gate ${s.gate!.id}\n  ${cli} reject ${run.id} --gate ${s.gate!.id}`).join("\n  ");
      const hookWords = !heldAtStart.length ? ""
        : fa ? `\nپیش از شروع این ایجنت، یک هوک نظر یک نفر را خواسته است. در صفحهٔ اجرا جواب بدهید، یا در ترمینال:\n\n  ${answers}\n`
        : `\nA hook asked for a person before this agent starts. Answer on the run's page, or in a terminal:\n\n  ${answers}\n`;
      const facts = fa
        ? `هزینه: ${faUsd(runCost(run), 4)}\nشروع: ${faWhen(run.startedAt)}\n${run.finishedAt ? `پایان: ${faWhen(run.finishedAt)}\n` : ""}`
        : `Cost: $${runCost(run).toFixed(4)}\nStarted: ${utc(run.startedAt)}\n${run.finishedAt ? `Finished: ${utc(run.finishedAt)}\n` : ""}`;
      // notify.before: the project's own code may stop it or change its words.
      const gate = await notifyHooks(tenant, workspace, {
        kind: "run",
        status: event,
        channel: "email",
        to: config.email,
        run_id: run.id,
        flow: run.flow,
        test: run.test === true,
        body: {
          // The subject is the headline and what the run concluded, and
          // nothing else. Ids and costs belong in the body: a subject line is
          // read in a list, where the only useful question it can answer is
          // whether this one needs opening.
          subject: summary ? `${title} — ${summary}`.slice(0, 160) : title,
          text:
            `${title}\n` +
            (summary ? `\n${summary}\n` : soFar ? `\n${soFar}\n` : "") +
            (asks.length ? `\n${asks.map((a) => `${fa ? "سؤال" : "Question"}: ${a}`).join("\n")}\n` : "") +
            budgetWords +
            hookWords +
            `\n${about(fa, { workspace, flow: run.flow, run: run.id })}${facts}`,
        },
      }, run);
      if (!gate.send) return false;
      const subject = String(gate.body.subject).slice(0, 160);
      const words = String(gate.body.text);
      const page = pageOf(tenant, workspace, run.id, face?.origin);
      const say = fa ? { open: "باز کردن اجرا", approve: "تأیید", reject: "رد" } : { open: "Open the run", approve: "Approve", reject: "Reject" };
      const open = page ? [{ label: say.open, url: page }] : [];
      // The platform's own links come after the words, whatever the hook
      // wrote. One gate: Approve is the button. Several: each step's pair.
      const act: MailBlock[] = !links
        ? open.map((button) => ({ button }))
        : links.links.length === 1
          ? [{ button: { label: say.approve, url: links.approveUrl } }, { links: [{ label: say.reject, url: links.rejectUrl }, ...open] }]
          : [
              ...links.links.flatMap((l): MailBlock[] => [{ p: `${l.step + 1} · ${l.agent}` }, { links: [{ label: say.approve, url: l.approveUrl }, { label: say.reject, url: l.rejectUrl }] }]),
              ...(open.length ? [{ links: open }] : []),
            ];
      // The words may be an agent's: an address in them is shown, never made
      // a link under a label it chose, beside the real Approve.
      const { blocks } = contentFromText(subject, words, fa ? "fa" : "en", { plainLinks: true });
      const r = await sendMail({
        tenant,
        mail,
        face,
        to: config.email,
        category,
        workspace,
        subject,
        text: words + linkLines,
        blocks: [...blocks, ...act],
      });
      if (r.status !== undefined) noteMailUse(tenant, r.status);
      if (!r.ok) {
        // Resend's body says WHY — "domain not verified", "can only send to
        // your own address" — and a status alone sent someone to the wrong
        // dashboard for twenty minutes on 2026-09-06.
        // The provider's words stay out of our log (they quote what was
        // sent); the status is what an operator can act on.
        opsLog("error", "notify.email_failed", { tenant, workspace, status: r.status });
        return false;
      }
      return true;
    }

    // ${SECRET} so the Slack URL — itself a credential — can live in the
    // vault instead of in a file that gets committed.
    const target = webhookTarget(tenant, workspace, config);
    if (!target.url) {
      opsLog("error", "notify.no_webhook_url", { tenant, workspace, reason: target.refused ? "refused" : "secret_not_set" });
      return false;
    }
    // notify.before: the project's own code may stop it or change its body.
    const gate = await notifyHooks(tenant, workspace, { kind: "run", status: event, channel: "webhook", to: hostOfUrl(target.url), run_id: run.id, flow: run.flow, test: run.test === true, body }, run);
    if (!gate.send) return false;
    // The link fields are the platform's: laid over whatever the hook wrote.
    const r = await platform.deliverWebhook(tenant, workspace, { event, body: JSON.stringify({ ...gate.body, ...(links ?? {}) }), retry: true });
    if (!r.ok) {
      opsLog("error", "notify.webhook_failed", { tenant, workspace, status: r.statusCode, retrying: r.retrying === true });
      return false;
    }
    return true;
  } catch (err) {
    opsError("notify.failed", err, { tenant, workspace });
    return false;
  }
}
