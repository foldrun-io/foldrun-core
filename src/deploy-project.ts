// A deploy with the project's deploy.before and deploy.after hooks around
// the write (platform-hooks.ts): what every door that replaces a project's
// files calls — `foldrun deploy` here and over the API, a project replaced
// through the API, a restore. deployWorkspace (deploy.ts) stays the write
// alone, synchronous, for callers that hold a lock across it.
//
// deploy.before is asked about the plan before anything is written, with
// the hooks of the copy live now; the write then goes ahead only if the
// plan is still what the hooks were asked about (expectChanges), checked in
// the same synchronous call that writes. deploy.after watches the new copy.

import fs from "node:fs";
import { deployWorkspace, planDeploy, type DeployOptions, type DeployResult } from "./deploy.ts";
import { askDeployAfter, askDeployBefore, deployInput, type DeployHookInput, type PlatformHookResult } from "./platform-hooks.ts";
import { workspaceDir } from "./places.ts";
import { type DeployFile } from "./store.ts";

export interface DeployHooksSaid {
  /** Lines a deployer reads: what deploy.before and deploy.after said. */
  hooks: string[];
  /** deploy.before refused (or failed, held closed): nothing was written. */
  refusedBy?: { hook: string; reason: string; failed: boolean; team?: boolean };
}

/** One hook result as a line the deployer reads. */
export function deployHookLine(r: PlatformHookResult, on: "deploy.before" | "deploy.after"): string | null {
  if (r.did === "note") return `hook ${r.hook} (${on}): ${r.text}`;
  if (r.did === "refuse") return `hook ${r.hook} refused the deploy: ${r.text}`;
  if (r.did === "error") return `hook ${r.hook} failed on ${on}: ${r.text}`;
  return null;
}

/** The deployer's sentence for a refusal. */
export function deployRefusalMessage(r: NonNullable<DeployHooksSaid["refusedBy"]>): string {
  // Refused by the deploy itself, not a hook (a project hook named like a team hook).
  if (!r.failed && !r.hook) return `${r.reason} — nothing was deployed`;
  // The team's own hooks or list: nothing in the project's deploy mends them.
  if (r.failed && !r.hook && /\bthe (?:organization|team|account)'s\b/.test(r.reason)) return `the deploy.before hooks could not be read (${r.reason}), so nothing was deployed — mend it in the organization's library or the organization's AGENTS.md`;
  if (r.failed && !r.hook) return `the deploy.before hooks could not be read (${r.reason}), so nothing was deployed — mend it by deploying a change to hooks/ (or AGENTS.md), or in the editor`;
  if (r.failed && r.team) return `the organization's deploy.before hook ${r.hook} failed (${r.reason}), so nothing was deployed — mend it in the organization's library (library/hooks/${r.hook}/)`;
  return r.failed
    ? `the deploy.before hook ${r.hook} failed (${r.reason}), so nothing was deployed — mend it by deploying a change to hooks/${r.hook}/ (or AGENTS.md), or in the editor`
    : `hook ${r.hook} refused this deploy: ${r.reason} — nothing was deployed`;
}

/**
 * Ask deploy.before about a change, before anything is written. `changed`
 * is the whole plan; the hook reads it capped (deployInput).
 */
export async function askBeforeDeploy(
  tenant: string,
  workspace: string,
  who: { door: DeployHookInput["door"]; by: DeployHookInput["by"]; commit?: string | null },
  plan: { added: string[]; updated: string[]; removed: string[] },
): Promise<{ input: DeployHookInput } & DeployHooksSaid> {
  const input = deployInput({
    account: tenant,
    project: workspace,
    door: who.door,
    by: who.by,
    commit: who.commit ?? null,
    isNew: !fs.existsSync(workspaceDir(tenant, workspace)),
    added: plan.added,
    updated: plan.updated,
    removed: plan.removed,
  });
  const v = await askDeployBefore(tenant, workspace, input, [...plan.added, ...plan.updated, ...plan.removed], plan.removed);
  const hooks = [...v.notes, ...v.results.map((r) => deployHookLine(r, "deploy.before")).filter((x): x is string => !!x)];
  return { input, hooks, ...(v.allow ? {} : { refusedBy: { hook: v.refuse?.hook ?? "", reason: v.refuse?.reason ?? "", failed: v.refuse?.failed === true, ...(v.teamHook ? { team: true } : {}) } }) };
}

/** deploy.after, once the deploy is live. Never throws. */
export async function askAfterDeploy(tenant: string, workspace: string, input: DeployHookInput): Promise<string[]> {
  return (await askDeployAfter(tenant, workspace, input)).map((r) => deployHookLine(r, "deploy.after")).filter((x): x is string => !!x);
}

/**
 * deployWorkspace with the project's deploy hooks around it. A refusal is
 * a normal outcome, as a failed check is: `applied: false` with `refusedBy`.
 */
export async function deployProject(
  tenant: string,
  workspace: string,
  files: DeployFile[],
  opts: DeployOptions & { door?: DeployHookInput["door"]; who?: DeployHookInput["by"] } = {},
): Promise<DeployResult & DeployHooksSaid> {
  const plan = planDeploy(tenant, workspace, files, opts);
  // What the checks would refuse anyway asks no hook, and is answered from
  // this plan: handing it to deployWorkspace would plan again, and a run
  // that finished in between would let that second plan go live with no
  // hook asked (Codex r2, 13 Dec 2026).
  if (plan.issues.length > 0 || (plan.blockedBy.length > 0 && !opts.force)) return { ...plan, applied: false, commit: null, preserved: 0, hooks: [] };
  const by = opts.who ?? { name: opts.by ?? "deploy", role: null, person: false };
  const asked = await askBeforeDeploy(tenant, workspace, { door: opts.door ?? "deploy", by, commit: opts.commit ?? null }, plan);
  if (asked.refusedBy) return { ...plan, applied: false, commit: null, preserved: 0, hooks: asked.hooks, refusedBy: asked.refusedBy };
  const result = deployWorkspace(tenant, workspace, files, { ...opts, expectChanges: { added: plan.added, updated: plan.updated, removed: plan.removed } });
  if (!result.applied) return { ...result, hooks: asked.hooks };
  return { ...result, hooks: [...asked.hooks, ...(await askAfterDeploy(tenant, workspace, asked.input))] };
}
