// gRPC on the wire, over Node's own HTTP/2 (FOL-680).
//
// One call: a connection to the target (straight, or through the step's
// egress proxy as an HTTP CONNECT tunnel), TLS with ALPN `h2` on top unless
// the tool says `plaintext: true`, one HTTP/2 stream carrying the
// length-prefixed request messages, and the answer read back as messages,
// then `grpc-status` from the trailers (or from the headers, a trailers-only
// answer). The protobuf encoding is the caller's (grpc-tools.ts); this file
// moves bytes and reads gRPC's framing and status.
//
// Why not @grpc/grpc-js: it reaches a proxy only through process-wide
// environment variables and offers no hook for the connection, so it could not
// be pointed through one lease's forward door with that lease's credential,
// nor through the platform's guarded connection on the host. The client half
// of gRPC that a tool needs (unary, server streaming, one-request bidi for
// reflection) is small; grpc-js is used by the tests as the real server.
//
// A connection lives for one call: nothing is pooled across a step's calls,
// so nothing outlives the call that opened it.

import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";

/** gRPC's status codes, by number (grpc/doc/statuscodes.md). */
export const GRPC_CODES = [
  "OK", "CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED", "NOT_FOUND", "ALREADY_EXISTS",
  "PERMISSION_DENIED", "RESOURCE_EXHAUSTED", "FAILED_PRECONDITION", "ABORTED", "OUT_OF_RANGE",
  "UNIMPLEMENTED", "INTERNAL", "UNAVAILABLE", "DATA_LOSS", "UNAUTHENTICATED",
] as const;

export const codeName = (code: number): string => GRPC_CODES[code] ?? `code ${code}`;

/** Where a gRPC tool sends: a host and port, over TLS unless plaintext. */
export interface GrpcTarget {
  host: string;
  port: number;
  plaintext: boolean;
}

/** How the connection is made. */
export interface Dialer {
  /** The forward proxy (`http://user:token@host:port`), from the step's
   *  HTTPS_PROXY, or null to connect straight. */
  proxy: string | null;
  /** A guarded TCP connection to a tenant's host (the platform's, on a host
   *  tier); absent: net.connect, which is a laptop or a sandbox. */
  tcp?: (host: string, port: number, timeoutMs: number) => Promise<net.Socket>;
  /** Roots to trust instead of the system's (a test's own CA). Absent: the
   *  system's, plus NODE_EXTRA_CA_CERTS (the egress CA, in a sandbox). */
  ca?: string;
}

/** One call's outcome. `messages` are the raw response messages, decoded. */
export interface CallResult {
  /** The gRPC status: from the trailers, or the client's own (a deadline,
   *  a cap, a broken answer). */
  code: number;
  message: string;
  messages: Buffer[];
  /** HTTP status of the answer (0 when none came). */
  httpStatus: number;
  /** The answer's headers and trailers, lower-case names, values joined. */
  headers: Record<string, string>;
  trailers: Record<string, string>;
  /** The call stopped reading at `maxMessages` or `maxBytes`. */
  truncated: boolean;
  /** Nothing reached the server: refused before a stream opened. */
  unsent?: boolean;
  /** The status is the server's own: read from the grpc-status of an
   *  application/grpc answer, never mapped from an HTTP status or made here. */
  fromServer?: boolean;
}

export interface CallOptions {
  /** `/package.Service/Method`. */
  path: string;
  /** Encoded request messages (one for unary and server streaming). */
  requests: Buffer[];
  /** Metadata: lower-case names, string values (`-bin` names carry base64). */
  metadata: Record<string, string>;
  timeoutMs: number;
  /** Stop reading after this many messages (server streaming's cap). */
  maxMessages: number;
  /** A unary method: exactly one answer message, and the call waits for the
   *  server's final status (a second message is an error, not a cut). */
  unary?: boolean;
  /** The most one message may be, decoded (gRPC's own default is 4 MiB). */
  maxMessageBytes?: number;
  /** The most every message together may be. */
  maxBytes?: number;
}

/** gRPC's default for one received message. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** What a call collects at most, every message together. */
export const MAX_CALL_BYTES = 16 * 1024 * 1024;
/** The most a proxy's answer to CONNECT may be before the tunnel. */
const MAX_PROXY_HEAD = 16 * 1024;

/** Metadata names gRPC or HTTP/2 own: a tool file may not set them. */
const RESERVED = /^(:|grpc-|content-type$|te$|host$|connection$|keep-alive$|proxy-|transfer-encoding$|upgrade$|content-length$)/;

/** Why a metadata name or value cannot be sent, or null. */
export function metadataProblem(name: string, value: string): string | null {
  if (!/^[0-9a-z_.-]+$/.test(name)) return `metadata ${JSON.stringify(name)}: names are lower-case letters, digits, - _ and .`;
  if (RESERVED.test(name)) return `metadata ${name}: set by gRPC itself, not by the tool file`;
  if (/[\r\n\0]/.test(value)) return `metadata ${name}: a value holds a line break`;
  return null;
}

/** One length-prefixed message (gRPC over HTTP/2: flag, length, bytes). */
export function frame(message: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(0, 0);
  head.writeUInt32BE(message.length, 1);
  return Buffer.concat([head, message]);
}

/** gRPC's timeout header: at most 8 digits and a unit. */
export function grpcTimeout(ms: number): string {
  const n = Math.max(1, Math.ceil(ms));
  return n < 1e8 ? `${n}m` : `${Math.min(99_999_999, Math.ceil(n / 1000))}S`;
}

/** `grpc-message` is percent-encoded UTF-8. */
export function decodeGrpcMessage(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Node's timers hold at most 2^31-1 ms (~24.8 days); a longer one fires
 *  at once. Held there: a call that long is cut at ~24.8 days (Codex r7). */
export const timerMs = (ms: number): number => Math.min(Math.max(0, ms), 2_147_483_647);
/** A duration as a sentence says it: ms under a second. */
export const fmtMs = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${Number((ms / 1000).toFixed(1))}s`);

/** Does NO_PROXY keep `host` off the proxy? curl's reading: `*`, a name, or
 *  a domain (`.svc` and `svc` both cover `a.svc`), an address exactly. */
export function noProxyCovers(noProxy: string | undefined, host: string): boolean {
  if (!noProxy) return false;
  // IPv6 compared in one spelling ([0:0:0:0:0:0:0:1] is ::1).
  const v6 = (x: string): string => {
    if (!net.isIPv6(x)) return x;
    try {
      return new URL(`http://[${x}]/`).hostname.replace(/^\[|\]$/g, "");
    } catch {
      return x;
    }
  };
  const h = v6(host.toLowerCase().replace(/^\[|\]$/g, ""));
  for (const raw of noProxy.split(/[,\s]+/)) {
    // [v6]:port, [v6], a bare v6 address (kept whole), or name[:port].
    const t = raw.trim().toLowerCase();
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(t);
    const e = v6(bracketed ? bracketed[1]! : net.isIPv6(t) ? t : t.replace(/:\d+$/, ""));
    if (!e) continue;
    if (e === "*") return true;
    const d = e.replace(/^\*?\./, "");
    if (h === d || h.endsWith(`.${d}`)) return true;
  }
  return false;
}

/** The proxy to dial for `host` from an environment, or null: HTTPS_PROXY
 *  (either spelling) unless NO_PROXY keeps the host off it. */
export function proxyFor(env: Record<string, string | undefined>, host: string): string | null {
  const proxy = env.HTTPS_PROXY || env.https_proxy || "";
  if (!proxy) return null;
  if (noProxyCovers(env.NO_PROXY ?? env.no_proxy, host)) return null;
  return proxy;
}

const authority = (t: GrpcTarget) => `${net.isIPv6(t.host) ? `[${t.host}]` : t.host}:${t.port}`;

/** A TCP connection to `host:port` through an HTTP CONNECT proxy. The
 *  proxy's own refusal (its status line and the sentence after it) is the
 *  error, so a step reads why its site was refused. */
export function tunnel(proxyUrl: string, host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let p: URL;
    try {
      p = new URL(proxyUrl);
    } catch {
      return reject(new Error("the proxy address does not parse"));
    }
    if (p.protocol !== "http:") return reject(new Error(`the proxy is ${p.protocol}// — an http:// forward proxy is needed`));
    // Decoded here, where a bad escape is an answer: inside the connect
    // callback it would throw out of an event handler.
    let auth = "";
    try {
      auth = p.username || p.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString("base64")}\r\n`
        : "";
    } catch {
      return reject(new Error("the proxy address's credentials do not decode"));
    }
    const socket = net.connect({ host: p.hostname.replace(/^\[|\]$/g, ""), port: Number(p.port) || 80 });
    const timer = setTimeout(() => fail(new Error(`the proxy did not open a tunnel to ${host}:${port} within ${fmtMs(timeoutMs)}`)), timerMs(timeoutMs));
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    socket.once("error", (err) => fail(new Error(`could not reach the egress proxy: ${err.message}`)));
    socket.once("connect", () => {
      const where = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
      socket.write(`CONNECT ${where} HTTP/1.1\r\nHost: ${where}\r\n${auth}\r\n`);
    });
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > MAX_PROXY_HEAD) fail(new Error("the proxy's answer to CONNECT is too long"));
        return;
      }
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString("latin1"));
      if (!status || status[1] !== "200") {
        // What the proxy said after its headers: a sentence (egress-proxy.ts answerSocket).
        const said = head.subarray(end + 4).toString("utf8").trim().slice(0, 500);
        const line = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
        return fail(new Error(`the egress proxy refused ${host}:${port}: ${said || line}`));
      }
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      settled = true;
      clearTimeout(timer);
      const rest = head.subarray(end + 4);
      if (rest.length) socket.unshift(rest);
      resolve(socket);
    };
    // A proxy that hangs up before it answers is an answer too, now.
    const onEnd = () => {
      const said = head.toString("utf8").split("\r\n")[0]?.slice(0, 200);
      fail(new Error(`the egress proxy closed the connection before it opened a tunnel to ${host}:${port}${said ? ` (${said})` : ""}`));
    };
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
  });
}

/** The connection for one call: TCP (straight, guarded, or tunnelled), then
 *  TLS with ALPN h2 unless plaintext. */
async function connection(target: GrpcTarget, dial: Dialer, timeoutMs: number): Promise<net.Socket> {
  // One deadline for the whole connection: TCP (or the tunnel), then TLS
  // with whatever is left of it.
  const until = Date.now() + timeoutMs;
  const raw = dial.proxy
    ? await tunnel(dial.proxy, target.host, target.port, timeoutMs)
    : dial.tcp
      ? await dial.tcp(target.host, target.port, timeoutMs)
      : await new Promise<net.Socket>((resolve, reject) => {
          const s = net.connect({ host: target.host, port: target.port });
          const t = setTimeout(() => {
            s.destroy();
            reject(new Error(`could not connect to ${authority(target)} within ${fmtMs(timeoutMs)}`));
          }, timerMs(timeoutMs));
          s.once("connect", () => {
            clearTimeout(t);
            resolve(s);
          });
          s.once("error", (err) => {
            clearTimeout(t);
            reject(err);
          });
        });
  if (target.plaintext) return raw;
  const tlsMs = Math.max(1, until - Date.now());
  return new Promise<net.Socket>((resolve, reject) => {
    const secure = tls.connect({
      socket: raw,
      ALPNProtocols: ["h2"],
      ...(dial.ca ? { ca: dial.ca } : {}),
      // The certificate is checked against the target, never the socket's
      // own host (through a tunnel that is the proxy); an address gets no
      // SNI, as TLS forbids one.
      host: target.host,
      ...(net.isIP(target.host) ? {} : { servername: target.host }),
    });
    const t = setTimeout(() => {
      secure.destroy();
      reject(new Error(`TLS with ${authority(target)} did not finish within ${fmtMs(timeoutMs)}`));
    }, timerMs(tlsMs));
    secure.once("secureConnect", () => {
      clearTimeout(t);
      // gRPC is HTTP/2 only: a server that did not choose h2 cannot answer it.
      if (secure.alpnProtocol !== "h2") {
        secure.destroy();
        return reject(new Error(`${authority(target)} does not speak HTTP/2 over TLS (ALPN: ${secure.alpnProtocol || "none"}) — is it a gRPC server?`));
      }
      resolve(secure);
    });
    secure.once("error", (err) => {
      clearTimeout(t);
      raw.destroy();
      reject(err);
    });
  });
}

/** gRPC's own media types (application/grpc, +proto, +json…), never
 *  grpc-web, which is another protocol. */
const GRPC_TYPE = /^application\/grpc(\+[a-z0-9.-]+)?\s*(;|$)/i;

/** A grpc-status as a number: decimal digits only, never "" read as 0. */
function statusOf(raw: string): number | null {
  return /^\d{1,2}$/.test(raw.trim()) ? Number(raw.trim()) : null;
}

/** Lower-case names, repeated values joined, pseudo-headers left out. */
function plainHeaders(h: http2.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (k.startsWith(":") || v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

/**
 * One gRPC call. Never throws: a connection that could not be made, a
 * deadline, a broken answer, each comes back as a status the caller says in
 * words. `unsent` marks a call that never reached the server.
 */
export async function grpcCall(target: GrpcTarget, dial: Dialer, opts: CallOptions): Promise<CallResult> {
  const started = Date.now();
  const left = () => Math.max(1, opts.timeoutMs - (Date.now() - started));
  const empty = { messages: [] as Buffer[], httpStatus: 0, headers: {}, trailers: {}, truncated: false };
  let socket: net.Socket;
  try {
    socket = await connection(target, dial, left());
  } catch (err) {
    return { ...empty, code: 14, message: err instanceof Error ? err.message : String(err), unsent: true };
  }
  const maxMessageBytes = opts.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  const maxBytes = opts.maxBytes ?? MAX_CALL_BYTES;
  return new Promise<CallResult>((resolve) => {
    let session: http2.ClientHttp2Session;
    let settled = false;
    let stream: http2.ClientHttp2Stream | null = null;
    let headers: Record<string, string> = {};
    let trailers: Record<string, string> = {};
    let httpStatus = 0;
    const messages: Buffer[] = [];
    let total = 0;
    let truncated = false;
    // What has come of the current message, kept as chunks: a message that
    // arrives in many small pieces is joined once, not once per piece.
    const chunks: Buffer[] = [];
    let have = 0;
    const take = (n: number): Buffer => {
      const all = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, have);
      chunks.length = 0;
      const out = Buffer.from(all.subarray(0, n));
      if (all.length > n) chunks.push(all.subarray(n));
      have = all.length - n;
      return out;
    };
    let head: { flag: number; len: number } | null = null;
    let encoding = "identity";
    const finish = (code: number, message: string, extra: Partial<CallResult> = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        stream?.close(http2.constants.NGHTTP2_CANCEL);
      } catch {
        // already closed
      }
      session?.destroy();
      socket.destroy();
      resolve({ code, message, messages, httpStatus, headers, trailers, truncated, ...extra });
    };
    const timer = setTimeout(() => finish(4, `no answer within ${fmtMs(opts.timeoutMs)} (the call's deadline)`), timerMs(left()));
    try {
      session = http2.connect(`${target.plaintext ? "http" : "https"}://${authority(target)}`, { createConnection: () => socket });
    } catch (err) {
      return finish(14, err instanceof Error ? err.message : String(err), { unsent: true });
    }
    session.on("error", (err) => finish(14, `the connection failed: ${err.message}`, stream ? {} : { unsent: true }));
    session.on("goaway", (code) => {
      if (!stream) finish(14, `the server closed the connection (GOAWAY ${code})`, { unsent: true });
    });
    const out: http2.OutgoingHttpHeaders = {
      ":method": "POST",
      ":path": opts.path,
      ":scheme": target.plaintext ? "http" : "https",
      ":authority": authority(target),
      "content-type": "application/grpc+proto",
      te: "trailers",
      "grpc-timeout": grpcTimeout(left()),
      "grpc-accept-encoding": "identity,gzip,deflate",
      "user-agent": "foldrun-grpc/1",
    };
    for (const [k, v] of Object.entries(opts.metadata)) out[k] = v;
    try {
      stream = session.request(out, { endStream: false });
    } catch (err) {
      return finish(13, `the request could not be made: ${err instanceof Error ? err.message : String(err)}`, { unsent: true });
    }
    const onMessage = (flag: number, body: Buffer): boolean => {
      if (flag !== 0 && flag !== 1) {
        finish(13, `a message with compression flag ${flag}, which gRPC does not define`);
        return false;
      }
      let msg = body;
      if (flag & 1) {
        try {
          if (encoding === "gzip") msg = zlib.gunzipSync(body, { maxOutputLength: maxMessageBytes + 1 });
          else if (encoding === "deflate") msg = zlib.inflateSync(body, { maxOutputLength: maxMessageBytes + 1 });
          else {
            finish(13, `a compressed message in ${encoding}, which this client did not offer`);
            return false;
          }
        } catch (err) {
          finish(13, `a compressed message did not decompress: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      }
      if (opts.unary && messages.length >= 1) {
        finish(13, "a unary method answered more than one message");
        return false;
      }
      if (msg.length > maxMessageBytes) {
        finish(8, `a message is larger than ${Math.round(maxMessageBytes / 1024 / 1024)} MiB`);
        return false;
      }
      total += msg.length;
      if (total > maxBytes) {
        truncated = true;
        finish(0, "", { truncated: true });
        return false;
      }
      messages.push(msg);
      if (!opts.unary && messages.length >= opts.maxMessages) {
        // Enough: the rest of a stream is not read, and the call says so.
        truncated = true;
        finish(0, "", { truncated: true });
        return false;
      }
      return true;
    };
    let sawData = false;
    stream.on("response", (h, flags) => {
      httpStatus = Number(h[":status"] ?? 0);
      headers = plainHeaders(h);
      encoding = (headers["grpc-encoding"] || "identity").toLowerCase();
      const type = headers["content-type"] ?? "";
      const grpcType = GRPC_TYPE.test(type);
      // A trailers-only answer: the headers end the stream and carry the status.
      const endsHere = ((flags ?? 0) & http2.constants.NGHTTP2_FLAG_END_STREAM) !== 0 || stream?.endAfterHeaders === true;
      if (endsHere && headers["grpc-status"] !== undefined && httpStatus === 200 && grpcType) {
        const code = statusOf(headers["grpc-status"]);
        if (code === null) return finish(13, `grpc-status ${JSON.stringify(headers["grpc-status"])} is not a status`);
        if (opts.unary && code === 0) return finish(13, "a unary method answered OK with no message");
        return finish(code, decodeGrpcMessage(headers["grpc-message"]), { fromServer: true });
      }
      if (httpStatus !== 200) {
        // HTTP's status mapped as gRPC's spec maps it (http-grpc-status-mapping.md).
        const code = httpStatus === 400 ? 13 : httpStatus === 401 ? 16 : httpStatus === 403 ? 7 : httpStatus === 404 ? 12 : [429, 502, 503, 504].includes(httpStatus) ? 14 : 2;
        return finish(code, `HTTP ${httpStatus} from ${authority(target)} — not a gRPC answer`);
      }
      if (!grpcType) return finish(2, `the answer is ${type || "untyped"}, not application/grpc — is ${authority(target)} a gRPC server?`);
    });
    stream.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (chunk.length) sawData = true;
      chunks.push(chunk);
      have += chunk.length;
      for (;;) {
        if (!head) {
          if (have < 5) break;
          const h = take(5);
          head = { flag: h.readUInt8(0), len: h.readUInt32BE(1) };
          if (head.len > maxMessageBytes * 2 + 1024) {
            finish(8, `a message is larger than ${Math.round(maxMessageBytes / 1024 / 1024)} MiB`);
            return;
          }
        }
        if (have < head.len) break;
        const { flag, len } = head;
        head = null;
        if (!onMessage(flag, take(len))) return;
      }
    });
    stream.on("trailers", (t) => {
      trailers = plainHeaders(t);
    });
    // The outcome is read once the stream has closed, when its reset code
    // (if any) is known: Node emits end before close (Codex r8).
    let ended = false;
    stream.on("end", () => {
      ended = true;
    });
    const decide = () => {
      // A partial message then a failing status: the status is the outcome
      // (the egress relay ends a failed upstream that way, Codex r7).
      const early = trailers["grpc-status"] === undefined ? null : statusOf(trailers["grpc-status"]);
      if ((head || have) && early !== null && early !== 0) return finish(early, decodeGrpcMessage(trailers["grpc-message"]), { fromServer: true });
      // A reset with no status of the server's: CANCEL is CANCELLED, any
      // other code UNAVAILABLE — not a framing or trailer fault (Codex r8).
      const rst = stream?.rstCode ?? 0;
      if (early === null && rst !== 0 && trailers["grpc-status"] === undefined) {
        return finish(rst === http2.constants.NGHTTP2_CANCEL ? 1 : 14, `the server reset the stream (HTTP/2 code ${rst}) before its final status`);
      }
      if (head || have) return finish(13, "the answer ended inside a message");
      // The final status is in the trailers: one in the first headers of an
      // answer that went on to send data is not the call's outcome.
      // An answer that sent no data may be trailers-only even if the flag was
      // not seen: its headers' status then stands.
      const status = trailers["grpc-status"] ?? (!sawData && GRPC_TYPE.test(headers["content-type"] ?? "") ? headers["grpc-status"] : undefined);
      if (status === undefined) return finish(13, "the answer carried no grpc-status in its trailers — the server closed the stream without one");
      const code = statusOf(status);
      if (code === null) return finish(13, `grpc-status ${JSON.stringify(status)} is not a status`);
      if (opts.unary && code === 0 && messages.length === 0) return finish(13, "a unary method answered OK with no message");
      finish(code, decodeGrpcMessage(trailers["grpc-status"] !== undefined ? trailers["grpc-message"] : headers["grpc-message"]), { fromServer: true });
    };
    stream.on("close", () => {
      if (!settled && ended) return decide();
      if (!settled) finish(14, `the stream closed (HTTP/2 code ${stream?.rstCode ?? "?"}) before the call finished`);
    });
    stream.on("error", (err) => finish(14, `the stream failed: ${err.message}`));
    for (const r of opts.requests) stream.write(frame(r));
    stream.end();
  });
}
