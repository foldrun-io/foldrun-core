import fs from "node:fs";
import path from "node:path";
import { workspaceDir } from "./places.ts";
import { docRows, docStore, quietly } from "./workspace-docs.ts";

// Which commit a workspace is running.
//
// Outside the workspace directory on purpose: saveWorkspace replaces that
// directory wholesale, so a marker written inside it would be deleted by the
// very deploy it describes. It also is not a workspace file — nobody should
// see it in the file tree or be able to edit it.
const commitFile = (tenant: string, workspace: string) =>
  path.join(workspaceDir(tenant, workspace), "..", `.${workspace}.deployed`);

export function writeDeployedCommit(tenant: string, workspace: string, commit: string) {
  const store = docStore(tenant, workspace);
  if (store) return store.put(tenant, workspace, "deployed", "commit", { commit, at: new Date().toISOString() });
  const f = commitFile(tenant, workspace);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${JSON.stringify({ commit, at: new Date().toISOString() })}\n`);
}

export function deployedCommit(
  tenant: string,
  workspace: string,
): { commit: string; at: string } | null {
  let onFile: { commit: string; at: string } | null = null;
  try {
    onFile = JSON.parse(fs.readFileSync(commitFile(tenant, workspace), "utf8"));
  } catch {
    /* none */
  }
  const row = (quietly(() => docRows(tenant, workspace)?.get(tenant, workspace, "deployed", "commit"), undefined) as { commit: string; at: string } | undefined) ?? null;
  // Written either way over time: the later deploy is the one running.
  if (row && onFile) return String(row.at) >= String(onFile.at) ? row : onFile;
  return row ?? onFile;
}
