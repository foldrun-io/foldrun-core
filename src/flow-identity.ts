// A callback issued before a rename carries its original identity forever.
// Reserve a fresh identity for a future flow created under the vacated name.
import path from "node:path";
import { workspaceDir } from "./places.ts";
import { isSafeName } from "./tool-names.ts";
import { singleWorkspace } from "./paths.ts";
import { readPlain } from "./safe-open.ts";

export const identitiesFile = ".foldrun/flow-identities.json";
export function hasIdentityScope(tenant: string, workspace: string) {
  return !!singleWorkspace() || (isSafeName(tenant) && isSafeName(workspace));
}

export function flowIdentities(tenant: string, workspace: string): Map<string, string> {
  if (!hasIdentityScope(tenant, workspace)) return new Map();
  const root = workspaceDir(tenant, workspace);
  try {
    return new Map(JSON.parse(readPlain(path.join(root, identitiesFile), { root, noParentLinks: true }).toString()));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw err;
  }
}

export function callbackIdentity(tenant: string, workspace: string, flow: string) {
  return flowIdentities(tenant, workspace).get(flow) ?? flow;
}

export function callbackFlow(tenant: string, workspace: string, identity: string) {
  const ids = flowIdentities(tenant, workspace);
  for (const [flow, stable] of ids) if (stable === identity) return flow;
  return ids.has(identity) || identity.startsWith("@renamed/") ? null : identity;
}

type RecordedFlow = { flow: string; flowIdentity?: string; policyFlow?: string; policyFlowIdentity?: string };

/** Resolve live policy without changing the name shown in the run history. */
export function recordedFlowName(tenant: string, workspace: string, run: RecordedFlow, policy = false) {
  const id = policy && run.policyFlow ? (run.policyFlowIdentity ?? run.policyFlow) : (run.flowIdentity ?? run.flow);
  return callbackFlow(tenant, workspace, id);
}

export function runFlowIdentities(tenant: string, workspace: string, flow: string, policyFlow?: string) {
  const ids = flowIdentities(tenant, workspace);
  const flowIdentity = ids.get(flow);
  const policyFlowIdentity = policyFlow && ids.get(policyFlow);
  return {
    ...(flowIdentity && flowIdentity !== flow ? { flowIdentity } : {}),
    ...(policyFlowIdentity && policyFlowIdentity !== policyFlow ? { policyFlowIdentity } : {}),
  };
}
