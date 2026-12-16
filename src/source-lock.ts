import path from "node:path";
import { createHash } from "node:crypto";
import { dataRoot } from "./paths.ts";
import { records } from "./records.ts";
import { withFileLock } from "./storage.ts";

/** The dashboard and folder uploads serialize read/check/write on the same shelf. */
export function withSourceLock<T>(tenant: string, scope: string, run: () => Promise<T>): Promise<T> {
  const key = JSON.stringify(["source", tenant, scope]);
  const port = records();
  return port ? port.lock(key, run) :
    withFileLock(path.join(dataRoot(), tenant, ".locks", createHash("sha256").update(key).digest("hex")), run);
}
