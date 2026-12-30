import { withFlowRenameLocks } from "./flow-moves.ts";
import { recoverDeploy, deployPending, pendingFlowRename } from "./deploy-journal.ts";
import { accountDir, workspaceDir } from "./places.ts";
import { isSafeName } from "./tool-names.ts";
import path from "node:path";
import { createHash } from "node:crypto";
import { dataRoot } from "./paths.ts";
import { records } from "./records.ts";
import { withFileLock } from "./storage.ts";

import { processState } from "./process-state.ts";

const state = processState("source-lock", () => ({ checkWrite: undefined as ((tenant: string, scope: string) => Promise<void>) | undefined }));

export function setSourceWriteGuard(guard: (tenant: string, scope: string) => Promise<void>) {
  state.checkWrite = guard;
}

/** The dashboard and folder uploads serialize read/check/write on the same shelf. */
export async function withSourceLock<T>(tenant: string, scope: string, run: () => Promise<T>, opts: { ownershipChange?: boolean } = {}): Promise<T> {
  const key = JSON.stringify(["source", tenant, scope]);
  const port = records();
  const recoverAccount = Symbol();
  const guarded = async () => {
    if (scope !== "@library" && deployPending(accountDir(tenant))) throw recoverAccount;
    if (!opts.ownershipChange) await state.checkWrite?.(tenant, scope);
    if (scope === "@library") recoverDeploy(accountDir(tenant));
    else if (isSafeName(scope)) recoverDeploy(workspaceDir(tenant, scope));
    return run();
  };
  for (;;) {
    try {
      const enter = () => port ? port.lock(key, guarded) :
        withFileLock(path.join(dataRoot(), tenant, ".locks", createHash("sha256").update(key).digest("hex")), guarded);
      if (isSafeName(scope) && pendingFlowRename(workspaceDir(tenant, scope))) return await withFlowRenameLocks(tenant, scope, enter);
      return await enter();
    } catch (err) {
      if (err !== recoverAccount) throw err;
      await withSourceLock(tenant, "@library", async () => {}, { ownershipChange: true });
    }
  }
}

/** Common read doors ask only when an intent is visible. The writer may
 * still own the lock, or the lock may be free after a process crash. */
export async function recoverSourceIfNeeded(tenant: string, scope: string) {
  if (scope !== "@library" && !isSafeName(scope)) return;
  const dir = scope === "@library" ? accountDir(tenant) : workspaceDir(tenant, scope);
  if (deployPending(dir) || deployPending(accountDir(tenant))) await withSourceLock(tenant, scope, async () => {}, { ownershipChange: true });
}
