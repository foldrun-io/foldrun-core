// Per-flow webhook tokens, derived rather than stored: HMAC of the flow's
// identity under the install's secret key. Stable across restarts, unique
// per flow, and rotating FOLDRUN_SECRET_KEY invalidates every hook at once.

import { callbackIdentity } from "./flow-identity.ts";
import { inboundGeneration, inboundId } from "./inbound.ts";
import { opsLog } from "./ops-log.ts";
import fs from "node:fs";
import path from "node:path";
import { workspaceDir } from "./places.ts";
import { syncDirectory } from "./sync-directory.ts";
import { installKeyMaterial, lockFileForProcess } from "./secrets.ts";
import crypto from "node:crypto";
import { docRows, docStore, quietly } from "./workspace-docs.ts";
import type { DocsPort } from "./records.ts";

/**
 * The install's secret key. Every derived token — flow hooks, git secrets,
 * approval links — hangs off this one value, so rotating it invalidates all
 * of them together.
 *
 * The same material the vault encrypts with, created on first use. This used
 * to fall back to the constant "foldrun-dev-install" until the vault lazily
 * wrote `.secret-key`, which meant two things nobody wanted: every hook and
 * approval token on a fresh install was computable from the source, and all
 * of them silently changed the first time a secret was stored.
 */
export function installKey(): string {
  return installKeyMaterial();
}

// Per-hook rotation without storing tokens: what is stored is a generation
// counter, and the token is derived from identity + generation. Rotating a
// hook that leaked is one increment; the old token dies instantly; nothing
// secret ever sits in the file. Generation 0 keeps the original formula, so
// a sender can keep its flow token when its delivery URL changes.

interface HookState {
  gen: number;
  rotatedAt: string;
}

function hooksFile(tenant: string, workspace: string) {
  return path.join(workspaceDir(tenant, workspace), "hooks.json");
}

function readHooks(tenant: string, workspace: string): Record<string, HookState> {
  const file = hooksFile(tenant, workspace);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return {};
  }
}

/** The hook's generation: the greater of the row's and the file's, so a
 *  rotation made while `records.docs_store` was on (a row) or off (the file)
 *  holds whichever way the switch stands now — an old URL never comes back.
 *  A database that cannot answer fails the call: guessing from the file could
 *  accept a token that was rotated away. */
export function hookGeneration(tenant: string, workspace: string, flow: string): number {
  const file = readHooks(tenant, workspace)[flow]?.gen ?? 0;
  const row = (docRows(tenant, workspace)?.get(tenant, workspace, HOOK_KIND, flow) as HookState | undefined)?.gen ?? 0;
  return Math.max(file, row);
}

const HOOK_KIND = "hook";
const DELIVERY_KIND = "hook-delivery";

/** Invalidate a hook's URL and mint the next one. Returns the new path. */
export function rotateWebhook(tenant: string, workspace: string, flow: string, kind: "webhook" | "email" = "webhook"): string {
  const file = hooksFile(tenant, workspace);
  // Into a workspace that exists, never making one (30 Oct 2026): the mkdir
  // here turned a rotate under a mistyped name into a workspace holding only
  // hooks.json, past the plan's workspace count.
  if (!fs.existsSync(path.dirname(file))) throw Object.assign(new Error(`project ${workspace} not found`), { status: 404 });
  const rotatedAt = new Date().toISOString();
  const store = docStore(tenant, workspace);
  if (store) {
    // One statement moves the row past both its own value and the file's.
    const hooks = readHooks(tenant, workspace);
    store.raise(tenant, workspace, HOOK_KIND, flow, "gen", (hooks[flow]?.gen ?? 0) + 1, { rotatedAt });
    return webhookPath(tenant, workspace, flow, kind);
  }
  const release = lockFileForProcess(file);
  const tmp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    const hooks = readHooks(tenant, workspace);
    const gen = hookGeneration(tenant, workspace, flow) + 1;
    fs.writeFileSync(tmp, JSON.stringify({ ...hooks, [flow]: { gen, rotatedAt } }, null, 2), { flag: "wx", flush: true });
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
    return webhookPath(tenant, workspace, flow, kind, webhookToken(tenant, workspace, flow, gen));
  } finally {
    try { fs.rmSync(tmp, { force: true }); } finally { release(); }
  }
}

function scopedIdentity(tenant: string, workspace: string, identity: string): string {
  const generation = inboundGeneration(tenant, workspace);
  return generation ? JSON.stringify([identity, generation]) : identity;
}

export function webhookToken(tenant: string, workspace: string, flow: string, gen = hookGeneration(tenant, workspace, flow)): string {
  flow = callbackIdentity(tenant, workspace, flow);
  const identity = gen === 0 ? `${tenant}/${workspace}/${flow}` : `${tenant}/${workspace}/${flow}#${gen}`;
  return crypto.createHmac("sha256", installKey()).update(scopedIdentity(tenant, workspace, identity)).digest("hex").slice(0, 32);
}

export function webhookPath(tenant: string, workspace: string, flow: string, kind: "webhook" | "email" = "webhook", token = webhookToken(tenant, workspace, flow)): string {
  return `/v1/inbound/${inboundId(kind, tenant, workspace, flow, token)}`;
}

/** Address shown to readers. This ID identifies the current generation but
 * carries no delivery credential. A sender must supply a token or API key. */
export function webhookHeaderPath(tenant: string, workspace: string, flow: string, kind: "webhook" | "email", gen = hookGeneration(tenant, workspace, flow)): string {
  return `/v1/inbound/${inboundId(kind, tenant, workspace, flow, "header:" + gen)}`;
}

// ---------- one-click approval ----------

/**
 * The token in an emailed approve/reject link. Same shape as a hook token:
 * derived from the run's identity under the install key, never stored, so
 * a link keeps working across restarts and dies with a key rotation. A run
 * id is unique, so there is no generation counter — a leaked link is dealt
 * with by deciding the run, after which the link does nothing.
 *
 * The `approve:` prefix keeps this HMAC family apart from the hook family:
 * without it a run id that happened to spell `tenant/ws/flow` would mint a
 * working hook token.
 */
export function approveToken(tenant: string, workspace: string, runId: string): string {
  return crypto
    .createHmac("sha256", installKey())
    .update(scopedIdentity(tenant, workspace, `approve:${tenant}/${workspace}/${runId}`))
    .digest("hex")
    .slice(0, 32);
}

/** One parked `wait: event` gate: the step's index in the run record and
 *  the moment it parked (the `t` of its "waiting for an external event"
 *  trace line). */
export interface EventGate {
  step: number;
  at: string;
}

/**
 * The token that releases a run parked on `wait: event`. Its own HMAC
 * family, so an approval link cannot double as an event URL or the reverse.
 *
 * With `gate`, the token is for that one park of that one step (30 Oct
 * 2026). The per-run token released every later `wait: event` of the run,
 * so a URL handed to a third party for the first gate also opened the
 * second, and never expired. A gate's token dies with its park: the step
 * released is no longer waiting, and parking again (a loop) stamps a new
 * `at`. The per-run form, without `gate`, is what URLs printed before then
 * carry — the events route still takes it for a step parked under it.
 */
export function eventToken(tenant: string, workspace: string, runId: string, gate?: EventGate): string {
  return crypto
    .createHmac("sha256", installKey())
    .update(scopedIdentity(tenant, workspace, gate ? `event:${tenant}/${workspace}/${runId}#${gate.step}@${gate.at}` : `event:${tenant}/${workspace}/${runId}`))
    .digest("hex")
    .slice(0, 32);
}

/** The URL a `wait: event` step is released at — absolute when the install
 *  knows its origin, a path otherwise. With `gate`, that step's own URL
 *  (`?step=<index>`); the route finds the park's moment on the record. */
export function eventUrl(tenant: string, workspace: string, runId: string, gate?: EventGate): string {
  const id = inboundId("event", tenant, workspace, runId, eventToken(tenant, workspace, runId, gate));
  const p = `/v1/inbound/${id}${gate ? `?step=${gate.step}` : ""}`;
  const base = publicUrl();
  return base ? `${base}${p}` : p;
}

/**
 * Where this install can be reached from outside, or null. The platform has
 * never needed to know its own address — every URL it hands out has been a
 * path, completed by whoever pasted it. A link in an email has no such
 * reader, so this is the one place an absolute origin is required.
 */
export function publicUrl(): string | null {
  const raw = process.env.FOLDRUN_PUBLIC_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

// ---------- delivery log ----------

// Every POST at a hook URL, kept: accepted ones with their run id, refused
// ones with why. A webhook that "never fires" is indistinguishable from one
// that fires and is refused — unless someone wrote down the refusals.

export interface HookDelivery {
  t: string;
  flow: string;
  /** `dropped` is a delivery that arrived, was authentic, and did not
   *  become a run because the flow's own gates said one was enough —
   *  a duplicate, a throttled burst, a quarantined flow. Distinct from
   *  `accepted` so "why did nothing run" has an answer in the log, and
   *  distinct from the refusals so nobody hunts for a bad token. */
  /** `hook-refused`: a delivery hook (on: webhook.before) refused it at the door;
   *  `answered`: a delivery hook replied and started no run (a handshake). */
  outcome: "accepted" | "invalid-token" | "invalid-signature" | "not-webhook" | "no-flow" | "error" | "dropped" | "hook-refused" | "answered";
  runId?: string;
  bytes?: number;
  detail?: string;
  /** A run of refusals, collapsed: how many, and when the first came.
   *  `t` is the latest. Absent means one. */
  count?: number;
  first?: string;
}

/** What anyone can produce without the token or the signing secret. A run
 *  of these collapses into one line, so a stranger's flood costs the log a
 *  single entry and can never push an owner's real deliveries out of it. */
const UNAUTHENTICATED: HookDelivery["outcome"][] = ["invalid-token", "invalid-signature", "hook-refused"];

function deliveriesFile(tenant: string, workspace: string) {
  return path.join(workspaceDir(tenant, workspace), "hook-deliveries.jsonl");
}

const KEEP_DELIVERIES = 500;

export function recordDelivery(tenant: string, workspace: string, delivery: HookDelivery) {
  const file = deliveriesFile(tenant, workspace);
  if (!fs.existsSync(path.dirname(file))) return; // no workspace, nothing to log against
  const store = docStore(tenant, workspace);
  if (store) return recordDeliveryRow(store, tenant, workspace, delivery);
  if (UNAUTHENTICATED.includes(delivery.outcome)) return recordRefusal(file, tenant, workspace, delivery);
  fs.appendFileSync(file, JSON.stringify(delivery) + "\n");
  // Bounded: compact to the newest KEEP when it doubles. Amortised cheap,
  // and a log that grows forever is a disk-full incident with a delay.
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length > KEEP_DELIVERIES * 2) {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, lines.slice(-KEEP_DELIVERIES).join("\n") + "\n");
      fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
    }
  } catch {
    // compaction is best-effort; the append already landed
  }
}

/** The same log as rows: an append that keeps the newest KEEP, and a refusal
 *  folded into the newest entry when that is a refusal too (so a flood is one
 *  row). The fold is read-then-replace: two refusals at once may count one
 *  short, never push a real delivery out. */
function recordDeliveryRow(store: DocsPort, tenant: string, workspace: string, delivery: HookDelivery) {
  if (UNAUTHENTICATED.includes(delivery.outcome)) {
    const [last] = store.tail(tenant, workspace, DELIVERY_KIND, 1);
    const prev = last?.data as HookDelivery | undefined;
    if (last && prev && UNAUTHENTICATED.includes(prev.outcome)) {
      store.replace(tenant, workspace, DELIVERY_KIND, last.id, foldRefusal(prev, delivery));
      return;
    }
  }
  store.append(tenant, workspace, DELIVERY_KIND, delivery, KEEP_DELIVERIES);
}

/** A refusal folded into the refusal before it. The flow name is not part of
 *  the match: it comes from the URL, so a flood that varies it would
 *  otherwise never collapse. */
function foldRefusal(last: HookDelivery, delivery: HookDelivery): HookDelivery {
  return {
    ...delivery,
    count: (last.count ?? 1) + 1,
    first: last.first ?? last.t,
    ...(last.detail === "more than one flow name" || last.flow !== delivery.flow ? { detail: "more than one flow name" } : {}),
  };
}

/**
 * A refusal — anyone's to send — never changes the workspace's directory: no
 * new file, no tmp file, no rename. The directory's mtime is the workspace's
 * deployedAt (store.ts listWorkspaces), and a stranger posting a bad token
 * moved it (FOL-102). So a refusal goes into a log that already exists, in
 * place (an append, or the last line rewritten), and is never the write that
 * compacts it; a workspace with no log yet gets a server log line instead,
 * at most one a minute per workspace.
 */
function recordRefusal(file: string, tenant: string, workspace: string, delivery: HookDelivery) {
  if (!fs.existsSync(file)) return noteRefusal(tenant, workspace, delivery);
  if (collapseInto(file, delivery)) return;
  fs.appendFileSync(file, JSON.stringify(delivery) + "\n");
}

const REFUSAL_NOTE_MS = 60_000;
const refusalNotes = new Map<string, { at: number; since: number }>();

function noteRefusal(tenant: string, workspace: string, delivery: HookDelivery) {
  const key = `${tenant}/${workspace}`;
  const now = Date.now();
  const seen = refusalNotes.get(key);
  if (seen && now - seen.at < REFUSAL_NOTE_MS) {
    seen.since++;
    return;
  }
  // count: this one and those refused since the last note.
  opsLog("warn", "webhook.delivery_refused", { tenant, workspace, flow: delivery.flow, outcome: delivery.outcome, count: (seen?.since ?? 0) + 1 });
  refusalNotes.set(key, { at: now, since: 0 });
  if (refusalNotes.size > 10_000) refusalNotes.clear(); // bounded: a note lost beats memory
}

/** Fold a refusal into the log's last line when that line is a refusal
 *  too. The flow name is not part of the match: it comes from the URL, so
 *  a flood that varies it would otherwise never collapse. True when folded.
 *  Rewritten in place, never through a rename (recordRefusal says why). */
function collapseInto(file: string, delivery: HookDelivery): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const end = text.trimEnd();
  const cut = end.lastIndexOf("\n") + 1;
  let last: HookDelivery;
  try {
    last = JSON.parse(end.slice(cut)) as HookDelivery;
  } catch {
    return false;
  }
  if (!UNAUTHENTICATED.includes(last.outcome)) return false;
  const merged = foldRefusal(last, delivery);
  const line = Buffer.from(JSON.stringify(merged) + "\n");
  const at = Buffer.byteLength(end.slice(0, cut));
  const fd = fs.openSync(file, "r+");
  try {
    fs.writeSync(fd, line, 0, line.length, at);
    fs.ftruncateSync(fd, at + line.length);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

export function readDeliveries(tenant: string, workspace: string, limit = 20): HookDelivery[] {
  // Rows and the file both: the log may have been written either way.
  const rows = quietly(() => docRows(tenant, workspace)?.tail(tenant, workspace, DELIVERY_KIND, limit) ?? [], []).map((r) => r.data as HookDelivery);
  const lines = readDeliveryLines(tenant, workspace, limit);
  if (!rows.length) return lines;
  if (!lines.length) return rows;
  // Stable: equal times keep each source's own newest-first order.
  return [...rows, ...lines].sort((a, b) => String(b.t).localeCompare(String(a.t))).slice(0, limit);
}

function readDeliveryLines(tenant: string, workspace: string, limit: number): HookDelivery[] {
  const file = deliveriesFile(tenant, workspace);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(-limit)
    .reverse()
    .map((line) => {
      try {
        return JSON.parse(line) as HookDelivery;
      } catch {
        return null;
      }
    })
    .filter((d): d is HookDelivery => d !== null);
}
