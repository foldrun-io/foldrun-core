import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pendingFlowRename } from "./deploy-journal.ts";
import { recoverSourceIfNeeded } from "./source-lock.ts";
import { workspaceDir } from "./places.ts";
import { withFileLock } from "./storage.ts";
import { deliveryLock, held } from "./flow-moves.ts";

export { applyFlowMoves, checkFlowMoves, destinationBusy, withFlowRenameLocks, withRenameFence, withSchedulerFence, type FlowMove } from "./flow-moves.ts";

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
