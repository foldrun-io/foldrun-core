// What a tool is, from what it says (owner, 13 Dec 2026: "the frontmatter
// needs to call the tool and what type the tool is who cares?").
//
// A tool file no longer declares `transport:`. Its fields already say what it
// calls, and this is the one place that reads them:
//
//   run: run.py                       your code (python, node, shell, ruby)
//   target: / proto: / reflection:    an API, gRPC
//   url: wss://…                      an API, WebSocket
//   url: + operations: / mutations: / persisted:
//                                     an API, GraphQL
//   command: npx …                    an MCP server, over stdio
//   base: (openapi: optional)         an API, HTTP
//   url: https://… alone              an MCP server, over http
//
// The last row is the one a field cannot settle on its own: a GraphQL
// endpoint with no operations also says only `url:`. There an old
// `transport:` still decides, and `foldrun check` says what to write instead
// (`mutations: false` for a read-only GraphQL tool). Anywhere else the
// fields decide, and a `transport:` that disagrees with them is not read.
//
// No imports: the dashboard and the CLI read this (`@foldrun/core/tool-sort`)
// to show "Your code · Python" without loading the runner.

/** What a tool calls. */
export type ToolSortName = "code" | "api" | "mcp";
/** How an API tool talks to it. */
export type ToolProtocol = "http" | "graphql" | "grpc" | "websocket";
/** The language a code tool's program is in, when it can be told. */
export type ToolLanguage = "python" | "node" | "shell" | "ruby";

export interface ToolSort {
  sort: ToolSortName;
  /** An API's protocol; absent for code and MCP. */
  protocol?: ToolProtocol;
  /** A code tool's language, from `run:`'s extension or `interpreter:`. */
  language?: ToolLanguage;
}

/** The interpreter a code tool's program runs under, by its extension. The
 *  one table: the runner (script-tools.ts commandFor) reads it too. */
export const INTERPRETER_BY_EXT: Readonly<Record<string, string>> = {
  ".py": "python3",
  ".sh": "bash",
  ".js": "node",
  ".mjs": "node",
  ".ts": "node",
  ".rb": "ruby",
};

const LANGUAGE_BY_INTERPRETER: Readonly<Record<string, ToolLanguage>> = {
  python: "python",
  python3: "python",
  bash: "shell",
  sh: "shell",
  zsh: "shell",
  node: "node",
  ruby: "ruby",
};

const extOf = (file: string): string => {
  const m = /(\.[A-Za-z0-9]+)$/.exec(file.trim());
  return m ? m[1]!.toLowerCase() : "";
};

/** The language of a program file, or of an interpreter named for it
 *  (`python3`, `/usr/bin/env python3`, `bash`). Undefined when not told. */
export function toolLanguage(run?: unknown, interpreter?: unknown): ToolLanguage | undefined {
  if (typeof interpreter === "string" && interpreter.trim()) {
    const words = interpreter.trim().split(/\s+/);
    // `/usr/bin/env python3` names its program second.
    const word = (words[0]!.endsWith("/env") && words[1] ? words[1] : words[0])!;
    // A version on the name (python3.12, ruby3) is the same language.
    const lang = LANGUAGE_BY_INTERPRETER[word.replace(/^.*\//, "").replace(/[0-9.]+$/, "")];
    if (lang) return lang;
  }
  if (typeof run !== "string" || !run.trim()) return undefined;
  const interp = INTERPRETER_BY_EXT[extOf(run)];
  return interp ? LANGUAGE_BY_INTERPRETER[interp] : undefined;
}

const has = (data: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(data, key);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** What the fields alone say, and whether that settles it. `why` names the
 *  field that decided, for check's message. */
interface FromFields {
  sort: ToolSortName;
  protocol?: ToolProtocol;
  decisive: boolean;
  why: string;
}

function fromFields(data: Record<string, unknown>): FromFields | null {
  const url = str(data.url);
  if (str(data.target) || has(data, "proto") || data.reflection === true) {
    return { sort: "api", protocol: "grpc", decisive: true, why: str(data.target) ? "target:" : has(data, "proto") ? "proto:" : "reflection:" };
  }
  if (/^wss?:\/\//i.test(url)) return { sort: "api", protocol: "websocket", decisive: true, why: "a ws:// or wss:// url:" };
  if (url) {
    const gql = ["operations", "mutations", "persisted"].find((k) => has(data, k));
    if (gql) return { sort: "api", protocol: "graphql", decisive: true, why: `url: with ${gql}:` };
  }
  if (str(data.command)) return { sort: "mcp", decisive: true, why: "command:" };
  // A url: beside run: is an MCP server, as the runner has always read it
  // (parseToolDef: command or url first); an old transport: still decides.
  if (url && str(data.run)) return { sort: "mcp", decisive: false, why: "url: beside run:" };
  if (str(data.run)) return { sort: "code", decisive: true, why: "run:" };
  // base: only: an HTTP API is loaded from its base (parseApis), and an
  // `openapi:` document beside it adds operations — it supplies no base.
  if (str(data.base)) return { sort: "api", protocol: "http", decisive: true, why: "base:" };
  if (url) return { sort: "mcp", decisive: false, why: "url: alone" };
  return null;
}

const DECLARED: Readonly<Record<string, { sort: ToolSortName; protocol?: ToolProtocol }>> = {
  http: { sort: "api", protocol: "http" },
  graphql: { sort: "api", protocol: "graphql" },
  grpc: { sort: "api", protocol: "grpc" },
  websocket: { sort: "api", protocol: "websocket" },
  script: { sort: "code" },
  mcp: { sort: "mcp" },
};

/** The old `transport:`, or the older `type: http|script|mcp`, as written.
 *  `key` is the field it was written in. Null when neither says one. */
export function declaredTransport(data: Record<string, unknown>): { key: "transport" | "type"; value: string } | null {
  const t = str(data.transport).toLowerCase();
  // Own keys only: `transport: constructor` names nothing.
  if (t && Object.hasOwn(DECLARED, t)) return { key: "transport", value: t };
  const legacy = str(data.type).toLowerCase();
  if (legacy === "http" || legacy === "script" || legacy === "mcp") return { key: "type", value: legacy };
  return null;
}

/**
 * What a tool is: your code, an API (and which protocol), or an MCP server.
 * Null when nothing says (a file with none of the fields above).
 *
 * `body` is the tool.md text, read only for the language of a single-file
 * tool's fenced program (an old `transport: script` file with no `run:`).
 */
export function toolSort(data: Record<string, unknown>, body?: string): ToolSort | null {
  const fields = fromFields(data);
  const declared = declaredTransport(data);
  const picked = fields?.decisive ? fields : declared ? DECLARED[declared.value]! : fields;
  if (!picked) return null;
  const out: ToolSort = { sort: picked.sort, ...(picked.protocol ? { protocol: picked.protocol } : {}) };
  if (out.sort === "code") {
    const lang = toolLanguage(data.run, data.interpreter) ?? (str(data.run) ? undefined : fencedLanguage(body));
    if (lang) out.language = lang;
  }
  return out;
}

const FENCE_LANG: Readonly<Record<string, ToolLanguage>> = {
  js: "node", mjs: "node", javascript: "node", ts: "node",
  python: "python", py: "python", bash: "shell", sh: "shell", ruby: "ruby", rb: "ruby",
};

/** The language of the first runnable fenced block, as store.ts fencedCode
 *  picks the program. */
function fencedLanguage(body?: string): ToolLanguage | undefined {
  if (!body) return undefined;
  for (const m of body.matchAll(/```([a-zA-Z0-9]+)\r?\n([\s\S]*?)```/g)) {
    const lang = FENCE_LANG[m[1]!.toLowerCase()];
    if (lang && m[2]!.trim()) return lang;
  }
  return undefined;
}

/** "Your code · Python", "An API · GraphQL", "An MCP server". */
export function toolSortLabel(s: ToolSort | null): string {
  if (!s) return "Nothing to call";
  if (s.sort === "code") {
    const lang = s.language ? { python: "Python", node: "Node.js", shell: "Shell", ruby: "Ruby" }[s.language] : null;
    return lang ? `Your code · ${lang}` : "Your code";
  }
  if (s.sort === "mcp") return "An MCP server";
  const proto = { http: "HTTP", graphql: "GraphQL", grpc: "gRPC", websocket: "WebSocket" }[s.protocol ?? "http"];
  return `An API · ${proto}`;
}

const say = (s: { sort: ToolSortName; protocol?: ToolProtocol }) =>
  s.sort === "code" ? "code" : s.sort === "mcp" ? "an MCP server" : `a${s.protocol === "http" ? "n HTTP" : s.protocol === "grpc" ? " gRPC" : s.protocol === "graphql" ? " GraphQL" : " WebSocket"} API`;

/**
 * What `foldrun check` says about a `transport:` (or legacy `type: http|
 * script|mcp`) line (tool/transport-field), or null when there is none.
 * Three cases: the fields agree (delete the line), the fields disagree (the
 * fields win; delete it), or the fields cannot tell and the line still
 * decides (say what to write so it can go).
 */
export function transportFieldProblem(data: Record<string, unknown>, body?: string): string | null {
  const declared = declaredTransport(data);
  if (!declared) return null;
  const line = `${declared.key}: ${declared.value}`;
  const fields = fromFields(data);
  const meant = DECLARED[declared.value]!;
  const same = (a: { sort: ToolSortName; protocol?: ToolProtocol }) => a.sort === meant.sort && (a.protocol ?? null) === (meant.protocol ?? null);
  if (fields?.decisive) {
    if (same(fields)) return `${line} is no longer needed — ${fields.why} already makes this ${say(fields)}; delete the line`;
    return `${line} disagrees with the tool's fields: ${fields.why} makes it ${say(fields)}, and the fields win — delete the line (or change the fields if ${say(meant)} was meant)`;
  }
  if (fields && same(fields)) return `${line} is no longer needed — ${fields.why} already makes this ${say(fields)}; delete the line`;
  // The line still decides: say what makes it unnecessary.
  const instead =
    meant.protocol === "graphql" ? "add `mutations: false` (a read-only query tool) or an `operations:` list beside url:"
    : meant.protocol === "websocket" ? "give it a ws:// or wss:// url:"
    : meant.protocol === "grpc" ? "give it target: and proto: (or reflection: true)"
    : meant.protocol === "http" ? "give it base: (the API's base URL; an openapi: document does not supply one)"
    : meant.sort === "mcp" ? "give it command: or url:"
    : fencedLanguage(body) ? "move the program into a file beside tool.md (run.py, run.mjs…) and point run: at it"
    : "give it run: (the program beside tool.md)";
  return `${line} still decides what this tool is, and the field is going — ${instead}, then delete the line`;
}

export function unpinnedMcpRunner(command: unknown, args: unknown): string | null {
  const parts = [command, ...(Array.isArray(args) ? args : [])].filter((x): x is string => typeof x === "string");
  const words = parts.flatMap((p) => p.split(/\s+/)).filter(Boolean);
  const runner = words.findIndex((w) => /^(?:npx|bunx|pnpx|uvx)$/.test(w) || w === "dlx");
  if (runner < 0) return null;
  const pkg = words.slice(runner + 1).find((w) => !w.startsWith("-"));
  if (!pkg) return null;
  if (/==/.test(pkg)) return null; // uvx pkg==1.2.0
  const at = pkg.lastIndexOf("@");
  const version = at > 0 ? pkg.slice(at + 1) : "";
  if (!version || version === "latest" || version === "next") return pkg;
  // uvx pins with ==; a bare name there is unpinned too.
  return null;
}
