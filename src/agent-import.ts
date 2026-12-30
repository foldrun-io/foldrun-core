// Bring an agent you already have into another workspace of the same account.
//
// A new workspace starts blank (blankWorkspaceFiles), and the agents worth
// having in it are usually ones already written and tuned elsewhere — a
// researcher from one desk, a reviewer from another. Copying them by hand
// meant opening each file, and missing the skill files that live in
// the agent's own folder. This copies the folder: what the agent IS, never
// what it has accumulated.
//
// Copied: agents/<name>/agent.md and everything authored beside it — its own
// skills/, knowledge/. Not copied: memory/ (what it learned in the
// other workspace's runs), outputs/, state/, the step's workspace link, and
// the SDK's .claude session files. A fresh copy starts with no lessons that
// were about somebody else's desk.

import fs from "node:fs";
import { entriesNoFollow } from "./paths.ts";
import path from "node:path";
import { scanFiles } from "./scan.ts";
import { configMatter } from "./matter.ts";
import { assertSafeName, workspaceDir } from "./places.ts";
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  workspaceEdit,
  writeSourceFiles,
  workspaceTools,
  listWorkspaces,
} from "./store.ts";
import { isSkillAsset } from "./deploy-file.ts";
import { readPlain } from "./safe-open.ts";
import { libraryDir, libraryTools } from "./library.ts";
import { isRuntimeTool, toolEntryName } from "./tool-names.ts";
import { discoverSkills } from "./runner.ts";
import { listSecrets } from "./secrets.ts";
import { platform } from "./platform.ts";

export interface AgentImportResult {
  /** The name the agent has in the target workspace. */
  name: string;
  /** Workspace-relative paths written. */
  files: string[];
  /** What the copy refers to that the target workspace does not have. The
   *  import still happens: a missing secret is set in a minute, and refusing
   *  would make the person copy the file by hand instead. */
  warnings: string[];
}

/** An error the API layer turns into a status rather than a 500. */
export class AgentImportError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Accumulated or generated, not authored — never carried to another workspace. */
const NOT_COPIED = /^agents\/[^/]+\/(scripts|memory|outputs|state|workspace|\.claude)(\/|$)|^agents\/[^/]+\/\.claude\.json$/;

/** The files `importAgent` would copy, without writing anything. */
export function agentSourceFiles(tenant: string, from: string, agent: string): string[] {
  const prefix = `agents/${agent}/`;
  return listWorkspaceFiles(tenant, from, { skillAssets: true }).filter((p) => p.startsWith(prefix) && !NOT_COPIED.test(p));
}

const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => toolEntryName(x)).filter(Boolean) : typeof v === "string" && v.trim() ? [v.trim()] : [];

export function importAgent(
  tenant: string,
  from: string,
  agent: string,
  to: string,
  opts: { as?: string; by?: string } = {},
): AgentImportResult {
  assertSafeName(from, "workspace");
  assertSafeName(to, "workspace");
  assertSafeName(agent, "agent");
  const name = opts.as?.trim() || agent;
  assertSafeName(name, "agent");
  const known = new Set(listWorkspaces(tenant).map((w) => w.name));
  if (!known.has(from)) throw new AgentImportError(`no project called "${from}" in this organization`, 404);
  if (!known.has(to)) throw new AgentImportError(`no project called "${to}" in this organization`, 404);
  if (from === to && name === agent) {
    throw new AgentImportError(`${agent} is already in ${to} — give the copy another name with "as"`, 409);
  }

  const files = agentSourceFiles(tenant, from, agent);
  if (!files.includes(`agents/${agent}/agent.md`)) {
    throw new AgentImportError(`no agent called "${agent}" in ${from}`, 404);
  }
  if (fs.existsSync(path.join(workspaceDir(tenant, to), "agents", name))) {
    throw new AgentImportError(
      `${to} already has an agent called "${name}" — import it under another name with "as"`,
      409,
    );
  }

  const privateScripts = path.join(workspaceDir(tenant, from), "agents", agent, "scripts");
  if (fs.lstatSync(privateScripts, { throwIfNoEntry: false })?.isDirectory() && entriesNoFollow(privateScripts).some(rel => path.basename(rel) !== ".gitkeep" && fs.lstatSync(path.join(privateScripts, rel)).isFile())) {
    throw new AgentImportError(`agents/${agent}/scripts/ is retired. Move its helpers into folder tools or skills before importing this agent.`, 409);
  }
  const header = `agents/${agent}/agent.md`;
  const source = readWorkspaceFile(tenant, from, header);
  const retired = scanFiles([{ path: header, content: source }], { only: ["tool/scripts-field"] })
    .filter(f => f.rule === "tool/scripts-field");
  if (retired.length) throw new AgentImportError(retired.map(f => f.message).join("\n"), 409);

  const changes: ReturnType<typeof workspaceEdit>["file"][] = [];
  const message = `import agents/${agent} from ${from}${name !== agent ? ` as ${name}` : ""}`;
  let front: Record<string, unknown> = {};
  const root = workspaceDir(tenant, from);
  for (const src of files) {
    let content = src === header ? source : isSkillAsset(src) ? readPlain(path.join(root, src), { root }) : readWorkspaceFile(tenant, from, src);
    const rel = src.slice(`agents/${agent}/`.length);
    if (rel === "agent.md" && typeof content === "string") {
      front = configMatter(content).data as Record<string, unknown>;
      // The folder is the name flows address; a `name:` that disagrees with
      // it is the first thing check would complain about.
      if (name !== agent) content = content.replace(/^(---\r?\n(?:[\s\S]*?\r?\n)?)name:[^\n]*$/m, `$1name: ${name}`);
    }
    const dest = `agents/${name}/${rel}`;
    changes.push(workspaceEdit(tenant, to, dest, content).file);
  }

  writeSourceFiles(tenant, to, workspaceDir(tenant, to), changes, { by: opts.by, message });
  return { name, files: changes.map(f => f.path), warnings: missingFor(tenant, to, name, front) };
}

/** What the imported agent names that the target workspace cannot provide. */
function missingFor(tenant: string, to: string, name: string, front: Record<string, unknown>): string[] {
  const out: string[] = [];
  const ws = workspaceDir(tenant, to);

  const tools = { ...libraryTools(tenant), ...workspaceTools(tenant, to) };
  const noTool = list(front.tools).filter((t) => !isRuntimeTool(t) && !tools[t]);
  if (noTool.length) out.push(`tools not in ${to} or the organization library: ${noTool.join(", ")} — import or add them under tools/`);

  const skills = new Set<string>();
  for (const [base, sub] of [
    [path.join(ws, "agents", name), "skills"],
    [ws, "skills"],
    [libraryDir(tenant), "skills"],
    // The platform's gallery skills are in every account.
    ...(platform.galleryDir() ? [[platform.galleryDir()!, "skills"] as const] : []),
  ] as const) {
    for (const s of discoverSkills(base, sub)) skills.add(s.name);
  }
  const noSkill = list(front.skills).filter((s) => !skills.has(s));
  if (noSkill.length) out.push(`skills not in ${to} or the organization library: ${noSkill.join(", ")}`);

  let have: Set<string>;
  try {
    have = new Set(listSecrets(tenant, to).map((s) => s.name));
  } catch {
    have = new Set();
  }
  const noSecret = list(front.secrets).filter((s) => !have.has(s));
  if (noSecret.length) out.push(`secrets not set for ${to}: ${noSecret.join(", ")} — add them with \`foldrun secrets set\` or Project Settings → Secrets`);

  return out;
}
