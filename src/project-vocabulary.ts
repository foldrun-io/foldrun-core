// Names a project can actually resolve. A caller supplies only the additional
// scopes it may read. Credentials never pass through filesystem discovery.
import fs from "node:fs";
import path from "node:path";
import type { Vocabulary } from "./completions.ts";
import { listHookDirs, readHookDef } from "./hooks.ts";
import { linkableDocs } from "./linkable.ts";
import { readBundle } from "./okf.ts";
import { discoverSkills } from "./runner.ts";
import { projectAgentNames, projectFlowFiles, parseFlow, readToolDir } from "./store.ts";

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

export function projectVocabulary(dir: string, opts: {
  libraryDir?: string;
  galleryDir?: string | null;
  storageFiles?: { path: string }[];
  secrets?: string[];
} = {}): Vocabulary {
  const agents = projectAgentNames(dir);
  const roots = opts.libraryDir ? [dir, opts.libraryDir] : [dir];
  const agentDirs = agents.map((a) => path.join(dir, "agents", a));
  const skillRoots = [...roots, ...agentDirs, ...(opts.galleryDir ? [opts.galleryDir] : [])];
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
  return {
    agents,
    flows: projectFlowFiles(dir).map((f) => parseFlow(f, fs.readFileSync(path.join(dir, "flows", f), "utf8")).name),
    tools: sorted(roots.flatMap((base) => Object.keys(readToolDir(path.join(base, "tools"), base === dir ? "workspace" : "account")))),
    skills: sorted(skillRoots.flatMap((base) => discoverSkills(base).map((s) => s.name))),
    hooks: sorted(hooks.keys()).map((n) => hooks.get(n)!),
    scripts: sorted([...scripts(dir, "workspace/scripts/"), ...(opts.libraryDir ? scripts(opts.libraryDir, "account/scripts/") : []),
      ...agentDirs.flatMap((a) => scripts(a, "scripts/"))]),
    types: sorted([...roots, ...agentDirs].flatMap((base) => ["knowledge", "memory"].flatMap((kind) =>
      readBundle(path.join(base, kind)).map((d) => d.type).filter(Boolean)))),
    docs: linkableDocs(dir, opts.storageFiles),
    secrets: sorted(opts.secrets ?? []),
    models: [],
  };
}
