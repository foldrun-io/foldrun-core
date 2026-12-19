import { recoverDeploy } from "./deploy-journal.ts";
import { workspaceDir, isSafeName } from "./store.ts";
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
export function withSourceLock<T>(tenant: string, scope: string, run: () => Promise<T>, opts: { ownershipChange?: boolean } = {}): Promise<T> {
  const key = JSON.stringify(["source", tenant, scope]);
  const port = records();
  const guarded = async () => {
    if (!opts.ownershipChange) await state.checkWrite?.(tenant, scope);
    if (isSafeName(scope)) recoverDeploy(workspaceDir(tenant, scope));
    return run();
  };
  return port ? port.lock(key, guarded) :
    withFileLock(path.join(dataRoot(), tenant, ".locks", createHash("sha256").update(key).digest("hex")), guarded);
}
