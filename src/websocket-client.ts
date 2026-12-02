// A WebSocket client (RFC 6455), for the `transport: websocket` tool
// (websocket-tools.ts, FOL-681) and its tester.
//
// Written here rather than taken from a package because every limit a
// stranger's server could push past is ours to hold, and is held before a
// byte is kept: a frame announcing more than the message cap closes the
// socket (1009) before its payload is read; a message assembled from
// fragments counts every fragment against the same cap; a text message that
// is not UTF-8 closes it (1007); a masked server frame, a reserved bit
// (no extension is ever offered), a control frame over 125 bytes or
// fragmented, a continuation with nothing to continue, all close it (1002).
// Nothing is decompressed: permessage-deflate is never offered, so a small
// frame can never become a large message.
//
// The connection itself is the caller's: `socket` hands over one already
// made (a tunnel through the egress proxy's forward door, TLS on top of it;
// a connection the platform's SSRF guard made for the tester). Without it,
// a plain net/tls connection to the URL's host — a laptop.

import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";

/** RFC 6455 §1.3: appended to the key, hashed, base64 — the server's proof. */
const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** Control frames carry at most this (§5.5). */
const MAX_CONTROL = 125;
/** How much of a refused handshake's body is kept for the error. */
const REFUSAL_BODY = 2048;
/** How much of a refusal is read before it is masked and cut to
 *  REFUSAL_BODY: a secret echoed near the cut is whole when masked. */
const REFUSAL_READ = 64 * 1024;
/** How long a close waits for the server's own close frame. */
const CLOSE_WAIT_MS = 2000;
/** Bytes written and not yet taken by the server: past this, a send is
 *  refused and a pong flood ends the connection (a peer that stops reading
 *  must not fill this process's memory). */
const MAX_PENDING_WRITE = 4 * 1024 * 1024;
/** Frames one message may be split into: an unfinished message of empty
 *  continuations must not grow without its payload doing so. */
const MAX_FRAGMENTS = 1024;

export class WebSocketError extends Error {
  /** The HTTP status of a refused handshake, when there was one. */
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "WebSocketError";
    if (status !== undefined) this.status = status;
  }
}

export interface OpenOptions {
  /** ws:// or wss://, query included. */
  url: string;
  /** Masks the far end's words before they are cut short: a cut inside an
   *  echoed secret would leave a prefix no mask matches (Codex r11). */
  mask?: (text: string) => string;
  /** The opening request's own headers (an Authorization, a cookie). The
   *  handshake's headers (Upgrade, Sec-WebSocket-*) are ours and win. */
  headers: Record<string, string>;
  /** Sec-WebSocket-Protocol: what the client offers, in order. */
  protocols?: string[];
  /** The handshake must be over within this. */
  timeoutMs: number;
  /** The most one message may be, assembled (and so any one frame). */
  maxMessageBytes: number;
  /** A connection already made to the URL's host (TLS done, for wss://).
   *  Absent: connect directly. */
  socket?: () => Promise<net.Socket>;
  /** Asked once the connection is made, before the opening request (and
   *  its credentials) is written: true ends it there. */
  cancelled?: () => boolean;
}

/** Why a socket ended: the close code (1006 when no close frame came) and
 *  the reason the closing side gave. */
export interface CloseInfo {
  code: number;
  reason: string;
  /** Which side closed first, or "lost" for a connection that dropped. */
  by: "server" | "client" | "lost";
}

/** The port a URL names; its scheme's default only when none is written.
 *  Port 0 is no service: refused, never read as "the default" (Codex r8). */
function portOf(url: URL): number {
  if (url.port === "") return url.protocol === "wss:" ? 443 : 80;
  const n = Number(url.port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new WebSocketError(`port ${url.port} is not one a socket can open`);
  return n;
}

/** Connect straight to the URL's host: a laptop, a test. */
export function directSocket(url: URL, timeoutMs: number, lookup?: net.LookupFunction): Promise<net.Socket> {
  const secure = url.protocol === "wss:";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = portOf(url);
  return new Promise((resolve, reject) => {
    const s: net.Socket = secure
      ? tls.connect({ host, port, ...(net.isIP(host) ? {} : { servername: host }), ALPNProtocols: ["http/1.1"], ...(lookup ? { lookup } : {}) })
      : net.connect({ host, port, ...(lookup ? { lookup } : {}) });
    const timer = setTimeout(() => s.destroy(new WebSocketError(`no connection to ${url.host} within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
    s.once(secure ? "secureConnect" : "connect", () => {
      clearTimeout(timer);
      s.off("error", reject);
      resolve(s);
    });
    s.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * A tunnel to the URL's host through an HTTP proxy (CONNECT), TLS on top of
 * it for wss:// — the egress proxy's forward door. For a site a secret is
 * granted to, the proxy ends TLS itself (with the egress CA, which the
 * sandbox trusts) and fills `${NAME}` in the opening request; any other site
 * is a tunnel it does not read, refused when it resolves inward.
 */
export function proxiedSocket(url: URL, proxy: URL, timeoutMs: number): Promise<net.Socket> {
  // CONNECT is spoken in clear to the proxy (its credential with it): only
  // an http:// proxy, never a TLS one taken for plain.
  if (proxy.protocol !== "http:") return Promise.reject(new WebSocketError(`the proxy ${proxy.protocol}//${proxy.host} is not one this client speaks to — an http:// proxy only`));
  const secure = url.protocol === "wss:";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let port: number;
  let proxyPort: number;
  try {
    port = portOf(url);
    // The proxy's own port: 80 only when none is written, never for `:0`,
    // where its credential would go to whatever listens on 80 (Codex r9).
    proxyPort = portOf(proxy);
  } catch (err) {
    return Promise.reject(err);
  }
  const authority = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
  const headers: Record<string, string> = { host: authority };
  if (proxy.username || proxy.password) {
    headers["proxy-authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
  }
  return new Promise((resolve, reject) => {
    let done = false;
    /** The tunnel (and TLS on it) once the proxy handed one over: every
     *  failure after that ends it too. */
    let current: net.Socket | null = null;
    const fail = (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      current?.destroy();
      reject(err);
    };
    const req = http.request({
      host: proxy.hostname.replace(/^\[|\]$/g, ""),
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
    });
    const timer = setTimeout(() => {
      req.destroy();
      fail(new WebSocketError(`the egress proxy did not open a tunnel to ${authority} within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    req.once("error", fail);
    req.once("connect", (res, socket, head) => {
      current = socket;
      if (done) return void socket.destroy();
      if (res.statusCode !== 200) {
        // The proxy says why in a JSON body ({error: {message}}); read a little.
        const chunks: Buffer[] = [head];
        let size = head.length;
        const finish = () => {
          socket.destroy();
          const text = Buffer.concat(chunks).toString("utf8");
          let why = "";
          try {
            why = String((JSON.parse(text.slice(text.indexOf("{"))) as { error?: { message?: unknown } }).error?.message ?? "");
          } catch {
            why = text.replace(/\s+/g, " ").trim().slice(0, 300);
          }
          fail(new WebSocketError(`the egress proxy refused ${authority} (${res.statusCode})${why ? `: ${why}` : ""}`, res.statusCode));
        };
        socket.on("data", (c: Buffer) => {
          if (size < REFUSAL_BODY) chunks.push(c);
          size += c.length;
          if (size >= REFUSAL_BODY) finish();
        });
        socket.once("end", finish);
        socket.once("close", finish);
        socket.once("error", finish);
        return;
      }
      if (head.length) socket.unshift(head);
      if (!secure) {
        done = true;
        clearTimeout(timer);
        return resolve(socket);
      }
      // The identity checked is the destination's: its name (also sent as
      // SNI), or its IP literal (never sent as SNI) — not the proxy's.
      const t = tls.connect({ socket, host, ...(net.isIP(host) ? {} : { servername: host }), ALPNProtocols: ["http/1.1"] });
      current = t;
      t.once("secureConnect", () => {
        if (done) return void t.destroy();
        done = true;
        clearTimeout(timer);
        t.off("error", fail);
        resolve(t);
      });
      t.once("error", fail);
    });
    req.end();
  });
}

/**
 * Open a WebSocket: the connection, then the opening handshake (§4.1),
 * checked as §4.1 says a client must — 101, `Upgrade: websocket`,
 * `Connection: upgrade`, the accept key, no extension we did not offer
 * (none), a protocol only from those offered. Anything else is a
 * WebSocketError naming the status, with up to 2 KiB of the body the
 * server sent instead.
 */
export async function openWebSocket(opts: OpenOptions): Promise<WsConnection> {
  const url = new URL(opts.url);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new WebSocketError(`${url.protocol}// is not a WebSocket URL — ws:// or wss://`);
  portOf(url);
  const mask = opts.mask ?? ((t: string) => t);
  const started = Date.now();
  const socket = opts.socket ? await opts.socket() : await directSocket(url, opts.timeoutMs);
  if (opts.cancelled?.()) {
    socket.destroy();
    throw new WebSocketError("cancelled before the opening request was sent");
  }
  const left = Math.max(1000, opts.timeoutMs - (Date.now() - started));
  const key = crypto.randomBytes(16).toString("base64");
  const headers: Record<string, string> = {};
  const ours = new Set(["host", "upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions", "content-length", "transfer-encoding"]);
  for (const [k, v] of Object.entries(opts.headers)) if (!ours.has(k.toLowerCase())) headers[k] = v;
  headers.Host = url.host;
  headers.Upgrade = "websocket";
  headers.Connection = "Upgrade";
  headers["Sec-WebSocket-Key"] = key;
  headers["Sec-WebSocket-Version"] = "13";
  if (opts.protocols?.length) headers["Sec-WebSocket-Protocol"] = opts.protocols.join(", ");

  return new Promise<WsConnection>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      socket.destroy();
      reject(err);
    };
    let req: http.ClientRequest;
    try {
      req = http.request({
        method: "GET",
        path: `${url.pathname || "/"}${url.search}`,
        headers,
        // No agent: with one (even agent: false, a fresh one) Node ignores
        // createConnection and dials host:80 itself.
        createConnection: () => socket,
      });
    } catch (err) {
      // A header value Node will not write (a newline in it): refused
      // before a byte is sent, and the connection already made is ended.
      socket.destroy();
      return reject(new WebSocketError(`the opening request could not be written: ${err instanceof Error ? err.message : String(err)}`));
    }
    const timer = setTimeout(() => fail(new WebSocketError(`${url.host} did not finish the WebSocket handshake within ${Math.round(left / 1000)}s`)), left);
    req.once("error", fail);
    req.once("response", (res) => {
      // Anything but 101 is the answer: its status, and a little of its body.
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = () => {
        const body = mask(Buffer.concat(chunks).toString("utf8")).slice(0, REFUSAL_BODY);
        fail(new WebSocketError(`${url.host} answered ${res.statusCode} ${res.statusMessage ?? ""}`.trimEnd() + (body.trim() ? ` — ${body.trim()}` : ""), res.statusCode));
      };
      res.on("data", (c: Buffer) => {
        if (size < REFUSAL_READ) chunks.push(c);
        size += c.length;
        if (size >= REFUSAL_READ) {
          res.destroy();
          finish();
        }
      });
      res.once("end", finish);
      res.once("error", finish);
      res.once("close", finish);
    });
    req.once("upgrade", (res, upgraded: net.Socket, head: Buffer) => {
      if (settled) return void upgraded.destroy();
      const h = res.headers;
      const expect = crypto.createHash("sha1").update(key + ACCEPT_GUID).digest("base64");
      const problem =
        res.statusCode !== 101 ? `answered ${res.statusCode} to the upgrade`
        : String(h.upgrade ?? "").toLowerCase() !== "websocket" ? "did not answer Upgrade: websocket"
        : !String(h.connection ?? "").toLowerCase().split(",").some((p) => p.trim() === "upgrade") ? "did not answer Connection: Upgrade"
        : h["sec-websocket-accept"] !== expect ? "answered the wrong Sec-WebSocket-Accept — not a WebSocket server"
        : h["sec-websocket-extensions"] ? `turned on an extension the client did not offer (${mask(String(h["sec-websocket-extensions"])).slice(0, 60)})`
        : null;
      const protocol = typeof h["sec-websocket-protocol"] === "string" ? h["sec-websocket-protocol"].trim() : "";
      const badProtocol = protocol && !(opts.protocols ?? []).includes(protocol) ? `chose the protocol ${mask(protocol).slice(0, 60)}, which the client did not offer` : null;
      if (problem || badProtocol) {
        upgraded.destroy();
        return fail(new WebSocketError(`${url.host} ${problem ?? badProtocol}`, res.statusCode));
      }
      settled = true;
      clearTimeout(timer);
      resolve(new WsConnection(upgraded, head, opts.maxMessageBytes, protocol));
    });
    req.end();
  });
}

/**
 * One open WebSocket, client side. Emits `message` (data: Buffer, binary:
 * boolean) for each whole message and `close` (CloseInfo) once, whichever
 * side ended it. Never emits `error`: a fault closes the socket, and the
 * close says why.
 */
export class WsConnection extends EventEmitter {
  readonly protocol: string;
  private readonly socket: net.Socket;
  private readonly maxMessage: number;
  private buf: Buffer = Buffer.alloc(0);
  /** The message being assembled from fragments. */
  private parts: Buffer[] = [];
  private partsSize = 0;
  private partsBinary = false;
  /** Chunks read and not yet joined: joined only once a whole frame (or its
   *  header) is there, so a large frame in small chunks is copied once. */
  private pending: Buffer[] = [];
  private pendingSize = 0;
  /** Bytes the next step of the parse needs before it can go on. */
  private need = 2;
  /** A frame whose header was read and found within the cap, filled in
   *  place as its bytes come: each byte is copied once, whatever the size
   *  of the reads it arrives in (Codex r2, r3). */
  private acc: Buffer | null = null;
  private accLen = 0;
  private fragmented = false;
  private fragments = 0;
  private closeSent = false;
  private ended: CloseInfo | null = null;
  private closeTimer: NodeJS.Timeout | undefined;

  constructor(socket: net.Socket, head: Buffer, maxMessageBytes: number, protocol: string) {
    super();
    this.socket = socket;
    this.maxMessage = maxMessageBytes;
    this.protocol = protocol;
    socket.setNoDelay?.(true);
    socket.on("error", () => this.finish({ code: 1006, reason: "the connection failed", by: "lost" }));
    socket.on("close", () => this.finish({ code: 1006, reason: "the connection dropped", by: "lost" }));
    // Bytes the server sent right after its 101 are already frames, and come
    // before anything the socket reads next: held until the next turn (once
    // whoever awaited the open has its listeners on), then read first, and
    // only then the socket's own reads.
    socket.pause();
    setImmediate(() => {
      if (head.length) this.onData(head);
      socket.on("data", (c: Buffer) => this.onData(c));
      socket.resume();
    });
  }

  /** Open: neither side has closed and the connection stands. */
  get open(): boolean {
    return !this.ended && !this.closeSent;
  }

  /** How it ended, once it has. */
  get closed(): CloseInfo | null {
    return this.ended;
  }

  /** Let the process exit with this socket open (the tool closes it at the
   *  step's end; this is the backstop). */
  unref(): void {
    this.socket.unref();
  }

  /** Send one message, as one frame, masked (§5.3: a client always masks). */
  /** Send one message. Throws when it cannot be queued at all; the promise
   *  settles when the socket has handed the frame to the network, or fails
   *  if the write does (Codex r10). Always settled, never left unhandled. */
  send(data: string | Buffer, binary = false): Promise<void> {
    if (!this.open) throw new WebSocketError("the WebSocket is closed");
    const payload = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (this.socket.writableLength + payload.length > MAX_PENDING_WRITE) {
      throw new WebSocketError(`the server has not taken the last ${this.socket.writableLength} bytes sent — not sent; it may have stopped reading`);
    }
    const written = new Promise<void>((resolve, reject) => {
      this.socket.write(frame(binary ? 0x2 : 0x1, payload), (err) => (err ? reject(err) : resolve()));
    });
    written.catch(() => {}); // a caller that does not wait must not crash the process
    return written;
  }

  /** Close (§5.5.1): send a close frame, wait a moment for the server's,
   *  then end the connection either way. */
  close(code = 1000, reason = ""): void {
    if (this.ended) return;
    if (!this.closeSent) {
      this.closeSent = true;
      const r = Buffer.from(reason, "utf8").subarray(0, MAX_CONTROL - 2);
      const body = Buffer.alloc(2 + r.length);
      body.writeUInt16BE(code, 0);
      r.copy(body, 2);
      try {
        this.socket.write(frame(0x8, body));
      } catch {
        // the connection is already gone; the close below says so
      }
    }
    clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => {
      this.finish({ code, reason, by: "client" });
      this.socket.destroy();
    }, CLOSE_WAIT_MS);
    this.closeTimer.unref();
  }

  /** End now, without the closing handshake (a protocol fault, a step over). */
  destroy(code = 1006, reason = "closed"): void {
    this.finish({ code, reason, by: "client" });
    this.socket.destroy();
  }

  private finish(info: CloseInfo): void {
    if (this.ended) return;
    this.ended = info;
    clearTimeout(this.closeTimer);
    this.buf = Buffer.alloc(0);
    this.pending = [];
    this.pendingSize = 0;
    this.acc = null;
    this.parts = [];
    this.emit("close", info);
  }

  /** A protocol fault: say so to the server, and end. */
  private fault(code: number, reason: string): void {
    if (this.ended) return;
    if (!this.closeSent) {
      this.closeSent = true;
      const r = Buffer.from(reason, "utf8").subarray(0, MAX_CONTROL - 2);
      const body = Buffer.alloc(2 + r.length);
      body.writeUInt16BE(code, 0);
      r.copy(body, 2);
      try {
        this.socket.write(frame(0x8, body));
      } catch {
        // gone already
      }
    }
    this.finish({ code, reason, by: "client" });
    this.socket.end();
    setTimeout(() => this.socket.destroy(), CLOSE_WAIT_MS).unref();
  }

  private onData(chunk: Buffer): void {
    if (this.ended) return;
    if (this.acc) {
      const n = Math.min(this.acc.length - this.accLen, chunk.length);
      chunk.copy(this.acc, this.accLen, 0, n);
      this.accLen += n;
      if (this.accLen < this.acc.length) return;
      this.buf = n < chunk.length ? Buffer.concat([this.acc, chunk.subarray(n)]) : this.acc;
      this.acc = null;
      this.accLen = 0;
    } else {
      this.pending.push(chunk);
      this.pendingSize += chunk.length;
      const have = this.buf.length + this.pendingSize;
      if (have < this.need) {
        // A frame's length is known (its header passed the cap): its bytes
        // go straight into one buffer of that size. Before that, at most
        // the 10 bytes of a header are held.
        if (this.need > 10) {
          this.acc = Buffer.allocUnsafe(this.need);
          this.buf.copy(this.acc, 0);
          let at = this.buf.length;
          for (const p of this.pending) {
            p.copy(this.acc, at);
            at += p.length;
          }
          this.accLen = at;
          this.buf = Buffer.alloc(0);
          this.pending = [];
          this.pendingSize = 0;
        }
        return;
      }
      this.buf = Buffer.concat([this.buf, ...this.pending], have);
      this.pending = [];
      this.pendingSize = 0;
    }
    this.need = 2;
    for (;;) {
      if (this.ended) return;
      const b = this.buf;
      if (b.length < 2) return void (this.need = 2);
      const fin = (b[0]! & 0x80) !== 0;
      const rsv = b[0]! & 0x70;
      const opcode = b[0]! & 0x0f;
      const masked = (b[1]! & 0x80) !== 0;
      let len = b[1]! & 0x7f;
      let at = 2;
      if (rsv) return this.fault(1002, "a reserved bit was set, and no extension was agreed");
      if (masked) return this.fault(1002, "a server's frame must not be masked");
      const control = opcode >= 0x8;
      if (control && (!fin || len > MAX_CONTROL)) return this.fault(1002, "a control frame was fragmented or longer than 125 bytes");
      if (len === 126) {
        if (b.length < 4) return void (this.need = 4);
        len = b.readUInt16BE(2);
        at = 4;
        // §5.2: the shortest form that holds the length, always.
        if (len < 126) return this.fault(1002, "a frame length not in its shortest form");
      } else if (len === 127) {
        if (b.length < 10) return void (this.need = 10);
        const high = b.readUInt32BE(2);
        const low = b.readUInt32BE(6);
        // The top bit must be zero (§5.2); past 2^53 is never a message we
        // would keep.
        if (high & 0x80000000) return this.fault(1002, "a frame length with its top bit set");
        if (high > 0x1fffff) return this.fault(1009, "a frame larger than this client takes");
        len = high * 2 ** 32 + low;
        at = 10;
        if (len < 65536) return this.fault(1002, "a frame length not in its shortest form");
      }
      // Held before the payload is read: a frame announcing more than the
      // cap is refused at its header (§7.4.1 1009).
      if (!control && (this.fragmented ? this.partsSize : 0) + len > this.maxMessage) {
        return this.fault(1009, `a message larger than ${this.maxMessage} bytes`);
      }
      if (b.length < at + len) return void (this.need = at + len);
      const payload = b.subarray(at, at + len);
      this.buf = b.subarray(at + len);
      if (control) {
        this.onControl(opcode, Buffer.from(payload));
        continue;
      }
      if (opcode === 0x0) {
        if (!this.fragmented) return this.fault(1002, "a continuation frame with no message to continue");
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragmented) return this.fault(1002, "a new message began before the last one ended");
        this.fragmented = true;
        this.partsBinary = opcode === 0x2;
        this.parts = [];
        this.partsSize = 0;
        this.fragments = 0;
      } else {
        return this.fault(1002, `an unknown opcode (${opcode})`);
      }
      if (payload.length) this.parts.push(Buffer.from(payload));
      this.partsSize += payload.length;
      if (!fin) {
        if (++this.fragments > MAX_FRAGMENTS) return this.fault(1009, `a message split into more than ${MAX_FRAGMENTS} frames`);
        continue;
      }
      this.fragments = 0;
      const whole = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts, this.partsSize);
      const binary = this.partsBinary;
      this.parts = [];
      this.partsSize = 0;
      this.fragmented = false;
      if (!binary && !isUtf8(whole)) return this.fault(1007, "a text message that is not UTF-8");
      this.emit("message", whole, binary);
    }
  }

  private onControl(opcode: number, payload: Buffer): void {
    if (opcode === 0x9) {
      // Ping: answered with the same payload (§5.5.2), unless we are closing.
      if (!this.closeSent) {
        // A peer that pings and never reads would fill our write buffer.
        if (this.socket.writableLength > MAX_PENDING_WRITE) return this.fault(1008, "pings faster than their pongs are read");
        try {
          this.socket.write(frame(0xa, payload));
        } catch {
          // gone
        }
      }
      return;
    }
    if (opcode === 0xa) return; // a pong nobody asked for is allowed and ignored
    if (opcode === 0x8) {
      let code = 1005;
      let reason = "";
      if (payload.length === 1) return this.fault(1002, "a close frame with a one-byte body");
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        // §7.4: only these may be sent on the wire; 1005, 1006 and 1015
        // never are, and 1016–2999 are unassigned.
        if (!closeCodeOnWire(code)) return this.fault(1002, `a close code no endpoint may send (${code})`);
        const r = payload.subarray(2);
        if (!isUtf8(r)) return this.fault(1007, "a close reason that is not UTF-8");
        reason = r.toString("utf8");
      }
      const by = this.closeSent ? "client" : "server";
      if (!this.closeSent) {
        this.closeSent = true;
        // Echo the code back (§5.5.1); 1005 is never sent on the wire.
        const echo = Buffer.alloc(code === 1005 ? 0 : 2);
        if (code !== 1005) echo.writeUInt16BE(code, 0);
        try {
          this.socket.write(frame(0x8, echo));
        } catch {
          // gone
        }
      }
      this.finish({ code, reason, by });
      this.socket.end();
      setTimeout(() => this.socket.destroy(), CLOSE_WAIT_MS).unref();
      return;
    }
    this.fault(1002, `an unknown control opcode (${opcode})`);
  }
}

/** A close code an endpoint may put on the wire (RFC 6455 §7.4, IANA). */
function closeCodeOnWire(code: number): boolean {
  if (code >= 3000 && code <= 4999) return true;
  return code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006;
}

/** One masked client frame, FIN set. */
function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const headLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = Buffer.alloc(headLen + 4 + len);
  out[0] = 0x80 | opcode;
  if (len < 126) out[1] = 0x80 | len;
  else if (len < 65536) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeUInt32BE(Math.floor(len / 2 ** 32), 2);
    out.writeUInt32BE(len >>> 0, 6);
  }
  const mask = crypto.randomBytes(4);
  mask.copy(out, headLen);
  for (let i = 0; i < len; i++) out[headLen + 4 + i] = payload[i]! ^ mask[i & 3]!;
  return out;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
function isUtf8(b: Buffer): boolean {
  try {
    strictUtf8.decode(b);
    return true;
  } catch {
    return false;
  }
}
