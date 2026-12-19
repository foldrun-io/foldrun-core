import { recordedFlowName } from "./flow-identity.ts";
// The ways a flow starts that are not a person, a clock or a bare POST.
//
// Four triggers live here, and they share one shape: something happened,
// the flow file said it cares, the happening becomes the first step's task.
//
//   trigger: flow      another flow of this workspace finished (`after:`, `on:`)
//   trigger: storage   a file landed under a storage/ prefix (`path:`)
//   trigger: email     a message arrived at the flow's inbox URL
//   signature:         a webhook delivery must carry a provider's HMAC
//
// None of them evaluates anything. A flow that chains on another does not
// read that run's fields; it receives what the run concluded, as text, and
// an agent reads it — the same rule as every other handoff in the format.

import { withDeliveryFence } from "./flow-rename-state.ts";
import { verifyStandard } from "./standard-webhooks.ts";
import { opsLog, opsError } from "./ops-log.ts";
import crypto from "node:crypto";
import { enqueueAutoStart, platform } from "./platform.ts";
import { refusalCode } from "./trigger-log.ts";
import { arrivalNow } from "./arrival.ts";
import { flowStartHooks, startHooksBusy, type AutoStart } from "./start-hooks.ts";
import { listFlows, readRun, runVerdict, type FlowInfo, type FlowStep, type RunRecord } from "./store.ts";
import { getSecret, signingSecretShown, secretWithSites, isOAuth2Value, isFileValue, isSshValue, isTokenExchangeValue } from "./secrets.ts";

/** The last step's result — the same reading runner.ts makes, kept local so
 *  this module never imports the runner (the queue imports both). */
function runResult(run: RunRecord): string | null {
  for (let i = run.steps.length - 1; i >= 0; i--) {
    const r = run.steps[i].result;
    if (r && r.trim()) return r;
  }
  return null;
}

/** Staple a payload to the first step, the way the run route staples a task. */
export function withTask(steps: FlowStep[], tag: string, body: string): FlowStep[] {
  const text = body.trim();
  if (!text) return steps;
  return steps.map((s, i) => (i === 0 ? { ...s, instruction: `${s.instruction}\n\n<${tag}>\n${text}\n</${tag}>` } : s));
}

/** How long an automatic start waits, each time, before asking again when
 *  the run.before hooks were too busy to be asked (FOL-796): a few short
 *  tries, so a busy moment does not lose the event, and a lasting one does
 *  not hold the run that caused it. */
export const START_BUSY_WAITS_MS = [500, 1_000, 2_000];

/** Make a start, asked again after each wait while its run.before hooks are
 *  busy; the last busy answer is thrown (the start is not made). */
export async function whileStartBusy<T>(make: () => Promise<T>, waits: readonly number[] = START_BUSY_WAITS_MS): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await make();
    } catch (err) {
      if (!startHooksBusy(err) || i >= waits.length) throw err;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/** The run.before hooks of a triggered flow's new run (FOL-796). */
function autoStart(door: AutoStart["door"], flow: FlowInfo, task: string): AutoStart {
  return { door, target: { kind: "flow", name: flow.name }, targetHooks: flowStartHooks(flow), task };
}

// ------------------------------------------------------------ trigger: flow

/** Which `on:` a settled run answers to: failed, blocked (completed, but
 *  its work refused itself), or completed. */
export function endingOf(run: RunRecord): "completed" | "failed" | "blocked" {
  if (run.status === "failed") return "failed";
  return runVerdict(run) === "BLOCKED" ? "blocked" : "completed";
}

/** The flows a finished run should start, by this workspace's own files. */
export function chainedFlows(tenant: string, workspace: string, finished: RunRecord): FlowInfo[] {
  if (finished.status !== "completed" && finished.status !== "failed") return [];
  if (finished.flow.startsWith("adhoc:") || finished.flow.startsWith("eval:")) return [];
  const current = recordedFlowName(tenant, workspace, finished);
  return listFlows(tenant, workspace).filter(
    (f) =>
      f.trigger === "flow" &&
      f.after === current &&
      f.steps.length > 0 &&
      // A flow chained on itself is a loop with no bound — refused here and
      // by foldrun check, never started.
      f.name !== current &&
      (f.on === "any" || f.on === endingOf(finished)),
  );
}

/** What a chained flow's `filter:` reads: the run that just settled. */
export function chainFields(finished: RunRecord): Record<string, unknown> {
  return {
    run: finished.id,
    flow: finished.flow,
    status: finished.status,
    ending: endingOf(finished),
    verdict: runVerdict(finished) ?? null,
    summary: finished.summary ?? null,
  };
}

/**
 * Start every flow chained on a run that just settled. The finished run's
 * one-line summary and its final result are the task; the run id rides
 * along so the chained flow can name what it is reacting to. Returns the
 * run ids started. Never throws: a chained flow that cannot start is a
 * logged failure of that flow, not of the run that finished.
 */
export async function fireChainedFlows(tenant: string, workspace: string, finished: RunRecord): Promise<string[]> {
  // One reading for the event, before any flow's admission awaits.
  const arrivedAt = arrivalNow();
  const flows = chainedFlows(tenant, workspace, finished);
  if (flows.length === 0) return [];
  const started: string[] = [];
  const result = (runResult(finished) ?? "").slice(0, 20_000);
  const body =
    `run: ${finished.id}\nflow: ${finished.flow}\nstatus: ${finished.status}\n` +
    (runVerdict(finished) ? `verdict: ${runVerdict(finished)}\n` : "") +
    (finished.summary ? `summary: ${finished.summary}\n` : "") +
    (result ? `\n${result}` : "");
  for (const flow of flows) {
    try {
      // FOL-595: the run it chains on pays for it — the member a person's
      // run was started by stays the payer down the chain.
      const payer = finished.payer;
      const gate = await platform.admitTrigger(tenant, workspace, flow, { body, tag: "previous_run", fields: chainFields(finished), arrivedAt });
      if (!gate.admit) {
        opsLog("info", "trigger.flow_not_started", { tenant, workspace, flow: flow.name, reason: gate.reason });
        continue;
      }
      try {
        // A test run's chain stays a test: the flow after it reads a result
        // nothing real produced, and must not act on it for real either.
        // FOL-796: a new run, so its run.before hooks are asked (door flow).
        const run = await whileStartBusy(() => enqueueAutoStart(tenant, workspace, withTask(flow.steps, "previous_run", body), flow.name, flow.model, [
          `after:${finished.flow}`,
        ], null, { ...(finished.test ? { test: true } : {}), ...(payer ? { payer } : {}), effortOverride: flow.effort ?? null, start: autoStart("flow", flow, body) }));
        started.push(run.id);
        opsLog("info", "trigger.flow_started", { tenant, workspace, flow: flow.name, runId: run.id, kind: "previous_run", outcome: finished.status });
      } catch (err) {
        await platform.rollbackTrigger(tenant, workspace, flow, { reason: err instanceof Error ? err.message : String(err), code: refusalCode(err), ...(gate.window ? { window: gate.window } : {}) });
        throw err;
      }
    } catch (err) {
      opsError("trigger.flow_failed", err, { tenant, workspace, flow: flow.name });
    }
  }
  return started;
}

// --------------------------------------------------------- trigger: storage

/** Does a stored path fall under a flow's `path:` prefix? A prefix names a
 *  folder ("leads/") or a file ("leads/latest.csv"); an empty prefix is all
 *  of storage/. */
export function underPrefix(rel: string, prefix: string | null): boolean {
  const p = (prefix ?? "").replace(/^\/+/, "");
  if (!p) return true;
  return rel === p || rel.startsWith(p.endsWith("/") ? p : `${p}/`) || (p.endsWith("/") && rel.startsWith(p));
}

/**
 * Start the flows watching a storage prefix that just gained files. `by`
 * says who wrote them: a run's own copy-back (`run:<id>`) must not restart
 * the flow that produced it, or a flow writing to its own trigger folder is
 * a loop — every other writer counts.
 */
export async function fireStorageTriggers(
  tenant: string,
  workspace: string,
  paths: string[],
  by: string,
  event?: { id: string; arrivedAt: number; delivered: string[]; ack(flow: string): Promise<void> },
): Promise<string[]> {
  if (paths.length === 0) return [];
  return withDeliveryFence(tenant, workspace, () => startStorageFlows(tenant, workspace, paths, by, event));
}

async function startStorageFlows(tenant: string, workspace: string, paths: string[], by: string, event?: { id: string; arrivedAt: number; delivered: string[]; ack(flow: string): Promise<void> }) {
  const arrivedAt = event?.arrivedAt ?? arrivalNow();
  let flows: FlowInfo[];
  try {
    flows = listFlows(tenant, workspace).filter((f) => f.trigger === "storage" && f.steps.length > 0);
  } catch (err) {
    if (event) throw err;
    return [];
  }
  if (flows.length === 0) return [];
  const writer = by.startsWith("run:") ? readRun(tenant, workspace, by.slice(4)) : null;
  const writerFlow = writer && recordedFlowName(tenant, workspace, writer);
  // FOL-595: files a run wrote start runs its payer pays for; any other
  // writer (a person's upload, a deploy) starts unattributed work.
  const payer = writer?.payer;
  const started: string[] = [];
  const failures: unknown[] = [];
  for (const flow of flows) {
    if (writerFlow === flow.name || event?.delivered.includes(flow.name)) continue;
    const id = event && "run-" + crypto.createHash("sha256").update(event.id + "/" + flow.name).digest("hex").slice(0, 32);
    if (id && readRun(tenant, workspace, id)) { await event!.ack(flow.name); continue; }
    const hits = paths.filter((p) => underPrefix(p, flow.path));
    if (hits.length === 0) continue;
    try {
      const body = `by: ${by}\n${hits.map((h) => `- storage/${h}`).join("\n")}`;
      // A deploy that writes forty files under one prefix is one event, not
      // forty runs — which is exactly what `debounce:` is for.
      const gate = await platform.admitTrigger(tenant, workspace, flow, { body, tag: "storage_event", fields: { by, paths: hits }, arrivedAt });
      if (!gate.admit) {
        opsLog("info", "trigger.storage_not_started", { tenant, workspace, flow: flow.name, reason: gate.reason });
        await event?.ack(flow.name);
        continue;
      }
      try {
        // FOL-796: a new run, so its run.before hooks are asked (door storage).
        const run = await whileStartBusy(() => enqueueAutoStart(tenant, workspace, withTask(flow.steps, "storage_event", body), flow.name, flow.model, [
          "storage",
        ], null, { ...(id && { id }), ...(payer ? { payer } : {}), effortOverride: flow.effort ?? null, start: autoStart("storage", flow, body) }));
        started.push(run.id);
        await event?.ack(flow.name);
      } catch (err) {
        await platform.rollbackTrigger(tenant, workspace, flow, { reason: err instanceof Error ? err.message : String(err), code: refusalCode(err), ...(gate.window ? { window: gate.window } : {}) });
        throw err;
      }
    } catch (err) {
      if (event && (err as { status?: number }).status !== 403) failures.push(err);
      else if (event) await event.ack(flow.name);
      opsError("trigger.storage_failed", err, { tenant, workspace, flow: flow.name });
    }
  }
  if (failures.length) throw failures[0];
  return started;
}

/** HTML to the text a prompt reads. Style and script blocks are removed
 *  until none remain — one pass leaves `<sty<style>le>` behind, which is
 *  the shape a sanitiser checker (rightly) flags. Nothing here is rendered
 *  as HTML afterwards; it becomes a task for an agent. */
function stripTags(html: string): string {
  let out = html;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  }
  return out.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

// ------------------------------------------------------- idempotency keys

/**
 * The value that identifies this delivery, as the flow's `idempotency:`
 * names it.
 *
 * Two shapes, and only two:
 *
 *   idempotency: x-github-delivery   a request header
 *   idempotency: body:id             a top-level field of a JSON body
 *
 * A NAME, never an expression — the grammar has no expressions, and this is
 * not the place to grow one. Nothing is computed, combined or nested: if the
 * sender does not put an identifier somewhere a name can reach, the flow
 * cannot dedupe on it, and saying so is better than inventing a syntax.
 *
 * Returns null when the flow asks for no key, or when the delivery does not
 * carry the one it asked for. A missing key admits the delivery: refusing
 * one because a sender omitted a header would turn "dedupe when you can"
 * into an outage.
 */
export function deliveryKey(
  idempotency: string | null,
  header: (name: string) => string | null,
  body: string,
): string | null {
  if (!idempotency) return null;
  if (idempotency.startsWith("body:")) {
    const field = idempotency.slice(5).trim();
    if (!field) return null;
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const value = parsed?.[field];
      // A scalar only. An object stringifies to "[object Object]" for every
      // delivery, which would make the second one and every one after it a
      // "duplicate" of the first.
      if (value === undefined || value === null || typeof value === "object") return null;
      return String(value).slice(0, 200);
    } catch {
      return null; // not JSON, so no field to read
    }
  }
  return header(idempotency)?.slice(0, 200) || null;
}

// ------------------------------------------------------ signed webhooks

export interface SignatureVerdict {
  ok: boolean;
  reason: string;
  /** Slack's url_verification handshake: answer with this and start nothing. */
  challenge?: string;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Check a webhook delivery against the flow's declared `signature:`. The
 * secret's VALUE is read here, host-side, from the vault; the flow file only
 * ever names it. Each provider signs differently, and the four supported
 * are exactly the four whose scheme is documented and stable:
 *
 *   github  X-Hub-Signature-256: sha256=HMAC(body)
 *   stripe  Stripe-Signature: t=<ts>,v1=HMAC(`${ts}.${body}`), ±5 min
 *   slack   X-Slack-Signature: v0=HMAC(`v0:${ts}:${body}`), ±5 min,
 *           plus the url_verification challenge Slack sends when the URL
 *           is first saved — answered, not run
 *   hmac    X-Signature: hex HMAC(body) — for anything you sign yourself
 *   standard  the Standard Webhooks spec (standard-webhooks.ts): any
 *           sender that signs to it, foldrun's own notify: webhooks included
 */
export function verifyWebhookSignature(
  tenant: string,
  workspace: string,
  flow: FlowInfo,
  rawBody: string,
  header: (name: string) => string | null,
  now = Date.now(),
  /** The signing secret's value as the caller read it (null: not set), so
   *  what is verified and what the caller records are one read. Unset: read here. */
  signingValue?: string | null,
): SignatureVerdict {
  if (!flow.signature) return { ok: true, reason: "no signature required" };
  if (!flow.signingSecret) return { ok: false, reason: `signature: ${flow.signature} needs signing_secret: \${NAME}` };
  const secret = signingValue === undefined ? getSecret(tenant, flow.signingSecret, workspace) : signingValue === null ? null : { value: signingValue };
  if (!secret) return { ok: false, reason: `signing secret ${signingSecretShown(flow.signingSecret)} is not set` };
  const hmac = (data: string) => crypto.createHmac("sha256", secret.value).update(data).digest("hex");
  const fresh = (ts: number) => Math.abs(now / 1000 - ts) <= 300;

  switch (flow.signature) {
    case "github": {
      const sig = header("x-hub-signature-256") ?? "";
      const ok = sig.startsWith("sha256=") && safeEqual(sig.slice(7), hmac(rawBody));
      return { ok, reason: ok ? "github signature verified" : "X-Hub-Signature-256 did not match" };
    }
    case "stripe": {
      const sig = header("stripe-signature") ?? "";
      const parts = Object.fromEntries(sig.split(",").map((p) => p.trim().split("=") as [string, string]));
      const ts = Number(parts.t);
      if (!Number.isFinite(ts) || !parts.v1) return { ok: false, reason: "Stripe-Signature is missing t= or v1=" };
      if (!fresh(ts)) return { ok: false, reason: "Stripe-Signature timestamp is outside the 5-minute window" };
      const ok = safeEqual(parts.v1, hmac(`${ts}.${rawBody}`));
      return { ok, reason: ok ? "stripe signature verified" : "Stripe-Signature v1 did not match" };
    }
    case "slack": {
      // The handshake is unsigned in effect — Slack signs it, but a URL that
      // cannot answer it is never saved, so answer before anything else.
      try {
        const parsed = JSON.parse(rawBody) as { type?: string; challenge?: string };
        if (parsed?.type === "url_verification" && typeof parsed.challenge === "string") {
          return { ok: true, reason: "slack url_verification", challenge: parsed.challenge };
        }
      } catch {
        // not JSON — an ordinary signed delivery (form-encoded slash command)
      }
      const ts = Number(header("x-slack-request-timestamp"));
      const sig = header("x-slack-signature") ?? "";
      if (!Number.isFinite(ts)) return { ok: false, reason: "X-Slack-Request-Timestamp is missing" };
      if (!fresh(ts)) return { ok: false, reason: "X-Slack-Request-Timestamp is outside the 5-minute window" };
      const ok = sig.startsWith("v0=") && safeEqual(sig.slice(3), hmac(`v0:${ts}:${rawBody}`));
      return { ok, reason: ok ? "slack signature verified" : "X-Slack-Signature did not match" };
    }
    case "standard":
      return verifyStandard(secret.value, header, rawBody, now);
    case "hmac": {
      const sig = (header("x-signature") ?? "").replace(/^sha256=/, "");
      const ok = safeEqual(sig, hmac(rawBody));
      return { ok, reason: ok ? "signature verified" : "X-Signature did not match" };
    }
  }
  return { ok: false, reason: `unknown signature scheme ${String(flow.signature)}` };
}

// ------------------------------------------- webhook: delivery: file

/** Where a `delivery: file` run finds the request, under inputs/. */
export const WEBHOOK_DELIVERY_FILE = "webhook.json";

/**
 * The whole request as one JSON file, for a check of the customer's own —
 * a signature foldrun has no scheme for (Twilio, Svix/Resend, Shopify…)
 * reads headers, the URL and the exact bytes, none of which the task text
 * carries. foldrun's own headers (`x-foldrun-*`: the hook token, the edge
 * and front stamps), cookies, and an Authorization that carries the hook
 * token are left out; everything the sender sent is kept as sent. `url` is
 * the public address the sender called, rebuilt from the forwarded host and
 * scheme, with its query string — a `?token=` included, because a sender
 * such as Twilio signs the URL exactly as it was given. `body` is the text;
 * `body_base64` the exact bytes, when they are not UTF-8.
 */
export function webhookDeliveryFile(req: {
  method: string;
  url: string;
  headers: Iterable<[string, string]>;
  body: Buffer;
  token: string;
}): Buffer {
  const all = lowerHeaders(req.headers);
  const url = publicUrl(req.url, all);
  const headers = senderHeaders(all, req.token);
  const text = req.body.toString("utf8");
  const exact = Buffer.from(text, "utf8").equals(req.body);
  return Buffer.from(
    JSON.stringify({ method: req.method, url, headers, body: text, ...(exact ? {} : { body_base64: req.body.toString("base64") }) }, null, 2),
  );
}

/** Headers by lower-case name. */
export function lowerHeaders(headers: Iterable<[string, string]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of headers) out[k.toLowerCase()] = v;
  return out;
}

/** The address the sender called, rebuilt from the forwarded scheme and
 *  host (the first of each), with its path and query string. */
export function publicUrl(asked: string, headers: Record<string, string>): string {
  const first = (v: string | undefined) => v?.split(",")[0]?.trim() || undefined;
  const u = new URL(asked);
  const proto = first(headers["x-forwarded-proto"]) ?? u.protocol.replace(/:$/, "");
  const host = first(headers["x-forwarded-host"]) ?? headers.host ?? u.host;
  return `${proto}://${host}${u.pathname}${u.search}`;
}

/** The sender's own headers: foldrun's (`x-foldrun-*` — the hook token, the
 *  edge and front stamps), cookies, and an Authorization carrying the hook
 *  token left out. */
export function senderHeaders(headers: Record<string, string>, token: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const bearer = /^Bearer\s+(.+)$/i.exec(v)?.[1]?.trim();
    if (k.startsWith("x-foldrun-") || k === "cookie" || (k === "authorization" && bearer === token)) continue;
    out[k] = v;
  }
  return out;
}

/** Secrets that are the platform's mail sender: the owner's alone. */
const OWNER_ONLY_SECRETS = new Set(["RESEND_API_KEY", "EMAIL_FROM"]);

/**
 * The values a delivery hook's `secrets:` names, from the vault — or why
 * one may not be handed to it. A hook's answer goes back to whoever called
 * the URL, so a secret bound to sites (whose promise is that it reaches
 * those sites alone), the platform's mail sender, and a structured secret
 * (OAuth grant, file, SSH, token exchange) are never handed over; a plain
 * key the hook checks a signature with is.
 */
export function doorSecrets(tenant: string, workspace: string, names: string[]): { secrets: Record<string, string> } | { error: string } {
  const out: Record<string, string> = {};
  for (const name of names) {
    if (OWNER_ONLY_SECRETS.has(name)) return { error: `secret ${name} is the platform's mail sender — a webhook.before hook may not hold it` };
    // Value and bindings from one read of one record (Codex).
    const got = secretWithSites(tenant, name, workspace);
    if (got?.sites.length) return { error: `secret ${name} is bound to ${got.sites.join(", ")} — a webhook.before hook may not hold a bound secret; store the signing key under its own name` };
    if (!got) return { error: `secret ${name} is not set` };
    if (isOAuth2Value(got.value) || isFileValue(got.value) || isSshValue(got.value) || isTokenExchangeValue(got.value)) {
      return { error: `secret ${name} is not a plain value — a webhook.before hook takes a plain key` };
    }
    out[name] = got.value;
  }
  return { secrets: out };
}

// --------------------------------------------------------- trigger: email

export interface InboundEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
}

/**
 * One shape out of the several inbound-email services post. JSON bodies
 * (Resend, Postmark, Cloudflare Email Workers, anything hand-rolled) and
 * form-encoded ones (Mailgun, SendGrid's inbound parse) both reduce to
 * from / to / subject / text; HTML is stripped to text when that is all
 * there is. Null when nothing in the body looks like a message.
 */
export function normaliseInboundEmail(contentType: string | null, raw: string): InboundEmail | null {
  let fields: Record<string, unknown> = {};
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("application/json") || raw.trim().startsWith("{")) {
    try {
      fields = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
    // Resend wraps the message in `data`; Postmark and others do not.
    if (fields.data && typeof fields.data === "object") fields = { ...fields, ...(fields.data as object) };
  } else if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
    if (ct.includes("multipart/form-data")) {
      // SendGrid's inbound parse is multipart; the parts we need are plain
      // text fields, so a minimal reader is enough and avoids a dependency.
      const boundary = ct.match(/boundary=("?)([^";]+)\1/)?.[2];
      if (!boundary) return null;
      for (const part of raw.split(`--${boundary}`)) {
        const m = part.match(/name="([^"]+)"\r?\n\r?\n([\s\S]*?)\r?\n$/);
        if (m) fields[m[1]] = m[2];
      }
    } else {
      for (const [k, v] of new URLSearchParams(raw)) fields[k] = v;
    }
  } else {
    return null;
  }
  const pick = (...names: string[]): string => {
    for (const n of names) {
      const v = fields[n];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (Array.isArray(v) && v.length && typeof v[0] === "string") return v.join(", ");
      if (v && typeof v === "object" && typeof (v as { email?: unknown }).email === "string") {
        return String((v as { email: string }).email);
      }
    }
    return "";
  };
  const from = pick("from", "From", "sender", "FromFull", "envelope_from");
  const subject = pick("subject", "Subject");
  const html = pick("html", "HtmlBody", "body-html");
  const text =
    pick("text", "TextBody", "body-plain", "stripped-text", "plain") ||
    stripTags(html);
  if (!from && !subject && !text) return null;
  return { from, to: pick("to", "To", "recipient", "ToFull"), subject, text };
}

/** The task an inbound email becomes. */
export function emailTask(mail: InboundEmail): string {
  return `from: ${mail.from}\nto: ${mail.to}\nsubject: ${mail.subject}\n\n${mail.text}`.slice(0, 20_000);
}
