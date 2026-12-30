// The deploy intent stages the notification before publishing its revision.
// A consumer checks the operation receipt under the source lock before sending.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { dataRoot } from "./paths.ts";
import { assertSafeName } from "./places.ts";
import { records } from "./records.ts";
import type { DeployHookInput } from "./platform-hooks.ts";
import { resolveRunHooks } from "./start-hooks.ts";

export const DEPLOY_EVENTS = "deploy-events";
export interface DeployNotice {
  actor: string;
  input: DeployHookInput;
  detail: Record<string, unknown>;
  policy: { action: "a2a.agent_widened" | "a2a.risk_accepted"; subject: string; detail: Record<string, unknown> }[];
}
export interface DeployEvent extends DeployNotice {
  id: string;
  createdAt?: number;
  unchanged?: boolean;
  hooks: { name: string; code: string; timeoutSec: number }[];
  lines: string[];
  completed: string[];
}
function directory(tenant: string, workspace: string) {
  assertSafeName(tenant, "tenant");
  assertSafeName(workspace, "project");
  return path.join(dataRoot(), tenant, ".history", workspace, ".deploy-events");
}
export function deployEvents(tenant: string, workspace: string): DeployEvent[] {
  const docs = records(tenant, workspace)?.docs;
  if (docs) return docs.list(tenant, workspace, DEPLOY_EVENTS).map(r => r.data as DeployEvent);
  const dir = directory(tenant, workspace);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith(".json")).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
}
export function saveDeployEvent(tenant: string, workspace: string, event: DeployEvent, done = false) {
  const docs = records(tenant, workspace)?.docs;
  if (docs) {
    if (done) docs.drop(tenant, workspace, DEPLOY_EVENTS, event.id);
    else docs.put(tenant, workspace, DEPLOY_EVENTS, event.id, event);
    return;
  }
  assertSafeName(event.id, "deploy operation");
  const dir = directory(tenant, workspace);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, event.id + ".json");
  if (done) fs.rmSync(file, { force: true });
  else {
    const tmp = path.join(dir, randomUUID() + ".tmp");
    try {
      fs.writeFileSync(tmp, JSON.stringify(event), { flag: "wx", flush: true, mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  for (const folder of [dir, path.dirname(dir)]) {
    const fd = fs.openSync(/*turbopackIgnore: true*/ folder, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}
export function stageDeployEvent(tenant: string, workspace: string, id: string, notice: DeployNotice, unchanged = false) {
  if (deployEvents(tenant, workspace).some(e => e.id === id)) return;
  // What platformHooksFor answers where no flow or agent is named. Asked here
  // without it: platform-hooks.ts needs store.ts, which publishes through this.
  let hooks: ReturnType<typeof resolveRunHooks>["hooks"] = [];
  try { hooks = resolveRunHooks({ tenant, workspace, on: "deploy.after" }).hooks; } catch { /* unreadable hooks: none are staged, as before */ }
  saveDeployEvent(tenant, workspace, { ...notice, id, createdAt: Date.now(), unchanged, completed: [], lines: [],
    hooks: hooks.map(({ name, code, timeoutSec }) => ({ name, code, timeoutSec })) });
}
