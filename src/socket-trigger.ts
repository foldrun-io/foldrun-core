// `trigger: websocket` (FOL-686): a flow the platform starts from messages
// on an outbound connection it holds open — a WebSocket (`url: wss://…`) or,
// with `protocol: sse`, a `text/event-stream` URL. Read here, with nothing
// heavy imported: store.ts (the flow's shape), `foldrun check` and the
// dashboard need it; the connection itself is the platform's
// (foldrun-platform/src/socket-triggers.ts), opened with the WebSocket
// tool's client (websocket-client.ts, FOL-681).
//
// The fields mean what the `transport: websocket` tool's do where they
// share a name: `url:`, `headers:`, `query:` (each `${SECRET}` filled by
// the platform from the vault, never over plain ws:// or http://),
// `protocols:`. `send:` is the trigger's own: the messages written once
// the socket opens (a subscribe frame, a gateway's identify).

import { refsIn, shownAddress } from "./websocket-spec.ts";

/** What the platform holds, read off the flow file. Plain JSON. */
export interface SocketTriggerSpec {
  /** websocket (the default) or sse. */
  protocol: "websocket" | "sse";
  /** The address as written, `${…}` placeholders and all. */
  url: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  /** Sec-WebSocket-Protocol values to offer (websocket only). */
  protocols: string[];
  /** Messages sent, in order, each time the socket opens (websocket only). */
  send: string[];
  /** The secrets `headers:`, `query:` and `send:` name. */
  secrets: string[];
}

/**
 * The bounds a held connection keeps. Documented constants, not prices
 * (flows.md, "trigger: websocket"): a stranger's server must not be able to
 * push past them, and an account's flow must not be able to start runs
 * faster than a person could read why.
 */
export const SOCKET_TRIGGER_LIMITS = {
  /** The most one message (a WebSocket message, an SSE event's data) may be;
   *  a WebSocket past it is closed (1009), an SSE event past it is dropped. */
  maxMessageBytes: 256 * 1024,
  /** Runs one connection may start in a minute; a message past it is
   *  written down as throttled and starts nothing. */
  startsPerMinute: 30,
  /** Messages one connection may receive in a minute, started or not;
   *  past it the connection is closed and reopened after the backoff. */
  messagesPerMinute: 600,
  /** Messages admitted and waiting to become runs, one at a time per flow;
   *  past it a message is written down as throttled — never an unbounded
   *  queue. */
  pendingDeliveries: 20,
  /** `send:` — at most this many messages, each at most sendBytes. */
  sendMessages: 10,
  sendBytes: 16 * 1024,
  /** Reconnect backoff: the first wait, the longest, and how long a
   *  connection must stay up before the next drop starts from the first. */
  backoffFirstMs: 1_000,
  backoffMaxMs: 5 * 60_000,
  stableAfterMs: 60_000,
  /** The opening request (handshake, or the SSE answer's headers) must be
   *  over within this. */
  openTimeoutMs: 15_000,
} as const;

/** A Sec-WebSocket-Protocol value: an HTTP token (RFC 6455 §4.1). */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** The fields only this trigger reads. */
export const SOCKET_TRIGGER_FIELDS = ["protocol", "headers", "query", "protocols", "send"] as const;

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strMap = (v: unknown): Record<string, string> =>
  isMap(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined && typeof x !== "object").map(([k, x]) => [k, String(x)])) : {};

function protocolsOf(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  return list.map((p) => String(p).trim()).filter(Boolean);
}

/** `send:` as the messages written: a string as it is, an object or a
 *  list as its JSON (a subscribe frame is usually JSON). */
function sendOf(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((m) => (typeof m === "string" ? m : JSON.stringify(m)));
}

function protocolOf(raw: unknown): "websocket" | "sse" | null {
  if (raw === undefined || raw === null || raw === "") return "websocket";
  const v = String(raw).trim().toLowerCase();
  return v === "websocket" || v === "sse" ? v : null;
}

/** The connection a `trigger: websocket` flow asks for, or null for any
 *  other trigger. A spec with problems is still returned (the platform
 *  refuses it by socketTriggerProblems, saying why on the flow page). */
export function socketTriggerOf(data: Record<string, unknown>): SocketTriggerSpec | null {
  if (data.trigger !== "websocket") return null;
  const protocol = protocolOf(data.protocol) ?? "websocket";
  const headers = strMap(data.headers);
  const query = strMap(data.query);
  const send = protocol === "websocket" ? sendOf(data.send) : [];
  return {
    protocol,
    url: typeof data.url === "string" ? data.url.trim() : "",
    headers,
    query,
    protocols: protocol === "websocket" ? protocolsOf(data.protocols).filter((p) => TOKEN.test(p)) : [],
    send,
    secrets: refsIn([...Object.values(headers), ...Object.values(query), ...send]),
  };
}

/**
 * What `foldrun check` says about a flow's socket fields — each a sentence,
 * an error (flow frontProblems): the platform refuses to open the same.
 * Empty for a flow that is not `trigger: websocket` and names none of them.
 */
export function socketTriggerProblems(data: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (data.trigger !== "websocket") {
    const stray = SOCKET_TRIGGER_FIELDS.filter((k) => data[k] !== undefined);
    if (stray.length) out.push(`${stray.join(", ")}: only trigger: websocket reads ${stray.length === 1 ? "it" : "them"} — this flow's trigger is ${typeof data.trigger === "string" ? data.trigger : "manual"}`);
    return out;
  }
  const protocol = protocolOf(data.protocol);
  if (!protocol) {
    out.push(`protocol: ${String(data.protocol).slice(0, 40)} — the values are websocket (the default) and sse`);
    return out;
  }
  const url = typeof data.url === "string" ? data.url.trim() : "";
  if (!url) {
    out.push(protocol === "sse"
      ? "trigger: websocket with protocol: sse needs url: — the https:// address that answers text/event-stream"
      : "trigger: websocket needs url: — the wss:// (or ws://) address the platform holds open");
    return out;
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase();
  const secure = protocol === "sse" ? scheme === "https" : scheme === "wss";
  const plain = protocol === "sse" ? scheme === "http" : scheme === "ws";
  if (!secure && !plain) out.push(protocol === "sse"
    ? `url: ${scheme ? `${scheme}://` : "this"} is not an event-stream address — write https:// (or http://)`
    : `url: ${scheme ? `${scheme}://` : "this"} is not a WebSocket address — write wss:// (or ws://); for a text/event-stream URL add protocol: sse`);
  if (refsIn([url]).length) out.push(`url: names ${refsIn([url]).join(", ")} — a secret is filled in query:, headers: or send:, never in url:`);
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url)) out.push("url: carries a user:password — a credential goes in headers: or query: as ${NAME}, never in the address");
  for (const k of ["headers", "query"] as const) {
    const v = data[k];
    if (v !== undefined && v !== null && !isMap(v)) out.push(`${k}: is a map of name: value — e.g. ${k === "headers" ? "authorization: Bearer ${TOKEN}" : "token: ${TOKEN}"}`);
    else if (isMap(v)) for (const [n, x] of Object.entries(v)) if (x !== null && typeof x === "object") out.push(`${k}: ${n.slice(0, 40)} is a list or a map — each value is one string`);
  }
  // Header names are one name whatever their case: two spellings would leave
  // which one is sent to their order in the file.
  if (isMap(data.headers)) {
    const seen = new Map<string, string>();
    // (Those sent: a null value is no header.)
    for (const n of Object.keys(strMap(data.headers))) {
      const low = n.toLowerCase();
      if (seen.has(low)) out.push(`headers: ${seen.get(low)!.slice(0, 40)} and ${n.slice(0, 40)} are the same header — write it once`);
      else seen.set(low, n);
    }
  }
  const spec = socketTriggerOf(data)!;
  if (plain && spec.secrets.length) out.push(`${spec.secrets.join(", ")} would go over plain ${scheme}:// — a secret goes only over ${protocol === "sse" ? "https" : "wss"}://`);
  if (protocol === "sse") {
    if (data.protocols !== undefined) out.push("protocols: is a WebSocket's subprotocol list — an SSE stream (protocol: sse) has none");
    if (data.send !== undefined) out.push("send: is written on an open WebSocket — an SSE stream (protocol: sse) is read only");
  } else {
    for (const p of protocolsOf(data.protocols)) if (!TOKEN.test(p)) out.push(`protocols: "${p.slice(0, 40)}" is not a protocol name (letters, digits and -._~ only)`);
    if (spec.send.length > SOCKET_TRIGGER_LIMITS.sendMessages) out.push(`send: ${spec.send.length} messages — at most ${SOCKET_TRIGGER_LIMITS.sendMessages}`);
    for (const m of spec.send) if (Buffer.byteLength(m, "utf8") > SOCKET_TRIGGER_LIMITS.sendBytes) out.push(`send: a message of ${Buffer.byteLength(m, "utf8")} bytes — each at most ${SOCKET_TRIGGER_LIMITS.sendBytes}`);
  }
  return out;
}

/** The address as shown on a page or in a log: never the query, never a
 *  user:password. */
export function shownSocketUrl(spec: Pick<SocketTriggerSpec, "url">): string {
  return shownAddress(spec.url);
}
