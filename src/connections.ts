// What a project reaches OUT to, read from its files (owner, 6 Dec 2026: an
// In/Out door for every protocol). Four lists, each with the agents that
// name it and the file it is written in:
//
//   remotes     outside A2A agents (`remotes:`)
//   mcpServers  MCP servers (`mcpServers:` on an agent, a tool with transport mcp)
//   apis        APIs and services: HTTP (`apis:`, an HTTP tool), GraphQL,
//               gRPC, WebSocket tools
//   sites       the sites a `network:` adds (agent, project, account, tool)
//
// Read-only and safe to show to any member: names, hosts and paths only.
// Never a header, an env value, a query string, a credential in a URL or a
// secret's value — at most a secret's NAME, as the files already say it.

import { configMatter } from "./matter.ts";
import { grantedOwnToolNames } from "./tool-names.ts";
import type { ScanFile } from "./scan.ts";
import { parseApis, parseToolDef, type ApiSpec } from "./store.ts";
import { readRemotes } from "./a2a-remotes.ts";
import { readNetwork, toolSites } from "./network.ts";

export type ApiKind = "http" | "openapi" | "graphql" | "grpc" | "websocket";

export interface ConnectionRemote {
  name: string;
  card: string;
  origin: string;
  /** The vault secret's NAME it authenticates with, never its value. */
  secret?: string;
  agents: string[];
  file: string;
}

export interface ConnectionMcp {
  name: string;
  /** http: a URL shown by its origin alone; stdio: a program run in the sandbox. */
  transport: "http" | "stdio";
  /** The origin, or the program's file name (never its arguments or env). */
  target: string;
  /** It sends headers or env the files name: shown, never their values. */
  authenticated: boolean;
  /** Granted to these agents (an agent's own block, or a tool named in `tools:`). */
  agents: string[];
  file: string;
}

export interface ConnectionApi {
  name: string;
  kind: ApiKind;
  /** The base URL's origin: a path or query may hold a token. */
  target: string;
  methods: string[];
  authenticated: boolean;
  agents: string[];
  file: string;
}

export interface ConnectionSite {
  host: string;
  /** Where it is added: an agent's name, "project", "team" or "tool <name>". */
  from: string[];
}

export interface Connections {
  remotes: ConnectionRemote[];
  mcpServers: ConnectionMcp[];
  apis: ConnectionApi[];
  sites: ConnectionSite[];
}

const front = (content: string): Record<string, unknown> | null => {
  try {
    // configMatter: the job blocks (guardrail: network:) read as flat keys, as the runner reads them.
    const d = configMatter(content).data;
    return d && typeof d === "object" ? (d as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** A URL as shown: its origin (scheme, host, port) and nothing else — a
 *  path, query or userinfo may hold a token. A template whose host is a
 *  variable (`${FOLDRUN_API_URL}/x`) shows the variable's name alone; anything
 *  else that does not parse shows nothing. */
export function shownUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (!["http:", "https:", "ws:", "wss:", "grpc:", "grpcs:"].includes(u.protocol) || !u.host) return "";
    return `${u.protocol}//${u.host}`;
  } catch {
    const v = /^\$\{([A-Z][A-Z0-9_]*)\}/.exec(raw.trim());
    return v ? `\${${v[1]}}` : "";
  }
}

/** A stdio server's program, shown by its file name: the first word that is
 *  not an `ENV=value` assignment, and only when it reads as a program name. */
export function shownProgram(command: string): string {
  // Quoting, escapes or expansions make the words unreliable: one may be part of a value.
  if (/["'`\\$]/.test(command)) return "program";
  const word = command.trim().split(/\s+/).find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) ?? "";
  const base = word.split("/").pop() ?? "";
  return /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(base) ? base : "program";
}

function agentOf(path: string): string | null {
  const m = /^agents\/([^/]+)\/agent\.md$/.exec(path) ?? /^\.(?:claude|agents)\/agents\/([^/]+)\.md$/.exec(path);
  return m ? m[1]! : null;
}

function toolOf(path: string): string | null {
  const m = /^(?:library\/)?tools\/([^/]+?)(?:\/tool)?\.md$/.exec(path);
  return m ? m[1]! : null;
}

function apiKind(spec: ApiSpec): ApiKind {
  if (spec.grpc) return "grpc";
  if (spec.websocket) return "websocket";
  if (spec.graphql) return "graphql";
  if (spec.openapi) return "openapi";
  return "http";
}

/** A list of hosts, or none when the value cannot be read (a cyclic YAML alias). */
function safeSites(read: () => readonly string[]): string[] {
  try {
    return [...read()].filter((h) => typeof h === "string");
  } catch {
    return [];
  }
}

/**
 * The project's outward connections from its files: `files` are paths
 * relative to the project (`agents/x/agent.md`), plus the team's shelf as
 * `library/…` and the team's AGENTS.md as `team/AGENTS.md`.
 */
export function projectConnections(files: ScanFile[]): Connections {
  const remotes = new Map<string, ConnectionRemote>();
  const mcps = new Map<string, ConnectionMcp>();
  const apis = new Map<string, ConnectionApi>();
  const sites = new Map<string, Set<string>>();
  const addSite = (host: string, from: string) => {
    if (!sites.has(host)) sites.set(host, new Set());
    sites.get(host)!.add(from);
  };
  // One row per name, target and file: two files may grant the same endpoint differently.
  const key = (name: string, target: string, file = "") => `${name}\u0000${target}\u0000${file}`;
  const addMcp = (name: string, spec: Record<string, unknown>, file: string, agent: string | null) => {
    const url = typeof spec.url === "string" ? spec.url : "";
    const command = typeof spec.command === "string" ? spec.command.trim() : "";
    if (!url && !command) return;
    const target = url ? shownUrl(url) : shownProgram(command);
    const has = (v: unknown) => Boolean(v && typeof v === "object" && Object.keys(v as object).length);
    const k = key(name, target, file);
    const row = mcps.get(k) ?? { name, transport: url ? "http" : "stdio", target, authenticated: has(spec.headers) || has(spec.env) || /[?@]|\$\{/.test(url), agents: [], file };
    if (agent && !row.agents.includes(agent)) row.agents.push(agent);
    mcps.set(k, row);
  };
  const addApi = (spec: ApiSpec, file: string, agent: string | null) => {
    const target = shownUrl(spec.base);
    const k = key(spec.name, target, file);
    const row = apis.get(k) ?? {
      name: spec.name,
      kind: apiKind(spec),
      target,
      methods: spec.methods,
      authenticated: Object.keys(spec.headers ?? {}).length > 0 || Object.keys(spec.query ?? {}).length > 0,
      agents: [],
      file,
    };
    if (agent && !row.agents.includes(agent)) row.agents.push(agent);
    apis.set(k, row);
  };

  // Tools first, so an agent naming one in `tools:` is added to its row.
  const toolDefs = new Map<string, { file: string; def: ReturnType<typeof parseToolDef>; sites: string[] }>();
  for (const f of files) {
    const tool = toolOf(f.path);
    if (!tool) continue;
    const data = front(f.content);
    if (!data) continue;
    let def: ReturnType<typeof parseToolDef> = null;
    try {
      def = parseToolDef(data, tool, f.content);
    } catch {
      def = null;
    }
    // Indexed by the name it declares, as the runner keys it; a project's own
    // tool shadows the team's of the same name.
    const name = typeof def?.name === "string" && def.name ? def.name : tool;
    // An unreadable definition is skipped, as the runner skips it: it hides no team tool.
    // Only a script tool's network: opens sites (store.ts toolSiteMap).
    if (!def) continue;
    if (!toolDefs.has(name) || !f.path.startsWith("library/")) toolDefs.set(name, { file: f.path, def, sites: def.kind === "script" ? safeSites(() => toolSites(data.network)) : [] });
  }
  const grantedTools = new Set<string>();

  for (const f of files) {
    const data = front(f.content);
    if (!data) continue;
    const agent = agentOf(f.path);
    if (agent) {
      for (const r of readRemotes(data.remotes).remotes) {
        const k = key(r.name, r.card, f.path);
        const row = remotes.get(k) ?? { name: r.name, card: shownUrl(r.card), origin: r.origin, ...(r.secret ? { secret: r.secret } : {}), agents: [], file: f.path };
        if (!row.agents.includes(agent)) row.agents.push(agent);
        remotes.set(k, row);
      }
      if (data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)) {
        for (const [name, spec] of Object.entries(data.mcpServers as Record<string, unknown>)) {
          if (spec && typeof spec === "object") addMcp(name, spec as Record<string, unknown>, f.path, agent);
        }
      }
      let inline: ApiSpec[] = [];
      try {
        inline = parseApis(data.apis);
      } catch {
        inline = [];
      }
      for (const a of inline) addApi(a, f.path, agent);
      let granted: string[] = [];
      try {
        granted = grantedOwnToolNames(data as Parameters<typeof grantedOwnToolNames>[0]);
      } catch {
        granted = [];
      }
      const inlineMcp = data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers) ? new Set(Object.keys(data.mcpServers)) : new Set<string>();
      for (const name of granted) {
        grantedTools.add(name);
        const t = toolDefs.get(name);
        if (!t?.def) continue;
        // An agent's own mcpServers entry of the same name replaces the granted one (runner.ts).
        if (t.def.kind === "mcp" && inlineMcp.has(t.def.name ?? name)) continue;
        if (t.def.kind === "mcp") addMcp(t.def.name ?? name, { url: t.def.spec.url, command: t.def.spec.command, headers: t.def.spec.headers, env: t.def.spec.env }, t.file, agent);
        else if (t.def.kind === "http") addApi(t.def.spec, t.file, agent);
      }
    }
    // The runner reads the first config file that exists: project.md only without AGENTS.md.
    const config = f.path === "AGENTS.md" || (f.path === "project.md" && !files.some((x) => x.path === "AGENTS.md"));
    const from = agent ?? (config ? "project" : f.path === "team/AGENTS.md" ? "team" : null);
    if (from) for (const h of safeSites(() => readNetwork(data.network).setting?.allow ?? [])) addSite(h, from);
  }

  // A tool's network: opens sites only for an agent that is granted it.
  for (const [name, t] of toolDefs) if (grantedTools.has(name)) for (const h of t.sites) addSite(h, `tool ${name}`);

  // A tool nobody grants still reaches out when granted: listed, with no agents.
  for (const [name, t] of toolDefs) {
    if (!t.def) continue;
    if (t.def.kind === "mcp" && ![...mcps.values()].some((m) => m.file === t.file)) addMcp(t.def.name ?? name, { url: t.def.spec.url, command: t.def.spec.command, headers: t.def.spec.headers, env: t.def.spec.env }, t.file, null);
    if (t.def.kind === "http" && ![...apis.values()].some((a) => a.file === t.file)) addApi(t.def.spec, t.file, null);
  }

  const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, "en");
  return {
    remotes: [...remotes.values()].sort(byName),
    mcpServers: [...mcps.values()].sort(byName),
    apis: [...apis.values()].sort(byName),
    sites: [...sites.entries()].map(([host, from]) => ({ host, from: [...from].sort() })).sort((a, b) => a.host.localeCompare(b.host, "en")),
  };
}

/** The files projectConnections reads: agents, tools, the project's AGENTS.md. */
export function readsConnections(path: string): boolean {
  return /^(?:AGENTS\.md|project\.md|agents\/[^/]+\/agent\.md|tools\/[^/]+(?:\/tool)?\.md|\.(?:claude|agents)\/agents\/[^/]+\.md)$/.test(path);
}
