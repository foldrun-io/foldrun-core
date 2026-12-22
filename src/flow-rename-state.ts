import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { dataRoot } from "./paths.ts";
import { readPlain } from "./safe-open.ts";
import { pendingFlowRename } from "./deploy-journal.ts";
import { recoverSourceIfNeeded } from "./source-lock.ts";
import { workspaceDir } from "./store.ts";
import { records } from "./records.ts";
import { withFileLock } from "./storage.ts";
import { processState } from "./process-state.ts";

export type FlowMove = { from: string; to: string; oldDigest: string; newDigest: string };
const held = processState("flow-rename-fences", () => new AsyncLocalStorage<Map<string, { active: boolean }>>());
const schedulerLock = () => path.join(dataRoot(), ".deploy-journals", "scheduler.lock");
const deliveryLock = (tenant: string, workspace: string) =>
  path.join(
    dataRoot(),
    ".deploy-journals",
    "deliveries",
    createHash("sha256")
      .update(JSON.stringify([tenant, workspace]))
      .digest("hex") + ".lock",
  );

async function waitForFence<T>(file: string, fn: () => Promise<T>) {
  if (held.getStore()?.get(file)?.active) return fn();
  return withFileLock(file, async () => {
    const scope = { active: true };
    try {
      return await held.run(new Map(held.getStore()).set(file, scope), fn);
    } finally {
      scope.active = false;
    }
  });
}

export const withSchedulerFence = <T>(fn: () => Promise<T>) => waitForFence(schedulerLock(), fn);
// Deliveries can run concurrently. A writer closes admission, then drains
// the tickets created before it arrived. File locks renew live tickets and
// reclaim those left by a dead process.
function readers(file: string) {
  try {
    return fs.readdirSync(file + ".readers");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export async function withDeliveryFence<T>(tenant: string, workspace: string, fn: () => Promise<T>): Promise<T> {
  const file = deliveryLock(tenant, workspace);
  const readScope = file + ".readers";
  if (held.getStore()?.get(file)?.active || held.getStore()?.get(readScope)?.active) return fn();
  const ticket = path.join(file + ".readers", randomUUID());
  const retry = Symbol();
  const recover = Symbol();
  const dir = workspaceDir(tenant, workspace);
  for (;;) {
    if (fs.existsSync(file)) await withFileLock(file, async () => {});
    const result = await withFileLock(ticket, async () => {
      if (fs.existsSync(file)) return retry;
      if (pendingFlowRename(dir)) return recover;
      const scope = { active: true };
      try {
        return await held.run(new Map(held.getStore()).set(readScope, scope), fn);
      } finally {
        scope.active = false;
      }
    });
    if (result === recover) await recoverSourceIfNeeded(tenant, workspace);
    else if (result !== retry) return result as T;
  }
}

export function withFlowRenameLocks<T>(tenant: string, workspace: string, fn: () => Promise<T>) {
  const file = deliveryLock(tenant, workspace);
  return withSchedulerFence(() =>
    waitForFence(file, async () => {
      for (const ticket of readers(file)) await withFileLock(path.join(file + ".readers", ticket), async () => {});
      return fn();
    }),
  );
}

// Synchronous source writers cannot wait for a tick on this event loop.
function tryFence<T>(file: string, fn: () => T): T {
  if (held.getStore()?.get(file)?.active) return fn();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    throw Object.assign(new Error("Trigger state is busy. Retry the flow rename."), { status: 503 });
  }
  const scope = { active: true };
  try {
    return held.run(new Map(held.getStore()).set(file, scope), fn);
  } finally {
    scope.active = false;
    fs.closeSync(fd);
    fs.unlinkSync(file);
  }
}
export function withRenameFence<T>(tenant: string, workspace: string, fn: () => T) {
  const file = deliveryLock(tenant, workspace);
  if (held.getStore()?.get(file)?.active && held.getStore()?.get(schedulerLock())?.active) return fn();
  return tryFence(schedulerLock(), () =>
    tryFence(file, () => {
      if (readers(file).length)
        throw Object.assign(new Error("A trigger delivery is in progress. Retry the flow rename."), { status: 503 });
      return fn();
    }),
  );
}

function read(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readPlain(file, { root: dataRoot(), noParentLinks: true }).toString());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function moveFileKeys(tenant: string, workspace: string, moves: Pick<FlowMove, "from" | "to">[], apply: boolean) {
  for (const file of ["schedule.json", "triggers.json"]) {
    const full = path.join(/*turbopackIgnore: true*/ dataRoot(), file);
    const doc = read(full);
    if (!doc) continue;
    let changed = false;
    for (const group of Object.values(doc)) {
      if (!group || typeof group !== "object" || Array.isArray(group)) continue;
      const entries = group as Record<string, unknown>;
      for (const { from, to } of moves) {
        const before = [tenant, workspace, from].join("/");
        const after = [tenant, workspace, to].join("/");
        for (const key of Object.keys(entries)) {
          if (!apply && (key === after || key.startsWith(after + "@"))) throw destinationBusy(to);
          if (apply && (key === before || key.startsWith(before + "@"))) {
            entries[after + key.slice(before.length)] = entries[key];
            delete entries[key];
            changed = true;
          }
        }
      }
    }
    if (changed) {
      const tmp = full + "." + randomUUID();
      fs.writeFileSync(tmp, JSON.stringify(doc), { flush: true, mode: 0o600 });
      fs.renameSync(tmp, full);
    }
    if (apply) {
      const fd = fs.openSync(dataRoot(), "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
}
export function destinationBusy(flow: string) {
  return Object.assign(new Error("Flow already has state at destination: " + flow), { status: 409 });
}
export function checkFlowMoves(tenant: string, workspace: string, moves: Pick<FlowMove, "from" | "to">[]) {
  moveFileKeys(tenant, workspace, moves, false);
  const root = workspaceDir(tenant, workspace);
  const file = path.join(root, "hooks.json");
  const hooks = fs.existsSync(file) ? JSON.parse(readPlain(file, { root, noParentLinks: true }).toString()) : {};
  for (const { to } of moves) {
    if (
      Object.hasOwn(hooks, to) ||
      records()?.hasFlowCursor?.(tenant, workspace, to) ||
      records()?.docs?.get(tenant, workspace, "hook", to)
    )
      throw destinationBusy(to);
  }
}
export function applyFlowMoves(tenant: string, workspace: string, moves: FlowMove[], database: boolean) {
  if (database) {
    const port = records();
    if (!port?.moveFlowState) throw new Error("Database needed to recover the flow rename");
    port.moveFlowState(tenant, workspace, moves);
  }
  moveFileKeys(tenant, workspace, moves, true);
}
