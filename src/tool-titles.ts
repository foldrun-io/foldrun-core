// One title per tool, the same on every screen (FOL-608).
//
// The table below is the only place a tool's plain-words title, colour group
// and place tag are written. koder, the dashboard, `foldrun runs` and the docs
// read it; none keeps its own copy. A title is for reading: where a person
// writes or a machine matches a tool (`tools:`, hook matchers, limits keys,
// the recorded call) the code name stays.

import { TOOL_MAP, BUILTIN_TOOLS } from "./tool-names.ts";

/** The colour group of a tool, the same on every screen. */
export type ToolHue = "read" | "change" | "run" | "web" | "other";

/** The place of one call: nothing, this session's sandbox, this computer outside it, or foldrun's cloud. */
export type ToolPlace = "" | "sandbox" | "outside sandbox" | "cloud";

export interface ToolRow {
  /** Stable id; messages and tests key on it. */
  id: string;
  /** The `tools:` grant that gives the tool ("" when it is koder's own or granted by a list such as `agents:`). */
  grant: string;
  /** Further `tools:` grants that give the same tool (generate is also granted by `video`). */
  grants?: string[];
  /** Every name the tool has on the wire (SDK, MCP-prefixed, gateway server tool, koder client tool). */
  names: string[];
  /** For a family such as consult_<name>: the name's prefix; the rest is shown in words after the title. */
  prefix?: string;
  title: string;
  hue: ToolHue;
  /** true: carries a place tag (the place can vary); "cloud": the tag is always "cloud" (see toolTag); false: never. */
  place: boolean | "cloud";
}

export const TOOL_TITLES: readonly ToolRow[] = [
  { id: "read", grant: "read", names: ["Read"], title: "Read", hue: "read", place: false },
  { id: "find", grant: "read", names: ["Glob"], title: "Find", hue: "read", place: false },
  { id: "list", grant: "", names: ["LS"], title: "List", hue: "read", place: false },
  { id: "search", grant: "read", names: ["Grep"], title: "Search", hue: "read", place: false },
  { id: "write", grant: "write", names: ["Write"], title: "Write", hue: "change", place: false },
  { id: "edit", grant: "write", names: ["Edit", "MultiEdit", "NotebookEdit"], title: "Edit", hue: "change", place: false },
  // code_run (FOL-303): a command in a fresh cloud sandbox, the gateway's server tool.
  { id: "run", grant: "code", names: ["Bash", "BashJob", "bash", "bash_outside", "foldrun_code", "code_run", "code_execution", "bash_code_execution"], title: "Run", hue: "run", place: true },
  { id: "cloud_jobs", grant: "", names: ["cloud_jobs"], title: "Run", hue: "run", place: "cloud" },
  { id: "install", grant: "install", names: ["install", "mcp__foldrun_install__install"], title: "Install", hue: "run", place: true },
  { id: "symbols", grant: "symbols", names: ["Symbols", "symbols", "mcp__foldrun_symbols__symbols"], title: "Find symbol", hue: "read", place: false },
  { id: "web", grant: "web", names: ["web", "web_search", "web_fetch", "web_browse", "WebSearch", "WebFetch"], title: "Search the web", hue: "web", place: true },
  { id: "extract", grant: "text", names: ["extract_text", "mcp__foldrun_text__extract_text", "file_extract"], title: "Extract", hue: "read", place: true },
  { id: "docs", grant: "docs", names: ["docs", "docs_read"], title: "Read docs", hue: "read", place: true },
  { id: "generate", grant: "generate", grants: ["video"], names: ["video", "generate", "mcp__foldrun_generate__generate", "file_generate"], title: "Generate", hue: "other", place: true },
  { id: "debate", grant: "debate", names: ["debate", "model_debate", "mcp__foldrun_second__debate"], title: "Debate", hue: "other", place: true },
  { id: "review", grant: "review", names: ["review", "code_review", "mcp__foldrun_second__review"], title: "Review", hue: "other", place: true },
  { id: "ask", grant: "ask", names: ["ask", "ask_person", "mcp__foldrun_ask__ask_person"], title: "Ask you", hue: "other", place: false },
  { id: "peers_list", grant: "peers", names: ["peers_list", "mcp__foldrun_peers__peers_list"], title: "List peers", hue: "other", place: false },
  { id: "peers_message", grant: "peers", names: ["peers_message", "mcp__foldrun_peers__peers_message"], title: "Message a peer", hue: "other", place: false },
  { id: "recall_runs", grant: "history", names: ["recall_runs", "mcp__foldrun_history__recall_runs"], title: "Recall runs", hue: "read", place: false },
  { id: "read_run", grant: "history", names: ["read_run", "mcp__foldrun_history__read_run"], title: "Read run", hue: "read", place: false },
  { id: "recall_desk_runs", grant: "desks", names: ["recall_desk_runs", "mcp__foldrun_desks__recall_desk_runs"], title: "Recall desk runs", hue: "read", place: false },
  { id: "read_desk_run", grant: "desks", names: ["read_desk_run", "mcp__foldrun_desks__read_desk_run"], title: "Read desk run", hue: "read", place: false },
  { id: "search_files", grant: "search", names: ["search_files", "mcp__foldrun_search__search_files"], title: "Search files", hue: "read", place: false },
  { id: "todos", grant: "TodoWrite", names: ["TodoWrite", "todo_write", "todo_read"], title: "Todos", hue: "other", place: false },
  { id: "delegate", grant: "agents", names: ["Agent", "Task", "agent", "delegate"], prefix: "delegate_", title: "Delegate", hue: "other", place: true },
  { id: "consult", grant: "agents", names: [], prefix: "consult_", title: "Consult", hue: "other", place: true },
  { id: "call", grant: "apis", names: [], prefix: "call_", title: "Call", hue: "other", place: true },
  { id: "api", grant: "apis", names: [], title: "Call", hue: "other", place: true },
  { id: "a2a_send", grant: "remotes", names: ["a2a_send"], title: "Message", hue: "other", place: "cloud" },
  { id: "a2a_status", grant: "remotes", names: ["a2a_status"], title: "Task status", hue: "other", place: "cloud" },
  { id: "a2a_reply", grant: "remotes", names: ["a2a_reply"], title: "Reply", hue: "other", place: "cloud" },
  { id: "a2a_cancel", grant: "remotes", names: ["a2a_cancel"], title: "Cancel task", hue: "other", place: "cloud" },
  { id: "session_send", grant: "", names: ["session_send", "mcp__foldrun_peers__session_send"], title: "Message a session", hue: "other", place: false },
];

export interface ToolTitle {
  /** The row's id, or "other" for a tool the table does not know. */
  id: string;
  title: string;
  hue: ToolHue;
  /**
   * The form of the title used (web: search | fetch | browse | any; extract: text | transcribe; a2a_send: to | any;
   * delegate, consult, call, api: name | owner | any; otherwise "default"). A screen picks its translated message
   * from id + variant + params, never from the English title. Always set by toolTitle; optional in the type only
   * so the interface widens (the CLI 41.x reads titles built without them).
   */
  variant?: string;
  /** The short values the title needs, e.g. { name: "reviewer" }; empty when it needs none. */
  params?: Record<string, string>;
}

/** What the caller knows beyond the call itself. */
export interface ToolMeta {
  /** The declared owner of a typed API operation (the `apis:` entry it belongs to): titled "Call <owner>". */
  owner?: string;
  /** The names of the agent's declared `remotes:`. a2a_send is titled with a remote only when it is one of these. */
  remotes?: readonly string[];
}

/** What toolTitle returns: a ToolTitle whose variant and params are always set. */
export interface ResolvedTitle extends ToolTitle {
  variant: string;
  params: Record<string, string>;
}

/** The variants a row's title takes, in display order (rows not listed have one: "default"). */
const VARIANTS: Record<string, string[]> = { web: ["search", "fetch", "browse"], extract: ["text", "transcribe"] };

export interface GrantTitle {
  id: string;
  variant: string;
  title: string;
  hue: ToolHue;
}

/** What a grant shows, for display: web → Search the web · Fetch · Browse; text → Extract · Transcribe. Ids and variants, with the English title as a fallback only. */
export function grantTitles(grant: string): GrantTitle[] {
  const out: GrantTitle[] = [];
  for (const r of toolRowsForGrant(grant)) {
    for (const variant of VARIANTS[r.id] ?? ["default"]) {
      const title = r.id === "web" ? ({ search: "Search the web", fetch: "Fetch", browse: "Browse" } as Record<string, string>)[variant]! : r.id === "extract" && variant === "transcribe" ? "Transcribe" : r.title;
      out.push({ id: r.id, variant, title, hue: r.hue });
    }
  }
  return out;
}

/** The recorded form of a tool call's title: ids and one short declared name, never an input. */
export interface DisplayRecord {
  id: string;
  variant: string;
  params: Record<string, string>;
}

/** The variants each row's display takes; a row not listed has only "default". */
const DISPLAY_VARIANTS: Record<string, readonly string[]> = Object.assign(Object.create(null) as Record<string, readonly string[]>, {
  web: ["search", "fetch", "browse", "any"],
  extract: ["text", "transcribe"],
  a2a_send: ["to", "any"],
  delegate: ["name", "any"],
  consult: ["name", "any"],
  call: ["name", "any"],
  api: ["owner", "any"],
});
/** The variants that must carry `params.name`. */
const NAMED_VARIANTS = new Set(["to", "name", "owner"]);
const DISPLAY_IDS = new Set(TOOL_TITLES.map((r) => r.id));

/** A declared identifier as written (an agent, API or remote name): short, no spaces or punctuation beyond . _ : @ -. */
export function validDisplayName(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 80 && /^[A-Za-z0-9._:@-]+$/.test(v);
}

/**
 * The one check of a recorded display, used where it is made (toolDisplay) and where it is received (the run
 * container's driver lines): a known id, one of its variants, params only `name` on a named variant, that name a valid
 * identifier, and one the step declared for that id (remotes, consults, delegates, API owners). Returns a clean copy, or null.
 */
/** What a step declared, by which a recorded name is checked: each named variant names one of these or none. */
export interface DisplayDeclared {
  remotes?: readonly string[];
  consults?: readonly string[];
  delegates?: readonly string[];
  /** API owners (the `apis:` names) — `call` and `api` name one of these. */
  owners?: readonly string[];
}

export function validDisplay(v: unknown, ctx: DisplayDeclared = {}): DisplayRecord | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const d = v as Record<string, unknown>;
  const { id, variant } = d;
  if (typeof id !== "string" || typeof variant !== "string" || !DISPLAY_IDS.has(id)) return null;
  const allowed = DISPLAY_VARIANTS[id] ?? ["default"];
  if (!allowed.includes(variant)) return null;
  const p = d.params === undefined ? {} : d.params;
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const keys = Object.keys(p);
  if (!NAMED_VARIANTS.has(variant)) return keys.length === 0 ? { id, variant, params: {} } : null;
  const name = (p as Record<string, unknown>).name;
  if (keys.length !== 1 || !validDisplayName(name)) return null;
  const list = id === "a2a_send" ? ctx.remotes : id === "consult" ? ctx.consults : id === "delegate" ? ctx.delegates : id === "call" || id === "api" ? ctx.owners : undefined;
  if (!(list ?? []).includes(name)) return null;
  return { id, variant, params: { name } };
}

const BY_NAME = new Map<string, ToolRow>();
for (const row of TOOL_TITLES) for (const n of row.names) BY_NAME.set(n, row);

/** "mcp__<server>__<tool>" → { server, tool } (a server's name may hold "_"). */
function splitMcp(name: string): { server: string; tool: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : null;
}

/** A code name in words: "peers_message" → "Peers message"; never empty. */
export function nameInWords(name: unknown): string {
  const raw = String(name ?? "").trim();
  const tail = splitMcp(raw)?.tool ?? raw;
  const words = tail
    .replace(/^foldrun_/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!words) return "Tool";
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
}

const ROW = (id: string): ToolRow => TOOL_TITLES.find((r) => r.id === id)!;

/** Every row a grant word gives (`tools: [video]` finds Generate; `read` finds Read, Find, Search). */
export function toolRowsForGrant(grant: string): ToolRow[] {
  // An exact SDK name (Bash, Glob, Read …) grants itself: its own row only.
  if (BUILTIN_TOOLS.has(grant)) return TOOL_TITLES.filter((r) => r.names.includes(grant));
  const tools = new Set(Object.hasOwn(TOOL_MAP, grant) ? TOOL_MAP[grant] : []);
  return TOOL_TITLES.filter((r) => r.grant === grant || r.grants?.includes(grant) || r.names.some((n) => tools.has(n)));
}

/**
 * The MCP servers foldrun itself supplies. Only these (and, per server, only their own tools) take a built-in
 * title; a custom server's tool is its own, whatever it is called.
 */
const FOLDRUN_SERVERS = new Set([
  "foldrun_ask", "foldrun_text", "foldrun_generate", "foldrun_symbols", "foldrun_second", "foldrun_install", "foldrun_scripts",
  "foldrun_search", "foldrun_history", "foldrun_desks", "foldrun_peers", "foldrun_delegate", "foldrun_agents",
  "foldrun_apis", "foldrun_a2a", "foldrun_code",
]);

function rowOf(name: string): { row: ToolRow; rest: string } | null {
  const hit = BY_NAME.get(name);
  if (hit) return { row: hit, rest: "" };
  const mcp = splitMcp(name);
  if (mcp) {
    if (!FOLDRUN_SERVERS.has(mcp.server)) return null;
    const { server, tool } = mcp;
    if (server === "foldrun_code") return { row: ROW("run"), rest: "" }; // old records only
    const fam = (id: string, prefix: string) => (tool.startsWith(prefix) && tool.length > prefix.length ? { row: ROW(id), rest: tool.slice(prefix.length) } : null);
    if (server === "foldrun_agents") return fam("consult", "consult_");
    if (server === "foldrun_delegate") return fam("delegate", "delegate_");
    if (server === "foldrun_apis") return fam("call", "call_") ?? { row: ROW("api"), rest: tool };
    if (server === "foldrun_a2a") {
      const t = BY_NAME.get(tool);
      return t && t.id.startsWith("a2a_") ? { row: t, rest: "" } : null;
    }
    if (server === "foldrun_scripts") {
      // The gallery tools only: web, docs (the docs row), video (the generate row). A project's own script
      // (mcp__foldrun_scripts__summarise) is its own name in words, whatever it is called.
      const t = tool === "web" || tool === "docs" || tool === "video" ? BY_NAME.get(tool) : undefined;
      return t ? { row: t, rest: "" } : null;
    }
    return null; // the rest are named in full in the table
  }
  for (const row of TOOL_TITLES) {
    if (row.prefix && name.startsWith(row.prefix) && name.length > row.prefix.length) return { row, rest: name.slice(row.prefix.length) };
  }
  return null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

const MEDIA = /\.(mp3|wav|m4a|ogg|oga|flac|aac|opus|mp4|mov|mkv|webm|avi|m4v)(?:[?#].*)?$/i;

/** The title of any tool name; `input` refines web (Search the web / Fetch / Browse) and extract (Transcribe); `meta.owner` names a typed API operation's owner. */
export function toolTitle(name: unknown, input?: unknown, meta?: ToolMeta): ResolvedTitle {
  const n = String(name ?? "").trim();
  const found = rowOf(n);
  if (!found) return { id: "other", title: nameInWords(n), hue: "other", variant: "default", params: {} };
  const { row, rest } = found;
  const q = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  let title = row.title;
  let variant = "default";
  let params: Record<string, string> = {};
  if (row.id === "web") {
    const tail = splitMcp(n)?.tool ?? n;
    const action = tail === "web" ? str(q.action).toLowerCase() : tail.toLowerCase().replace(/^web_?/, "");
    let v = action === "fetch" || action === "browse" || action === "search" ? action : "";
    if (!v && tail === "web") v = str(q.query) ? "search" : str(q.url) ? "browse" : "any";
    if (!v) v = "search";
    variant = v;
    title = v === "fetch" ? "Fetch" : v === "browse" ? "Browse" : v === "any" ? "Web" : "Search the web";
  } else if (row.id === "extract") {
    const src = str(q.url) || str(q.path) || str(q.file);
    const transcribe = MEDIA.test(src) || /^(audio|video)\//i.test(str(q.mime) || str(q.type));
    variant = transcribe ? "transcribe" : "text";
    if (transcribe) title = "Transcribe";
  } else if (row.id === "a2a_send") {
    // Only a name the step declared (remotes:) is shown; what the model typed is never a name.
    const asked = str(q.remote);
    const remote = asked && meta?.remotes?.includes(asked) ? asked : "";
    variant = remote ? "to" : "any";
    if (remote) {
      title = `Message ${remote}`;
      params = { name: remote };
    }
  } else if (row.id === "api" && meta?.owner) {
    variant = "owner";
    params = { name: meta.owner };
    title = `Call ${meta.owner}`;
  } else if (rest) {
    const shown = nameInWords(rest).toLowerCase() === rest.toLowerCase() ? rest : rest.replace(/[_-]+/g, " ");
    variant = "name";
    params = { name: shown };
    title = `${row.title} ${shown}`;
  } else if (row.id === "delegate" || row.id === "consult" || row.id === "call" || row.id === "api") {
    variant = "any";
  }
  return { id: row.id, title, hue: row.hue, variant, params };
}

/**
 * Where one tool call runs, as its line says it. From where the call is actually sent, never from what the agent
 * asked for:
 * - "cloud": every call of a cloud turn, a server tool the gateway runs, the cloud browser, cloud jobs, a cloud
 *   sub-agent, a message to a session;
 * - "outside sandbox": bash_outside; a command or file call with the sandbox off; the web from this computer; what
 *   koder does in its own process (foldrun's docs from the files it carries, waiting on the cloud jobs it holds);
 * - "sandbox": a command or file call inside this session's sandbox; a sub-agent in a sandbox of its own; an MCP
 *   server started inside the sandbox;
 * - "": nothing runs anywhere (todos, a question to you), or an MCP server at a web address (the place is its own).
 * `where.mcp` names the place of an MCP tool as its server was started; `where.agent` resolves a sub-agent job as
 * its handler will (null: it is refused, nothing runs, no place).
 */
export interface ToolWhere {
  cloud?: boolean;
  sandboxed?: boolean;
  web?: "cloud" | "here";
  server?: boolean;
  mcp?: (tool: string) => string;
  agent?: (input: Record<string, unknown>) => { where: string; own?: boolean } | null;
}

export function toolPlace(name: unknown, input: Record<string, unknown> | null | undefined, where: ToolWhere = {}): ToolPlace {
  if (where.cloud === true || where.server === true) return "cloud";
  const n = String(name ?? "");
  if (n === "bash_outside") return "outside sandbox";
  // Waiting reads what this koder holds of the jobs it started, and may answer without asking the cloud.
  if (n === "cloud_jobs") return input?.wait === true ? "outside sandbox" : "cloud";
  if (n === "session_send") return "cloud";
  if (/^mcp__/.test(n)) return (where.mcp?.(n) ?? "") as ToolPlace;
  if (n === "agent") {
    // As the handler resolves it: refused, no place; a worker in a sandbox of its own runs in one or not at all.
    const job = where.agent ? where.agent(input ?? {}) : { where: input?.where === "cloud" ? "cloud" : "here" };
    if (!job) return "";
    if (job.where === "cloud") return "cloud";
    if (job.own === true) return "sandbox";
    return where.sandboxed === false ? "outside sandbox" : "sandbox";
  }
  // The web tool browses where /where web puts it; search and fetch here exist only when the web is here.
  // A call may pick its place (where: here | cloud, 4 Dec 2026), and a page on this computer always opens here.
  if (n === "web") {
    const w = (input as Record<string, unknown> | undefined)?.where;
    let local = false;
    try {
      const h = new URL(String((input as Record<string, unknown> | undefined)?.url ?? "")).hostname.toLowerCase().replace(/^\[|\]$/g, "");
      local = h === "localhost" || h.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(h) || h === "::1" || h === "0.0.0.0";
    } catch {}
    return local || w === "here" ? "outside sandbox" : w === "cloud" ? "cloud" : where.web === "here" ? "outside sandbox" : "cloud";
  }
  if (n === "web_search" || n === "web_fetch" || n === "WebSearch" || n === "WebFetch") return "outside sandbox";
  if (["Bash", "BashJob", "bash", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS", "Symbols", "install"].includes(n)) {
    return where.sandboxed === false ? "outside sandbox" : "sandbox";
  }
  return "";
}

/**
 * The place tag a screen shows for one call: "" for a row that never carries one, and on a cloud turn (the turn
 * says cloud once); "cloud" for a row fixed to the cloud (cloud_jobs, the a2a tools); else the call's own place.
 */
export function toolTag(name: unknown, input: Record<string, unknown> | null | undefined, where: ToolWhere = {}): ToolPlace {
  const row = rowOf(String(name ?? "").trim())?.row;
  if (row?.place === false) return "";
  if (where.cloud === true) return "";
  if (row?.place === "cloud") return "cloud";
  return toolPlace(name, input, where);
}
