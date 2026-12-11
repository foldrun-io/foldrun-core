// What a delivery was checked against at its door, as one fingerprint.
//
// A debounced burst is started later, from the flow as deployed then. If a
// deploy in between changed what a delivery must pass at the door (a
// signature, `filter:`, `idempotency:`, how it is handed over, which hooks
// are start hooks, a delivery hook's definition or code), the burst's
// delivery never passed the checks of the flow that would run it. The door
// stores this fingerprint with the burst; the scheduler computes it again at
// fire and drops a burst whose fingerprint differs (In/Out S3, 12 Dec 2026).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configMatter } from "./matter.ts";
import { resolveHooks, type HookDef } from "./hooks.ts";
import type { FlowInfo } from "./store.ts";
import { getSecret } from "./secrets.ts";

/** A hook's `on:` from its hook.md alone (the project's hook of the name,
 *  else the library's), or null: cheap, never its code. */
export function hookOnOf(workspaceRoot: string, libraryRoot: string, name: string): unknown {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) return null;
  for (const root of [workspaceRoot, libraryRoot]) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(root, "hooks", name, "hook.md"), "utf8");
    } catch {
      continue;
    }
    try {
      return (configMatter(raw).data as Record<string, unknown> | undefined)?.on ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

type DoorHook = Pick<HookDef, "name" | "scope" | "on" | "timeoutSec" | "secrets" | "code">;

/** The fingerprint of what a delivery to `flow` was checked against: the
 *  flow's own door settings, which of its hooks were start hooks, and each
 *  delivery hook that ran, code included. */
export function deliveryRevision(
  flow: Pick<FlowInfo, "signature" | "signingSecret" | "filter" | "idempotency" | "delivery">,
  startHooks: Iterable<string> = [],
  doorHooks: readonly DoorHook[] = [],
  /** deliverySecretsDigest(): a signing or hook secret rotated since (often because it leaked) is a different door. */
  secretsDigest = "",
): string {
  const shape = {
    signature: flow.signature ?? null,
    signingSecret: flow.signingSecret ?? null,
    filter: flow.filter ?? null,
    idempotency: flow.idempotency ?? null,
    delivery: flow.delivery ?? null,
    start: [...new Set(startHooks)].sort(),
    door: doorHooks.map((h) => ({ name: h.name, scope: h.scope, on: h.on, timeoutSec: h.timeoutSec, secrets: h.secrets ?? null, code: h.code })),
    secrets: secretsDigest,
  };
  return crypto.createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 32);
}

/** A one-way digest of the values of the secrets a delivery is checked
 *  with (the flow's signing secret, each delivery hook's `secrets:`), so a
 *  rotation is seen without any value being kept. An unset one counts as
 *  unset. */
export function deliverySecretsDigest(tenant: string, workspace: string, flow: Pick<FlowInfo, "signingSecret">, doorHooks: readonly Pick<HookDef, "secrets">[] = []): string {
  const names = [...new Set([...(flow.signingSecret ? [flow.signingSecret] : []), ...doorHooks.flatMap((h) => h.secrets ?? [])])].sort();
  if (!names.length) return "";
  const h = crypto.createHash("sha256");
  for (const n of names) h.update(`${n}\0${getSecret(tenant, n, workspace)?.value ?? "\u0000unset"}\0`);
  return h.digest("hex");
}

/** The fingerprint a webhook delivery to `flow` would get now, read from
 *  disk the way the webhook door reads it. A hook the door could not run
 *  (missing, unreadable) gives a fingerprint no delivery has. */
export function webhookDeliveryRevisionNow(
  tenant: string,
  workspace: string,
  workspaceRoot: string,
  libraryRoot: string,
  flow: Pick<FlowInfo, "signature" | "signingSecret" | "filter" | "idempotency" | "delivery" | "hooks">,
): string {
  const named = flow.hooks ?? [];
  const startOnes = new Set(named.filter((n) => hookOnOf(workspaceRoot, libraryRoot, n) === "start"));
  const doorNames = named.filter((n) => !startOnes.has(n));
  if (!doorNames.length) return deliveryRevision(flow, startOnes, [], deliverySecretsDigest(tenant, workspace, flow));
  const r = resolveHooks({ workspaceRoot, libraryRoot, names: doorNames });
  if (r.missing.length || r.errors.length) return `unresolvable:${crypto.randomUUID()}`;
  return deliveryRevision(flow, startOnes, r.hooks, deliverySecretsDigest(tenant, workspace, flow, r.hooks));
}
