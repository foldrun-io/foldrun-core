// What a delivery was checked against at its door, as one fingerprint.
//
// A debounced burst is started later, from the flow as deployed then. If a
// deploy or a rotation in between changed what a delivery must pass at the
// door (the flow's token, a signature and its secret, `filter:`,
// `idempotency:`, how it is handed over, the stream it came from and its
// credentials, which hooks are start hooks, a delivery hook's definition,
// code or the secrets it may hold), the burst's delivery never passed the
// checks of the flow that would run it. The door stores this fingerprint
// with the burst; the scheduler computes it again at fire and drops a burst
// whose fingerprint differs (In/Out S3, 12 Dec 2026).
//
// What each check USED is recorded by the door itself, under its own name
// (`token`, `sign:NAME`, `hook:NAME`, `socket`), so no check's value can
// stand in for another's. The fingerprint is an HMAC under the install's
// key: a stored one cannot be used to test guesses at a secret.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configMatter } from "./matter.ts";
import { isHookName, pathState, resolveHooks, type HookDef } from "./hooks.ts";
import type { FlowInfo } from "./store.ts";
import { getSecret, vaultReadable } from "./secrets.ts";
import { doorSecrets } from "./triggers.ts";
import { installKey, webhookToken } from "./webhook.ts";
export { arrivalNow } from "./arrival.ts";

/** A hook's `on:` from its hook.md alone, or null: cheap, never its code.
 *  The project's hook of the name shadows the library's as the resolver has
 *  it: a project folder whose hook.md cannot be read answers null, never the
 *  library's copy. A name the resolver refuses answers null too. */
export function hookOnOf(workspaceRoot: string, libraryRoot: string, name: string): unknown {
  if (!isHookName(name)) return null;
  for (const root of [workspaceRoot, libraryRoot]) {
    const dir = path.join(root, "hooks", name);
    const at = pathState(dir);
    if (at === "absent") continue;
    if (at === "unreadable") throw new Error(`hooks/${name}: its folder could not be read`);
    try {
      return (configMatter(fs.readFileSync(path.join(dir, "hook.md"), "utf8")).data as Record<string, unknown> | undefined)?.on ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

type DoorHook = Pick<HookDef, "name" | "scope" | "on" | "timeoutSec" | "secrets" | "code">;
type DoorFlow = Pick<FlowInfo, "trigger" | "after" | "on" | "path" | "url" | "signature" | "signingSecret" | "filter" | "idempotency" | "delivery" | "socket">;

/** What each check at the door used, by check: `token`, `sign:NAME`,
 *  `hook:NAME`, `socket`. Values are only ever hashed under the install key. */
export type DoorUsed = Record<string, string | null>;

const CANONICAL_NODES = 10_000;
const CANONICAL_DEPTH = 32;
/** A text longer than this is compared by its hash: the walk's output stays
 *  small however a YAML alias repeats one long value. */
const CANONICAL_TEXT = 256;

/** A value as `filter:` compares it, in an encoding no two different
 *  values share: every leaf is its type letter and its text (a YAML date
 *  keeps its own type: an operator that wants a string refuses one), an
 *  array is ["a", …] and a map ["o", [key, value]…] with its keys in one
 *  order (an AND does not depend on it). With `sets`, an array's order is
 *  dropped too (repeats are kept) (a filter's allowed values, `in:`, `any:`);
 *  without, kept (a stream's protocols and messages). A shape too deep, too
 *  big or cyclic (YAML aliases) throws: no delivery passed it, and the
 *  caller reads that as a change. */
function canonical(v: unknown, sets: boolean, budget = CANONICAL_NODES): unknown {
  let nodes = 0;
  const seen = new Set<object>();
  // Hashed as UTF-16 code units (no lone surrogate folds into U+FFFD, the
  // matcher compares JS strings exactly), once per walk however often an
  // alias repeats it.
  const digests = new Map<string, string>();
  const text = (t: string) => {
    if (t.length <= CANONICAL_TEXT) return `=${t}`;
    let d = digests.get(t);
    if (!d) digests.set(t, (d = `#${crypto.createHash("sha256").update(Buffer.from(t, "utf16le")).digest("hex")}`));
    return d;
  };
  const walk = (x: unknown, depth: number): unknown => {
    if (++nodes > budget || depth > CANONICAL_DEPTH) throw new Error("filter too large to compare");
    if (x === null || x === undefined) return "z";
    if (x instanceof Date) return Number.isNaN(x.getTime()) ? "d:invalid" : `d:${x.toISOString().slice(0, 10)}`;
    if (typeof x === "string") return `s:${text(x)}`;
    // (-0 is 0 to the matcher's ===.)
    if (typeof x === "number") return `n:${x === 0 ? "0" : String(x)}`;
    if (typeof x === "boolean") return `b:${x}`;
    if (typeof x === "bigint") return `i:${text(String(x))}`;
    if (typeof x === "object") {
      if (seen.has(x)) throw new Error("filter refers to itself");
      seen.add(x);
      let out: unknown;
      if (Array.isArray(x)) {
        const items = x.map((e) => walk(e, depth + 1));
        // Repeats kept: the matcher counts a list's length against its limit.
        out = ["a", ...(sets ? items.map((e) => [JSON.stringify(e), e] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, e]) => e) : items)];
      } else {
        out = ["o", ...Object.keys(x).sort().map((k) => [text(k), walk((x as Record<string, unknown>)[k], depth + 1)])];
      }
      seen.delete(x);
      return out;
    }
    return `?:${typeof x}`;
  };
  return walk(v, 0);
}

/** The fingerprint of what a delivery to `flow` was checked against: the
 *  flow's own door settings, which of its hooks were start hooks, each
 *  delivery hook that ran (code included) and what each check used. */
export function deliveryRevision(flow: DoorFlow, startHooks: Iterable<string> = [], doorHooks: readonly DoorHook[] = [], used: DoorUsed = {}): string {
  let filter: unknown;
  let socket: unknown;
  try {
    filter = canonical(flow.filter, true);
    // The secret names are derived in the order headers name them: sorted,
    // so a reordered header is the same stream (protocols and send keep theirs).
    // Header names are one name whatever their case (refused twice in one
    // flow), so a change of case alone is the same stream.
    socket = canonical(
      flow.socket
        ? {
            ...flow.socket,
            headers: Object.fromEntries(Object.entries(flow.socket.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
            // The query in its order: the address is written in it (Codex).
            query: Object.entries(flow.socket.query ?? {}),
            secrets: [...flow.socket.secrets].sort(),
          }
        : null,
      false,
      // A stream's settings as accepted, whatever their size: the budget is
      // for a filter, which the matcher walks (Codex).
      Infinity,
    );
  } catch (err) {
    // Unreadable as a door: a fingerprint no delivery has.
    return `unsupported:${(err as Error).message}:${crypto.randomUUID()}`;
  }
  const shape = {
    // What a delivery must come from, by trigger: a chained flow's run and
    // outcome, a storage flow's prefix (they are checked before the gate).
    // Only the selectors its own trigger reads: a leftover one is no check.
    trigger: flow.trigger ?? null,
    after: flow.trigger === "flow" ? (flow.after ?? null) : null,
    on: flow.trigger === "flow" ? (flow.on ?? null) : null,
    path: flow.trigger === "storage" ? (flow.path ?? null) : null,
    // A watch's address: content fetched from another one is not its (Codex).
    url: flow.trigger === "watch" ? (flow.url ?? null) : null,
    // A webhook's own settings: elsewhere a leftover line does nothing.
    signature: flow.trigger === "webhook" ? (flow.signature ?? null) : null,
    // Read only when a signature is checked: a leftover name is no check.
    signingSecret: flow.trigger === "webhook" && flow.signature ? (flow.signingSecret ?? null) : null,
    filter,
    idempotency: flow.idempotency ?? null,
    delivery: flow.trigger === "webhook" ? (flow.delivery ?? null) : null,
    socket,
    start: [...new Set(startHooks)].sort(),
    door: doorHooks.map((h) => ({ name: h.name, scope: h.scope, on: h.on, timeoutSec: h.timeoutSec, secrets: h.secrets ?? null, code: h.code })),
    // [check, value or null] pairs: an unset value never reads as any value.
    used: Object.keys(used).sort().map((k) => [k, used[k] ?? null]),
  };
  return crypto.createHmac("sha256", installKey()).update("foldrun delivery revision v1\0").update(JSON.stringify(shape)).digest("hex").slice(0, 32);
}

/** The value a signing secret has now, under its check's name. */
export function signingUsed(tenant: string, workspace: string, flow: Pick<FlowInfo, "signature" | "signingSecret">): DoorUsed {
  return flow.signature && flow.signingSecret ? { [`sign:${flow.signingSecret}`]: getSecret(tenant, flow.signingSecret, workspace)?.value ?? null } : {};
}

/** What one delivery hook is handed now (its secrets, or why it may not
 *  have them: a site binding, a structured value), as the door asks. */
export function hookSecretsUsed(tenant: string, workspace: string, hook: Pick<HookDef, "name" | "secrets">): DoorUsed {
  return { [`hook:${hook.name}`]: JSON.stringify(doorSecrets(tenant, workspace, hook.secrets ?? [])) };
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
  flow: DoorFlow & Pick<FlowInfo, "hooks" | "name">,
): { revision: string } | { unreadable: string } {
  const named = flow.hooks ?? [];
  // A hook folder that fails to answer is a passing fault, never a changed door (Codex).
  let startOnes: Set<string>;
  try {
    startOnes = new Set(named.filter((n) => hookOnOf(workspaceRoot, libraryRoot, n) === "run.before"));
  } catch (err) {
    return { unreadable: (err as Error).message };
  }
  const doorNames = named.filter((n) => !startOnes.has(n));
  const r = doorNames.length ? resolveHooks({ workspaceRoot, libraryRoot, names: doorNames }) : { hooks: [], missing: [], errors: [] };
  if (r.errors.length) return { unreadable: r.errors.join("; ") };
  if (r.missing.length) return { revision: `missing:${r.missing.join(",")}` };
  // The vault, only when a check reads a secret from it: one that fails to
  // answer is a passing fault, never secrets removed (Codex).
  const needsVault = Boolean(flow.signature && flow.signingSecret) || r.hooks.some((h) => (h.secrets ?? []).length > 0);
  if (needsVault && (!vaultReadable(tenant) || !vaultReadable(tenant, workspace))) return { unreadable: "the vault could not be read" };
  const used: DoorUsed = { token: webhookToken(tenant, workspace, flow.name), ...signingUsed(tenant, workspace, flow) };
  for (const h of r.hooks) Object.assign(used, hookSecretsUsed(tenant, workspace, h));
  return { revision: deliveryRevision(flow, startOnes, r.hooks, used) };
}

/** What a chained or storage event for `flow` was (or would be now)
 *  checked against: its trigger, source and filter. No token, no hooks. */
export function selectorRevision(flow: DoorFlow): string {
  return deliveryRevision(flow);
}

/** What an email delivery to `flow` would be checked against now: its
 *  settings and the token its address carries. */
export function emailDeliveryRevisionNow(tenant: string, workspace: string, flow: DoorFlow & Pick<FlowInfo, "name">): string {
  return deliveryRevision(flow, [], [], { token: webhookToken(tenant, workspace, flow.name) });
}
