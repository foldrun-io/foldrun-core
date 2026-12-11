// What a delivery was checked against at its door, as one fingerprint.
//
// A debounced burst is started later, from the flow as deployed then. If a
// deploy in between changed what a delivery must pass at the door (a
// signature or its secret, `filter:`, `idempotency:`, how it is handed over,
// the stream it came from, which hooks are start hooks, a delivery hook's
// definition, code or secrets), the burst's delivery never passed the checks
// of the flow that would run it. The door stores this fingerprint with the
// burst; the scheduler computes it again at fire and drops a burst whose
// fingerprint differs (In/Out S3, 12 Dec 2026).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configMatter } from "./matter.ts";
import { resolveHooks, type HookDef } from "./hooks.ts";
import type { FlowInfo } from "./store.ts";
import { getSecret } from "./secrets.ts";

const HOOK_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

/** A hook's `on:` from its hook.md alone, or null: cheap, never its code.
 *  The project's hook of the name shadows the library's as the resolver has
 *  it: a project folder whose hook.md cannot be read answers null, never the
 *  library's copy. */
export function hookOnOf(workspaceRoot: string, libraryRoot: string, name: string): unknown {
  if (!HOOK_NAME.test(name)) return null;
  for (const root of [workspaceRoot, libraryRoot]) {
    const dir = path.join(root, "hooks", name);
    if (!fs.existsSync(dir)) continue;
    try {
      return (configMatter(fs.readFileSync(path.join(dir, "hook.md"), "utf8")).data as Record<string, unknown> | undefined)?.on ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

type DoorHook = Pick<HookDef, "name" | "scope" | "on" | "timeoutSec" | "secrets" | "code">;
type DoorFlow = Pick<FlowInfo, "signature" | "signingSecret" | "filter" | "idempotency" | "delivery" | "socket">;

/** A value as `filter:` compares it: a YAML date as its YYYY-MM-DD text
 *  (trigger-filter.ts), a map's keys in one order (an AND does not depend on
 *  it). Arrays keep their order. */
function canonical(v: unknown): unknown {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, canonical(o[k])]));
  }
  return v ?? null;
}

/** The secret values a delivery was checked with, by name. */
export type DoorSecretValues = Record<string, string | null>;

/** The names of the secrets a delivery to `flow` is checked with: its
 *  signing secret and each delivery hook's `secrets:`. */
export function doorSecretNames(flow: Pick<FlowInfo, "signingSecret">, doorHooks: readonly Pick<HookDef, "secrets">[] = []): string[] {
  return [...new Set([...(flow.signingSecret ? [flow.signingSecret] : []), ...doorHooks.flatMap((h) => h.secrets ?? [])])].sort();
}

/** Those secrets' values as stored now (null: not set). Read once at the
 *  door and handed to the checks, so the fingerprint is of what they used. */
export function doorSecretValues(tenant: string, workspace: string, names: readonly string[]): DoorSecretValues {
  return Object.fromEntries(names.map((n) => [n, getSecret(tenant, n, workspace)?.value ?? null]));
}

/** The fingerprint of what a delivery to `flow` was checked against: the
 *  flow's own door settings, which of its hooks were start hooks, each
 *  delivery hook that ran (code included) and the secret values used. A
 *  value is kept only inside a one-way hash. */
export function deliveryRevision(flow: DoorFlow, startHooks: Iterable<string> = [], doorHooks: readonly DoorHook[] = [], secrets: DoorSecretValues = {}): string {
  const shape = {
    signature: flow.signature ?? null,
    signingSecret: flow.signingSecret ?? null,
    filter: canonical(flow.filter),
    idempotency: flow.idempotency ?? null,
    delivery: flow.delivery ?? null,
    socket: canonical(flow.socket ?? null),
    start: [...new Set(startHooks)].sort(),
    door: doorHooks.map((h) => ({ name: h.name, scope: h.scope, on: h.on, timeoutSec: h.timeoutSec, secrets: h.secrets ?? null, code: h.code })),
    // [name, value or null] pairs: an unset secret never reads as any value.
    secrets: Object.keys(secrets).sort().map((n) => [n, secrets[n] ?? null]),
  };
  return crypto.createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 32);
}

/** What a webhook delivery to `flow` would be checked against now, read
 *  from disk the way the webhook door reads it. `unreadable`: a delivery
 *  hook there that could not be read (it may be a passing fault); a hook no
 *  longer there is a changed door, and answers a fingerprint no delivery has. */
export function webhookDeliveryRevisionNow(
  tenant: string,
  workspace: string,
  workspaceRoot: string,
  libraryRoot: string,
  flow: DoorFlow & Pick<FlowInfo, "hooks">,
): { revision: string } | { unreadable: string } {
  const named = flow.hooks ?? [];
  const startOnes = new Set(named.filter((n) => hookOnOf(workspaceRoot, libraryRoot, n) === "start"));
  const doorNames = named.filter((n) => !startOnes.has(n));
  const r = doorNames.length ? resolveHooks({ workspaceRoot, libraryRoot, names: doorNames }) : { hooks: [], missing: [], errors: [] };
  if (r.errors.length) return { unreadable: r.errors.join("; ") };
  if (r.missing.length) return { revision: `missing:${r.missing.join(",")}` };
  return { revision: deliveryRevision(flow, startOnes, r.hooks, doorSecretValues(tenant, workspace, doorSecretNames(flow, r.hooks))) };
}
