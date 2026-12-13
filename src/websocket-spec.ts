// The WebSocket tool file (a ws:// or wss:// url:), read (FOL-681): what store.ts,
// `foldrun check` and the dashboard need, with nothing heavy imported — the
// tools themselves are websocket-tools.ts, loaded only where a step builds
// them.

import { toolSort } from "./tool-sort.ts";

/** The WebSocket half of a `transport: websocket` tool. Plain JSON: it
 *  crosses into the run container as a value. */
export interface WebsocketSpec {
  /** Sec-WebSocket-Protocol values to offer, in order. */
  protocols: string[];
  /** The secrets the tool file names in `headers:` and `query:`, read when
   *  the file is: the runner fills an unbound one's value into the headers
   *  before the spec reaches a sandbox, and the names must still hold the
   *  wss:// rule and the masking there (Codex r1 of FOL-681). */
  secrets: string[];
  /** `headers:` as written, before any runner fills them: each placeholder
   *  is resolved once, from these (Codex r5). Absent in an older spec. */
  headers?: Record<string, string>;
  /** Why this tool exposes nothing: an HTTP tool's field (`methods:`,
   *  `base:`, …) it does not read. Kept, never dropped: a dropped workspace
   *  tool would let an account tool of the same name answer (Codex r9). */
  refused?: string;
  /** Set by the runner for a sandbox: the names the step was granted (a
   *  value or the proxy's placeholder). Any other name is not filled from
   *  the sandbox's environment, which holds more than the tool's (Codex r10). */
  granted?: string[];
}

/** Is this tool file's frontmatter a WebSocket tool (a ws:// or wss://
 *  url:, or an old `transport: websocket`)? Read by toolSort. */
export function isWebsocketTool(data: Record<string, unknown>): boolean {
  return toolSort(data)?.protocol === "websocket";
}

/** A Sec-WebSocket-Protocol value: an HTTP token (RFC 6455 §4.1, RFC 7230). */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function protocolsOf(data: Record<string, unknown>): string[] {
  const raw = data.protocols;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  return list.map((p) => String(p).trim()).filter(Boolean);
}

/** The WebSocket half of the tool file, as written. */
export function websocketFromTool(data: Record<string, unknown>): WebsocketSpec {
  const headers = data.headers && typeof data.headers === "object" && !Array.isArray(data.headers) ? Object.fromEntries(Object.entries(data.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : {};
  return { protocols: protocolsOf(data).filter((p) => TOKEN.test(p)), secrets: refsIn(mapValues(data.headers, data.query)), headers };
}

/** The string values of `headers:` and `query:` as written. */
function mapValues(...maps: unknown[]): string[] {
  return maps.flatMap((o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.values(o as Record<string, unknown>).map(String) : []));
}

/** The address as shown to a model or a log: scheme, host, path — never a
 *  user:password, never the query (where a key may ride). */
export function shownAddress(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? "?…" : ""}`;
  } catch {
    return "(not a URL)";
  }
}

export const SECRET_REF = /\$\{([A-Z][A-Z0-9_]*)\}/g;

/** The secrets a value names. */
export function refsIn(values: string[]): string[] {
  const out = new Set<string>();
  for (const v of values) for (const m of v.matchAll(SECRET_REF)) out.add(m[1]!);
  return [...out];
}

/**
 * What `foldrun check` says about a WebSocket tool file (config/websocket):
 * no url, a url that is not ws:// or wss://, a secret over ws://, a secret
 * written into the url (filled nowhere: query: or headers: are), a protocol
 * that is not a token. Each a sentence; the runtime refuses the same.
 */
export function websocketToolProblems(data: Record<string, unknown>): string[] {
  const out: string[] = [];
  const url = typeof data.url === "string" ? data.url.trim() : "";
  if (!url) {
    out.push("transport: websocket needs url: — the ws:// or wss:// address the socket opens");
    return out;
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase();
  // The scheme alone: the rest of the address may hold a credential (Codex r4).
  if (scheme !== "ws" && scheme !== "wss") out.push(`url: ${scheme ? `${scheme}://` : "this"} is not a WebSocket address — write ws:// or wss://`);
  const inUrl = refsIn([url]).filter((n) => n !== "FOLDRUN_API_URL" && n !== "FOLDRUN_PUBLIC_URL");
  if (inUrl.length) out.push(`url: names ${inUrl.join(", ")} — a secret is filled in query: or headers:, never in url:`);
  const secrets = refsIn(mapValues(data.headers, data.query));
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url)) out.push("url: carries a user:password — a credential goes in headers: or query: as ${NAME}, never in the address");
  if (scheme === "ws" && secrets.length) out.push(`${secrets.join(", ")} would go over plain ws:// — a secret goes only over wss://`);
  for (const p of protocolsOf(data)) if (!TOKEN.test(p)) out.push(`protocols: "${p.slice(0, 40)}" is not a protocol name (letters, digits and -._~ only)`);
  if (data.operations !== undefined || data.openapi !== undefined || data.methods !== undefined || data.base !== undefined) {
    out.push("a WebSocket tool has no base:, methods:, openapi: or operations: — its tools are <name>_send and <name>_read");
  }
  return out;
}


/** Does the step have a WebSocket tool at all? With any secret granted to
 *  any host, the proxy may end TLS for that tool's host (a host an HTTP
 *  tool's secret is granted to, say), so the sandbox must trust its CA
 *  (Codex r1 of FOL-681: the narrower check above missed that). */
export function hasWebsocketTool(specs: readonly { websocket?: unknown }[]): boolean {
  return specs.some((s) => !!s.websocket);
}
