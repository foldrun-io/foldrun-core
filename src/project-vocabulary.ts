// Names a project can actually resolve. A caller supplies only the additional
// scopes it may read. Credentials never pass through filesystem discovery.
import fs from "node:fs";
import path from "node:path";
import type { Vocabulary } from "./completions.ts";
import { listHookDirs, readHookDef } from "./hooks.ts";
import { buildApiTools } from "./api-tools.ts";
import { attachGraphql } from "./graphql-tools.ts";
import { attachOperations } from "./openapi.ts";
import { parseScripts } from "./script-tools.ts";
import { SUBAGENT_IMPORT_DIRS } from "./kinds.ts";
import { linkableDocs } from "./linkable.ts";
import { readBundle } from "./okf.ts";
import { modelMayStart } from "./skill-fields.ts";
import { discoverSkills } from "./runner.ts";
import { isSafeName, projectAgentNames, projectFlowFiles, parseFlow, readToolDir, type ToolDef } from "./store.ts";

const sorted = (names: Iterable<string>) => [...new Set(names)].sort();

function scripts(base: string, prefix: string): string[] {
  const dir = path.join(base, "scripts");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String).flatMap((rel) => {
    try {
      return fs.statSync(path.join(dir, rel)).isFile() ? [prefix + rel.split(path.sep).join("/")] : [];
    } catch {
      return []; // A broken link or a file removed during the listing.
    }
  });
}

// Nearest definition wins, including a skill reserved for human invocation.
function skillPolicies(roots: string[]) {
  const policies = new Map<string, boolean>();
  for (const root of roots) {
    for (const skill of discoverSkills(root)) {
      if (!policies.has(skill.name)) policies.set(skill.name, modelMayStart(skill.invoke ?? "both"));
    }
  }
  return policies;
}

function importedAgents(dir: string): string[] {
  return SUBAGENT_IMPORT_DIRS.flatMap((rel) => {
    try {
      return fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
        .filter((f) => f.isFile() && f.name.endsWith(".md")).map((f) => f.name.slice(0, -3));
    } catch {
      return [];
    }
  });
}

// Register the same HTTP operations as a run, using only local definitions
// and an already cached OpenAPI document. No credentials or calls are needed.
function hookMatchers(def: ToolDef, root: string, tenant?: string): string[] {
  if (def.kind === "mcp") return [`mcp__${def.name}__*`];
  const matcher = (server: string, name: string) => name.includes("__") ? `mcp__${server}__${name}` : name;
  if (def.kind === "script") return parseScripts([def.spec]).map((s) => matcher("foldrun_scripts", s.name));
  const remote = /^https?:\/\//i.test(def.spec.openapi ?? "");
  const specs = remote && !tenant ? [def.spec] : attachOperations([def.spec], tenant ?? "", root).specs;
  const api = buildApiTools("", attachGraphql(specs).specs, undefined, { env: {}, missing: [] });
  try {
    return api.toolNames.map((name) => matcher("foldrun_apis", name.slice("mcp__foldrun_apis__".length)));
  } finally {
    api.close();
  }
}

export function projectVocabulary(dir: string, opts: {
  tenant?: string; // scope of cached remote OpenAPI documents
  libraryDir?: string;
  galleryDir?: string | null;
  includeHumanOnlySkills?: boolean; // Older API versions listed every discovered skill.
  storageFiles?: { path: string }[];
  secrets?: string[];
} = {}): Vocabulary {
  const agents = projectAgentNames(dir);
  const roots = opts.libraryDir ? [dir, opts.libraryDir] : [dir];
  const agentDirs = agents.map((a) => path.join(dir, "agents", a));
  const sharedSkills = skillPolicies(opts.galleryDir ? [...roots, opts.galleryDir] : roots);
  const agentLocal = agents.flatMap((agent) => {
    const base = path.join(dir, "agents", agent);
    const skills = Array.from(skillPolicies([base]), ([name, modelMayStart]) => ({ name, modelMayStart }));
    const localScripts = sorted(scripts(base, "scripts/"));
    return skills.length || localScripts.length ? [{ agent, skills, scripts: localScripts }] : [];
  });
  const hooks = new Map<string, NonNullable<Vocabulary["hooks"]>[number]>();
  const seen = new Set<string>();
  for (const base of roots) {
    for (const folder of listHookDirs(path.join(base, "hooks"))) {
      const name = path.basename(folder);
      if (seen.has(name)) continue;
      seen.add(name);
      const def = readHookDef(folder, base === dir ? "workspace" : "account");
      if (!("error" in def)) hooks.set(name, { name, on: def.on });
    }
  }
  const tools = {
    ...(opts.galleryDir && readToolDir(path.join(opts.galleryDir, "tools"), "account")),
    ...(opts.libraryDir && readToolDir(path.join(opts.libraryDir, "tools"), "account")),
    ...readToolDir(path.join(dir, "tools")),
  };
  return {
    agents: sorted([...agents, ...importedAgents(dir)].filter(isSafeName)),
    flows: projectFlowFiles(dir).flatMap((file) => {
      let raw: string;
      try {
        raw = fs.readFileSync(path.join(dir, "flows", file), "utf8");
      } catch {
        return []; // A single inaccessible or deleted flow cannot hide the other names.
      }
      const { name } = parseFlow(file, raw);
      return typeof name === "string" && name.trim() ? [name] : [];
    }),
    tools: sorted(Object.keys(tools)),
    hookTools: sorted(Object.values(tools).flatMap((def) => hookMatchers(def, dir, opts.tenant))),
    skills: sorted([...sharedSkills].flatMap(([name, allowed]) => allowed || opts.includeHumanOnlySkills ? [name] : [])),
    agentLocal,
    hooks: sorted(hooks.keys()).map((n) => hooks.get(n)!),
    scripts: sorted([...scripts(dir, "workspace/scripts/"), ...(opts.libraryDir ? scripts(opts.libraryDir, "account/scripts/") : [])]),
    types: sorted([...roots, ...agentDirs].flatMap((base) => ["knowledge", "memory"].flatMap((kind) =>
      readBundle(path.join(base, kind)).map((d) => d.type).filter(Boolean)))),
    docs: linkableDocs(dir, opts.storageFiles),
    secrets: sorted(opts.secrets ?? []),
    models: [],
  };
}
