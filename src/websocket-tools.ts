// WebSocket as a tool (`transport: websocket`, FOL-681).
//
//   ---
//   transport: websocket
//   name: prices
//   url: wss://stream.example.com/v1
//   headers:
//     Authorization: Bearer ${PRICES_TOKEN}
//   protocols: [v1.json]          # optional Sec-WebSocket-Protocol offer
//   timeout: 30                   # optional: the most one call waits, seconds
//   ---
//
// Two tools: `<tool>_send` sends a message, and may wait for a reply that
// matches (a substring, or a JSON field's value); `<tool>_read` returns the
// messages that arrived since the last read, waiting a little for the first.
// The socket opens at the first call and closes when the agent finishes.
//
// A WebSocket tool is an HTTP API with one address, as a GraphQL tool is: the
// same ApiSpec, so the same `${SECRET}` resolution, the same egress grant for
// the URL's host, `rate:`, `timeout:` and the tool's name in `limits:`. What
// differs is the connection:
//
//   - In a sandbox with the egress proxy, the opening request goes through
//     its forward door (HTTPS_PROXY): for a host a secret is granted to, the
//     proxy ends TLS and fills `${NAME}` in the URL and headers, so a bound
//     secret never enters the sandbox; any other host is a tunnel the proxy
//     refuses when it resolves inward. Frames after the handshake are piped
//     unread, so a secret can ride in the URL, the query or a header — never
//     in a message.
//   - On a host that guards tenant URLs (a platform), the platform's own
//     guarded connection (platform.connectUntrusted): private and internal
//     addresses refused by name, by IP literal and at connect time.
//   - Anywhere else (a laptop), straight to the host.
//
// A secret goes only over wss://. Every limit is held per call and per step:
// one message at most 1 MiB (a frame announcing more closes the socket before
// it is read: websocket-client.ts), the unread messages at most 500 / 8 MiB
// (the oldest go, counted), a call waits at most the tool's `timeout:`
// (default 30 s, never past 120 s), a read returns at most 100 messages, and
// a step opens the socket at most 5 times. What a server sends back is shown
// with every secret value this process holds masked.

import { z } from "zod";
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type net from "node:net";
import type { ApiSpec } from "./store.ts";
import { previewOrKeep, type KeepIn } from "./tool-output.ts";
import { materializeCurrent, secretSites } from "./secrets.ts";
import { siteCovers } from "./network.ts";
import { isProxyEnvName } from "./env-names.ts";
import { EGRESS_ENV } from "./egress.ts";
import { TEST_MODE_ENV, WITHHELD } from "./test-mode.ts";
import { redactionList, scrubberOf } from "./echo-mask.ts";
import { platform, guardsUntrustedUrls } from "./platform.ts";
import { openWebSocket, proxiedSocket, directSocket, type WsConnection, type CloseInfo } from "./websocket-client.ts";
import { refsIn, SECRET_REF, shownAddress, type WebsocketSpec } from "./websocket-spec.ts";

export type { WebsocketSpec } from "./websocket-spec.ts";

/** The most one message may be, either way. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;
/** Unread messages kept per socket: past either, the oldest go (counted). */
export const INBOX_MAX_MESSAGES = 500;
export const INBOX_MAX_BYTES = 8 * 1024 * 1024;
/** The most one call waits, unless the tool's `timeout:` says less. */
export const DEFAULT_WAIT_S = 30;
/** Never past this, whatever `timeout:` says. */
export const MAX_WAIT_S = 120;
/** What a read returns by default, and at most. */
export const READ_DEFAULT = 20;
export const READ_MAX = 100;
/** How often one step may open the socket (a server that keeps closing it
 *  is not reconnected for ever). */
export const MAX_OPENS = 5;
/** No call for this long: the socket is closed (opened again on the next). */
const IDLE_CLOSE_MS = 10 * 60 * 1000;
/** The handshake's own clock. */
const HANDSHAKE_MS = 15_000;

/** What a reply or a read waits for: a substring, or a JSON field. */
export interface Match {
  contains?: string;
  /** `$.a.b[0].c` — a JSON field of the message. With `equals`, the field
   *  must equal it; without, it must be there. */
  path?: string;
  equals?: string | number | boolean | null;
}

type Step = string | number;

/** `$.a["b c"][0]` → ["a", "b c", 0]; null for anything else (no filters,
 *  no wildcards, no recursion: one field, read in one pass). */
export function parsePath(path: string): Step[] | null {
  const p = path.trim();
  if (!p.startsWith("$")) return null;
  const steps: Step[] = [];
  let i = 1;
  while (i < p.length) {
    if (p[i] === ".") {
      const m = /^[A-Za-z_$][\w$-]*/.exec(p.slice(i + 1));
      if (!m) return null;
      steps.push(m[0]);
      i += 1 + m[0].length;
    } else if (p[i] === "[") {
      const rest = p.slice(i);
      const n = /^\[(\d{1,9})\]/.exec(rest);
      const q = /^\[(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\]/.exec(rest);
      if (n) {
        steps.push(Number(n[1]));
        i += n[0].length;
      } else if (q) {
        steps.push((q[1] ?? q[2] ?? "").replace(/\\(.)/g, "$1"));
        i += q[0].length;
      } else return null;
    } else return null;
  }
  return steps;
}

/** Why a match cannot be used, or null. */
export function matchProblem(m: Match | undefined): string | null {
  if (!m) return null;
  if (m.contains === undefined && m.path === undefined) return "give contains or path";
  if (m.equals !== undefined && m.path === undefined) return "equals needs path";
  if (m.path !== undefined && !parsePath(m.path)) return `${m.path} is not a path this tool reads — $.field, $.a.b, $["key"], $.list[0]`;
  if (m.contains !== undefined && m.contains === "") return "contains is empty";
  return null;
}

/** Does this message match? Text only: a binary message never does. */
export function matches(m: Match, text: string, binary: boolean): boolean {
  if (binary) return false;
  if (m.contains !== undefined && !text.includes(m.contains)) return false;
  if (m.path !== undefined) {
    const steps = parsePath(m.path);
    if (!steps) return false;
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      return false;
    }
    for (const s of steps) {
      if (v === null || typeof v !== "object") return false;
      if (typeof s === "number") {
        if (!Array.isArray(v) || s >= v.length) return false;
        v = v[s];
      } else {
        if (Array.isArray(v) || !Object.prototype.hasOwnProperty.call(v, s)) return false;
        v = (v as Record<string, unknown>)[s];
      }
    }
    if (m.equals !== undefined) return v === m.equals;
  }
  return true;
}

/** HTTPS_PROXY / HTTP_PROXY for this URL, honouring NO_PROXY, or null.
 *  A proxy setting that is not a URL throws: never a quiet direct path
 *  round the operator's route (Codex r7). */
export function proxyFor(url: URL, env: Record<string, string | undefined>): URL | null {
  const raw = url.protocol === "wss:" ? env.HTTPS_PROXY ?? env.https_proxy : env.HTTP_PROXY ?? env.http_proxy;
  if (!raw) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port = url.port || (url.protocol === "wss:" ? "443" : "80");
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const entry of noProxy) {
    if (entry === "*") return null;
    // `[::1]:8443`, `host:8443`, a bare IPv6 literal, or a name: a port,
    // when one is written, must be the destination's (Codex r4).
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry) ?? (entry.split(":").length === 2 ? /^([^:]+):(\d+)$/.exec(entry) : null);
    const bare = m ? m[1]! : entry;
    if (m?.[2] && m[2] !== port) continue;
    if (host === bare || host === bare.replace(/^\*?\./, "") || (bare.startsWith(".") && host.endsWith(bare)) || (bare.startsWith("*.") && host.endsWith(bare.slice(1)))) return null;
  }
  try {
    return new URL(raw);
  } catch {
    throw new Error(`${url.protocol === "wss:" ? "HTTPS_PROXY" : "HTTP_PROXY"} is set but is not a URL — not opened`);
  }
}

interface Arrived {
  seq: number;
  data: Buffer;
  binary: boolean;
}

/** One message as the model reads it. */
function shown(a: Arrived): string {
  return a.binary ? `(binary, ${a.data.length} bytes, base64) ${a.data.toString("base64")}` : a.data.toString("utf8");
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type ToolReply = { content: { type: "text"; text: string }[]; isError: boolean };
const reply = (text: string, isError = false): ToolReply => ({ content: [{ type: "text" as const, text }], isError });

/**
 * One socket per tool per step: opened at the first call, read into an
 * inbox, closed by `close()` at the step's end (or after ten idle minutes).
 */
class Session {
  private conn: WsConnection | null = null;
  private opening: Promise<WsConnection> | null = null;
  private inbox: Arrived[] = [];
  private inboxBytes = 0;
  private seq = 0;
  dropped = 0;
  opens = 0;
  /** How the last socket ended, said once to the next call. */
  private ended: CloseInfo | null = null;
  private waiters = new Set<() => void>();
  private idle: NodeJS.Timeout | undefined;
  private shut = false;

  private readonly api: ApiSpec & { websocket: WebsocketSpec };
  private readonly env: Record<string, string>;
  private readonly log: string[];
  private readonly scope: { tenant: string; workspace?: string } | null;
  private readonly proxyEnv: Record<string, string | undefined>;

  // No parameter properties: Node runs this file in strip-only mode.
  constructor(
    api: ApiSpec & { websocket: WebsocketSpec },
    env: Record<string, string>,
    log: string[],
    scope: { tenant: string; workspace?: string } | null,
    proxyEnv: Record<string, string | undefined>,
  ) {
    this.api = api;
    this.env = env;
    this.log = log;
    this.scope = scope;
    this.proxyEnv = proxyEnv;
  }

  /** Every scrubber this session has made: one per open (a refreshed
   *  token is a new value, and an echo of the old one may still wait in the
   *  inbox), and the stored values' before the first refresh. */
  /** Every value this session sent, masked together, longest first. */
  private redactions: [string, string][][] = [];
  private masker: (text: string) => string = (t) => t;
  /** Masks every secret value this session has used, in what comes back. */
  mask = (text: string): string => this.masker(text);
  private addMask(values: Record<string, string>): void {
    this.redactions.push(redactionList(values, Object.keys(values)));
    this.masker = scrubberOf(this.redactions);
  }

  /** A call came: the idle clock starts again. */
  touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.conn?.open) {
        this.log.push(`closed after ${IDLE_CLOSE_MS / 60000} idle minutes`);
        this.conn.close(1000, "idle");
      }
    }, IDLE_CLOSE_MS);
    this.idle.unref();
  }

  get open(): boolean {
    return !!this.conn?.open;
  }

  /** The step is over: nothing is read, sent or opened after (Codex r6). */
  get over(): boolean {
    return this.shut;
  }

  get pending(): number {
    return this.inbox.length;
  }

  /** The close the next answer should mention, once. */
  takeEnded(): CloseInfo | null {
    const e = this.ended;
    this.ended = null;
    return e;
  }

  async ensureOpen(): Promise<WsConnection> {
    if (this.shut) throw new Error("the agent's turn is over; the socket is closed");
    this.touch();
    // An open still settling (its first frames) is waited for, not skipped.
    if (this.opening) return this.opening;
    if (this.conn?.open) return this.conn;
    if (this.opens >= MAX_OPENS) {
      throw new Error(`the socket was opened ${MAX_OPENS} times in this run and closed each time — not opened again`);
    }
    this.opens++;
    this.opening = this.connect().finally(() => (this.opening = null));
    return this.opening;
  }

  private async connect(): Promise<WsConnection> {
    const api = this.api;
    const started = Date.now();
    // Every name the tool file wrote, as parsed — the runner may already
    // have put an unbound one's value into the headers (Codex r1).
    // Only those: a value the runner already filled may itself hold `${…}`
    // text, which is never read as another name (Codex r4).
    const names = [...new Set(api.websocket.secrets ?? refsIn([...Object.values(api.headers), ...Object.values(api.query)]))];
    // The process's own settings are never a tool's secret: a name that is
    // a proxy setting or foldrun's own (FOLDRUN_*) is not filled from the
    // environment, so a missing vault entry cannot become the lease's
    // credential in a stranger's header (Codex r2).
    const infra = names.filter((n) => isProxyEnvName(n) || n.startsWith("FOLDRUN_"));
    if (infra.length) throw new Error(`${infra.join(", ")} ${infra.length === 1 ? "is" : "are"} this process's own setting${infra.length === 1 ? "" : "s"}, never a tool's secret — give the secret another name`);
    // In a sandbox the runner says which names the step holds: any other
    // is not taken from the environment, where a model key or a script's
    // setting of the same name may sit (Codex r10).
    const granted = api.websocket.granted;
    const ungranted = granted ? names.filter((n) => !granted.includes(n)) : [];
    if (ungranted.length) throw new Error(`${ungranted.join(", ")} ${ungranted.length === 1 ? "is" : "are"} not a secret this agent holds — set ${ungranted.length === 1 ? "it" : "them"} (foldrun secrets set) and grant ${ungranted.length === 1 ? "it" : "them"} to the agent`);
    // Masked before anything can echo: a refresh that fails may repeat a
    // stored recipe's parts in its error (Codex r1).
    const stored: Record<string, string> = {};
    for (const n of names) if (typeof this.env[n] === "string" && this.env[n] !== `\${${n}}`) stored[n] = this.env[n]!;
    if (Object.keys(stored).length) this.addMask(stored);

    let url: URL;
    try {
      url = new URL(api.base);
    } catch {
      throw new Error("url: is not a URL");
    }
    if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error(`url: ${url.protocol}// is not a WebSocket address — ws:// or wss://`);
    if (url.username || url.password) throw new Error("url: carries a user:password — a credential goes in headers: or query: as ${NAME}, never in the address");
    if (url.protocol === "ws:" && names.length) throw new Error(`${names.join(", ")} would go over plain ws:// — a secret goes only over wss://`);
    // In-process, with the vault at hand: a secret bound to sites goes only
    // to them, as the Test button holds it (Codex r1). In a sandbox the
    // proxy holds the binding and the vault is not here.
    let boundSites: Record<string, string[]> | null = null;
    if (this.scope && names.length) {
      const bound = (boundSites = secretSites(this.scope.tenant, names, this.scope.workspace));
      const off = Object.entries(bound).filter(([, sites]) => !sites.some((site) => siteCovers(site, url.hostname))).map(([n]) => n);
      if (off.length) throw new Error(`${off.join(", ")} ${off.length === 1 ? "is" : "are"} bound to other sites than ${url.hostname} — not opened`);
    }

    // Per open, as sendRequest does per call: an oauth2 recipe becomes a
    // fresh access token here, never a recipe in a header.
    const mine: Record<string, string> = {};
    for (const n of names) if (typeof this.env[n] === "string") mine[n] = this.env[n]!;
    // Only this tool's own secrets are refreshed here: another tool's
    // recipe, and whatever its refresh might say, stays out (Codex r2).
    let live: Record<string, string>;
    try {
      live = await materializeCurrent(mine, this.scope);
    } catch {
      // What a token endpoint says may hold a token newer than any this
      // session can mask (rotated by another run): not repeated (Codex r3).
      throw new Error(`${names.join(", ")} could not be refreshed — sign in again (foldrun secrets) and retry`);
    }
    if (this.shut) throw new Error("the agent's turn is over; the socket is closed");
    // A test run withholds a secret from the sandbox; with a lease the
    // proxy holds it and fills its placeholder, as it does for the http
    // tools (runner: apiValues) — never the word TEST_MODE_WITHHELD on the
    // wire (Codex r6).
    if (this.proxyEnv[EGRESS_ENV]) for (const n of names) if (live[n] === WITHHELD) live[n] = `\${${n}}`;
    // Only real values are masked: a `${NAME}` the proxy fills is not one.
    const real: Record<string, string> = {};
    for (const n of names) if (typeof live[n] === "string" && live[n] !== `\${${n}}`) real[n] = live[n]!;
    if (Object.keys(real).length) this.addMask(real);
    const fill = (v: string) => v.replace(SECRET_REF, (whole, n: string) => (names.includes(n) && typeof live[n] === "string" ? live[n]! : whole));

    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(api.query)) url.searchParams.set(k, (query[k] = fill(v)));
    // Each header from its template, filled once — unless a name in it is
    // not in this environment, when the value the runner already filled
    // is sent as it is, never filled again (Codex r4, r5).
    const headers: Record<string, string> = {};
    const templates = api.websocket.headers ?? api.headers;
    for (const [k, filled] of Object.entries(api.headers)) {
      const t = templates[k] ?? filled;
      headers[k] = refsIn([t]).every((n) => names.includes(n) && typeof live[n] === "string") ? fill(t) : filled;
    }
    // On a host that guards tenant URLs, its guard and nothing else — an
    // ambient HTTPS_PROXY there must not stand in for it (Codex r1). The
    // egress proxy is a sandbox's door, where no platform guard runs.
    const guarded = guardsUntrustedUrls();
    // In a sandbox (a lease), NO_PROXY's exceptions are for the sandbox's
    // own clients: a tenant's address always goes to the proxy, which
    // refuses an inward one (Codex r2).
    const leased = !!this.proxyEnv[EGRESS_ENV];
    const proxy = guarded ? null : proxyFor(url, leased ? { ...this.proxyEnv, NO_PROXY: "", no_proxy: "" } : this.proxyEnv);
    // A name still written `${NAME}` is the proxy's to fill: only its
    // forward door can, and only for this host over TLS. (Read before the
    // query is encoded: the proxy reads `%24%7BNAME%7D` as the name too.)
    // Judged by name against what this environment holds, never by `${…}`
    // text in a sent value (a stored value may hold such text, Codex r5).
    const unfilled = names.filter((n) => typeof live[n] !== "string" || live[n] === `\${${n}}`);
    // Only foldrun's egress proxy (a lease) fills a placeholder: an ordinary
    // CONNECT proxy tunnels the TLS and would send it unfilled (Codex r8).
    if (unfilled.length && !(proxy && leased)) {
      throw new Error(
        `${unfilled.join(", ")} ${unfilled.length === 1 ? "is" : "are"} not set here, and no egress proxy can fill ${unfilled.length === 1 ? "it" : "them"} for ${url.host} — ` +
          `set ${unfilled.length === 1 ? "it" : "them"} (foldrun secrets set) or bind ${unfilled.length === 1 ? "it" : "them"} to ${url.hostname} (foldrun secrets sites NAME ${url.hostname})`,
      );
    }
    // A sandbox with a lease and no forward door (a browsing step's): no way
    // out the proxy would check — not opened (Codex r3).
    if (leased && !proxy && !guarded) throw new Error("this agent's sandbox has no egress door a WebSocket can open through — not opened");
    let socket: () => Promise<net.Socket>;
    if (guarded) {
      if (!platform.connectUntrusted) throw new Error("this install guards the addresses it calls and has no guarded WebSocket connection — not opened");
      const connect = platform.connectUntrusted.bind(platform);
      // Bound as the Test button says it: a site-bound secret in the
      // request (with the vault at hand), else any real value (Codex r3).
      const bound = boundSites ? Object.keys(boundSites).length > 0 : Object.keys(real).length > 0;
      socket = () => connect(url.href, { timeoutMs: HANDSHAKE_MS, bound });
    } else if (proxy) socket = () => proxiedSocket(url, proxy, HANDSHAKE_MS);
    else socket = () => directSocket(url, HANDSHAKE_MS);

    const shownUrl = shownAddress(url.href);
    let conn: WsConnection;
    try {
      conn = await openWebSocket({ url: url.href, headers, protocols: api.websocket.protocols, timeoutMs: HANDSHAKE_MS, maxMessageBytes: MAX_MESSAGE_BYTES, socket, cancelled: () => this.shut, mask: this.mask });
    } catch (err) {
      let message = this.mask(err instanceof Error ? err.message : String(err));
      // The proxy ends TLS for some hosts (a granted one, a run held to its
      // hosts): a plain ws:// handshake cannot pass there.
      if (proxy && url.protocol === "ws:") message += " — through the egress proxy a plain ws:// address passes only where the proxy tunnels unread; use wss://";
      this.log.push(`open ${shownUrl} → error: ${message.slice(0, 200)}`);
      throw new Error(message);
    }
    if (this.shut) {
      conn.destroy(1001, "the agent's turn is over");
      throw new Error("the agent's turn is over; the socket is closed");
    }
    conn.unref();
    this.log.push(`open ${shownUrl} → 101${conn.protocol ? ` (${conn.protocol})` : ""} (${Date.now() - started}ms)`);
    // Both listeners before anything is read, and the session owns the
    // socket from here: a close at the step's end reaches it (Codex r5).
    conn.on("message", (data: Buffer, binary: boolean) => this.arrive(data, binary));
    conn.on("close", (info: CloseInfo) => {
      if (this.conn === conn) this.conn = null;
      // Masked now, with this connection's values among the scrubbers.
      this.ended = { ...info, reason: this.mask(info.reason) };
      this.log.push(`closed ${info.code} by ${info.by}${info.reason ? ` (${this.mask(info.reason).slice(0, 120)})` : ""}`);
      this.wake();
    });
    this.conn = conn;
    // Frames that came with the 101 are read on the next turn: let them in
    // first, so a send's reply is never one the server sent before it
    // (Codex r4). Callers meanwhile wait on `opening`.
    await new Promise<void>((r) => setImmediate(r));
    if (this.shut) {
      conn.destroy(1001, "the agent's turn is over");
      throw new Error("the agent's turn is over; the socket is closed");
    }
    return conn;
  }

  private arrive(data: Buffer, binary: boolean): void {
    if (this.shut) return;
    this.inbox.push({ seq: ++this.seq, data, binary });
    this.inboxBytes += data.length;
    while (this.inbox.length > INBOX_MAX_MESSAGES || this.inboxBytes > INBOX_MAX_BYTES) {
      const gone = this.inbox.shift()!;
      this.inboxBytes -= gone.data.length;
      this.dropped++;
    }
    this.wake();
  }

  private wake(): void {
    for (const w of [...this.waiters]) w();
  }

  /**
   * Wait up to `ms` for a message after `after` that `pred` takes, and hand
   * it to `claim` in the same turn it is found — so two calls waiting for the
   * same reply never both get it (Codex r1). Each message is looked at once
   * per wait, however often the wait wakes. Null at the deadline, or when the
   * socket ends first.
   */
  async waitFor<T>(pred: (a: Arrived) => boolean, ms: number, after: number, claim: (a: Arrived) => T): Promise<T | null> {
    const deadline = Date.now() + ms;
    let seen = after;
    for (;;) {
      for (const a of this.inbox) {
        if (a.seq <= seen) continue;
        seen = a.seq;
        if (pred(a)) return claim(a);
      }
      if (!this.conn?.open) return null;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          this.waiters.delete(done);
          resolve();
        };
        const t = setTimeout(done, left);
        this.waiters.add(done);
      });
    }
  }

  get lastSeq(): number {
    return this.seq;
  }

  /** Take messages from the front of the inbox, up to and including `upTo`
   *  (by seq), at most `max`. */
  take(max: number, upTo = Infinity): Arrived[] {
    const out: Arrived[] = [];
    while (out.length < max && this.inbox.length && this.inbox[0]!.seq <= upTo) {
      const a = this.inbox.shift()!;
      this.inboxBytes -= a.data.length;
      out.push(a);
    }
    return out;
  }

  /** Take one message out of the inbox, wherever it is. */
  remove(a: Arrived): void {
    const i = this.inbox.indexOf(a);
    if (i >= 0) {
      this.inbox.splice(i, 1);
      this.inboxBytes -= a.data.length;
    }
  }

  close(): void {
    this.shut = true;
    clearTimeout(this.idle);
    this.inbox = [];
    this.inboxBytes = 0;
    this.wake();
    if (this.conn?.open) this.conn.close(1001, "the agent's turn is over");
  }
}

/** The zod shape of a match, for both tools. */
const matchShape = z
  .object({
    contains: z.string().optional().describe("The message's text contains this"),
    path: z.string().optional().describe('A JSON field of the message: $.type, $.data.id, $["key"], $.items[0]'),
    equals: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional().describe("With path: the field equals this; without equals, the field only has to be there"),
  })
  .describe("Which message: one whose text contains `contains`, and/or whose JSON field at `path` equals `equals`");

/**
 * The tools of one `transport: websocket` tool: `<tool>_send` and
 * `<tool>_read`, sharing one socket for the step. `close()` ends it.
 */
export function websocketTools(
  api: ApiSpec & { websocket: WebsocketSpec },
  env: Record<string, string>,
  takeRate: () => Promise<number>,
  log: string[],
  names: { send: string; read: string },
  keepIn?: KeepIn,
  scope: { tenant: string; workspace?: string } | null = null,
  /** Where HTTPS_PROXY / NO_PROXY are read: the process's own, unless a test says. */
  proxyEnv: Record<string, string | undefined> = process.env,
): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK types its own list this way
  tools: { def: SdkMcpToolDefinition<any>; name: string; method: string }[];
  promptLines: string[];
  close: () => void;
  /** The runner says this step is a test run (Codex r3). */
  setTestRun: (on: boolean) => void;
} {
  const session = new Session(api, env, log, scope, proxyEnv);
  // A test run, as the environment says (a sandbox) or the runner does
  // once it knows (in-process: the tools are built before it decides).
  let testRun = env[TEST_MODE_ENV] === "1" || proxyEnv[TEST_MODE_ENV] === "1";
  const ceiling = Math.min(api.timeout && api.timeout > 0 ? api.timeout : DEFAULT_WAIT_S, MAX_WAIT_S);
  const waitOf = (asked: number | undefined, fallback: number) =>
    Math.max(0, Math.min(typeof asked === "number" && Number.isFinite(asked) ? asked : fallback, ceiling)) * 1000;
  const auth = "Authentication is added automatically — never ask the user for credentials.";
  const label = `${api.name}`;
  const keep = (text: string) => previewOrKeep(text, keepIn, `${label}-ws`);

  /** The trailer every answer ends with: what is waiting, what was lost, how the socket stands. */
  const status = (): string => {
    const lines: string[] = [];
    if (session.pending) lines.push(`${plural(session.pending, "more message")} waiting — read ${session.pending === 1 ? "it" : "them"} with \`${names.read}\`.`);
    if (session.dropped) {
      lines.push(`${plural(session.dropped, "message")} dropped unread so far: the socket keeps the newest ${INBOX_MAX_MESSAGES} messages (${INBOX_MAX_BYTES / 1024 / 1024} MiB) — read more often.`);
    }
    const ended = session.takeEnded();
    if (ended) {
      lines.push(
        `The socket closed: ${ended.code}${ended.reason ? ` ${session.mask(ended.reason).slice(0, 200)}` : ""} (${ended.by === "server" ? "the server closed it" : ended.by === "lost" ? "the connection dropped" : "closed here"}). ` +
          (session.opens < MAX_OPENS ? "The next call opens it again." : "It will not be opened again in this run."),
      );
    }
    return lines.length ? `\n\n${lines.join("\n")}` : "";
  };

  const list = (items: Arrived[]): string => items.map((a, i) => `[${i + 1}] ${session.mask(shown(a))}`).join("\n");

  const send = tool(
    names.send,
    `Send one message on the ${api.name} WebSocket. ${api.description} ` +
      `The socket opens at the first call and stays open until the agent finishes. Give \`wait_for\` to wait for a reply that matches ` +
      `(up to ${ceiling}s); without it the call returns once the message is sent, and replies wait for \`${names.read}\`. ${auth}` +
      (api.rate ? ` Rate limit: ${api.rate.count} per ${api.rate.perSec === api.rate.count ? "second" : `${Math.round(api.rate.count / api.rate.perSec)}s`}; a send over it waits its turn.` : "") +
      (api.guide ? `\n\nHow to use it (from its tool.md):\n${api.guide}` : ""),
    {
      message: z.string().describe("The message: text as is (write JSON as a string), or base64 with base64: true"),
      base64: z.boolean().optional().describe("The message is base64: sent as a binary message"),
      wait_for: matchShape.optional(),
      timeout: z.number().optional().describe(`Seconds to wait for wait_for's reply (at most ${ceiling})`),
    },
    async (args) => {
      if (session.over) return reply("Refused: the agent's turn is over; the socket is closed", true);
      const problem = matchProblem(args.wait_for);
      if (problem) return reply(`Refused: wait_for — ${problem}`, true);
      // Base64 that does not read cleanly would send other bytes than meant.
      if (args.base64 && !(args.message.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(args.message))) return reply("Refused: message is not valid base64 (A–Z a–z 0–9 + /, padded with = to a multiple of 4) — nothing sent", true);
      const payload = args.base64 ? Buffer.from(args.message, "base64") : Buffer.from(args.message, "utf8");
      if (payload.length > MAX_MESSAGE_BYTES) return reply(`Refused: the message is ${payload.length} bytes; one message is at most ${MAX_MESSAGE_BYTES}`, true);
      // A test run sends nothing that could change something: frames go
      // unread past the proxy, so its test rules cannot hold them (Codex r2).
      if (testRun) {
        log.push("test: send refused");
        return reply(`Refused in a test run: a message could change something on the server, and a test run sends none. \`${names.read}\` still reads.`, true);
      }
      // The rate's turn first, then the socket: a send that waited long
      // must not find the socket its wait let go idle (Codex r2).
      const waited = await takeRate();
      let conn: WsConnection;
      try {
        conn = await session.ensureOpen();
      } catch (err) {
        return reply(`Could not open the WebSocket: ${session.mask(err instanceof Error ? err.message : String(err))}${status()}`, true);
      }
      const mark = session.lastSeq;
      let written: Promise<void>;
      try {
        if (!conn.open) throw new Error("the socket closed before the message could be sent");
        written = conn.send(payload, !!args.base64);
      } catch (err) {
        log.push(`send → error: ${err instanceof Error ? err.message : String(err)}`);
        return reply(`Not sent: ${session.mask(err instanceof Error ? err.message : String(err))}${status()}`, true);
      }
      const ms = waitOf(args.timeout, ceiling);
      // One deadline for the whole call: the flush and the reply share it (Codex r11).
      const deadline = Date.now() + ms;
      // "Sent" only once the socket has handed it on; a write that fails is
      // said as uncertain, never as sent (Codex r10).
      let timer: NodeJS.Timeout | undefined;
      const flushed = await Promise.race([
        written.then(() => "ok" as const, (err: unknown) => err instanceof Error ? err.message : String(err)),
        new Promise<"slow">((r) => (timer = setTimeout(() => r("slow"), ms))),
      ]);
      clearTimeout(timer);
      if (flushed === "slow") {
        log.push(`send ${payload.length} B → still queued after ${(ms / 1000).toFixed(0)}s`);
        return reply(`Queued (${payload.length} bytes), but the connection has not taken it within ${(ms / 1000).toFixed(0)}s — it may or may not reach the server.${status()}`, true);
      }
      if (flushed !== "ok") {
        log.push(`send → write failed: ${flushed}`);
        return reply(`Not confirmed: the connection failed while the message was being written (${session.mask(flushed)}) — it may or may not have reached the server.${status()}`, true);
      }
      log.push(`send ${payload.length} B${waited >= 1000 ? ` [waited ${(waited / 1000).toFixed(1)}s for rate limit]` : ""}`);
      if (!args.wait_for) return reply(`Sent (${payload.length} bytes).${status()}`);
      const m = args.wait_for;
      const hit = await session.waitFor((a) => matches(m, session.mask(a.data.toString("utf8")), a.binary), Math.max(0, deadline - Date.now()), mark, (a) => {
        session.remove(a);
        return a;
      });
      if (!hit) {
        log.push(`wait → no match in ${(ms / 1000).toFixed(0)}s`);
        return reply(`Sent (${payload.length} bytes), but no reply matched within ${(ms / 1000).toFixed(0)}s.${status()}`, true);
      }
      return reply(keep(`Sent (${payload.length} bytes). The reply that matched:\n${session.mask(shown(hit))}`) + status());
    },
  );

  const read = tool(
    names.read,
    `Read the messages the ${api.name} WebSocket sent since the last read, oldest first (at most ${READ_MAX} at a time). ` +
      `Opens the socket if it is not open. With nothing waiting, waits up to \`wait\` seconds for the first; with \`until\`, ` +
      `waits for a message that matches and returns everything up to it. ${auth}`,
    {
      max: z.number().int().optional().describe(`How many messages at most (default ${READ_DEFAULT}, at most ${READ_MAX})`),
      wait: z.number().optional().describe(`Seconds to wait when nothing has arrived yet (default 5, at most ${ceiling})`),
      until: matchShape.optional(),
    },
    async (args) => {
      if (session.over) return reply("Refused: the agent's turn is over; the socket is closed", true);
      const problem = matchProblem(args.until);
      if (problem) return reply(`Refused: until — ${problem}`, true);
      const max = Math.max(1, Math.min(args.max ?? READ_DEFAULT, READ_MAX));
      if (!session.pending && !session.open) {
        try {
          await session.ensureOpen();
        } catch (err) {
          return reply(`Could not open the WebSocket: ${session.mask(err instanceof Error ? err.message : String(err))}${status()}`, true);
        }
      } else session.touch(); // messages wait, or it is open: nothing new is opened
      const started = Date.now();
      let got: Arrived[];
      let note = "";
      if (args.until) {
        const m = args.until;
        const ms = waitOf(args.wait, ceiling);
        const taken = await session.waitFor((a) => matches(m, session.mask(a.data.toString("utf8")), a.binary), ms, 0, (hit) => {
          const upTo = session.take(max, hit.seq);
          return { upTo, reached: upTo.includes(hit) };
        });
        got = taken ? taken.upTo : session.take(max);
        if (!taken) note = `\nNo message matched within ${(ms / 1000).toFixed(0)}s.`;
        else if (!taken.reached) note = `\nThe message that matched is further on — read again.`;
      } else {
        got = session.pending ? session.take(max) : ((await session.waitFor(() => true, waitOf(args.wait, 5), 0, () => session.take(max))) ?? []);
      }
      log.push(`read ${got.length} (${Date.now() - started}ms)`);
      const head = got.length ? `${plural(got.length, "message")} (oldest first):\n${list(got)}` : "No messages.";
      return reply(keep(head + note) + status(), !!args.until && !!note && got.length === 0);
    },
  );

  const rateNote = api.rate ? ` Rate limit ${api.rate.count}/${Math.round(api.rate.count / api.rate.perSec)}s on sends — over it, they wait.` : "";
  return {
    tools: [
      { def: send, name: names.send, method: "POST" },
      { def: read, name: names.read, method: "GET" },
    ],
    promptLines: [
      `- **${api.name}** — ${api.description} WebSocket at \`${shownAddress(api.base).replace(/\?…$/, "")}\`: \`${names.send}\` sends a message ` +
        `(and may wait for a matching reply), \`${names.read}\` reads what arrived since the last read. The socket opens at the first call ` +
        `and closes when the agent finishes. Credentials are injected for you.${rateNote}`,
    ],
    close: () => session.close(),
    setTestRun: (on: boolean) => {
      testRun = testRun || on;
    },
  };
}
