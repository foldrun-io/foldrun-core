// An MCP server that signs in with OAuth, from its URL alone (FOL-677) — the
// client half of MCP's authorization spec (2025-06-18 and later):
//
//   1. Ask the server: an unauthenticated request answers 401 with
//      `WWW-Authenticate: Bearer resource_metadata="…"` (RFC 9728 §5.1).
//      Without one, the well-known places (RFC 9728 §3.1), path first:
//        https://host/.well-known/oauth-protected-resource{/path}
//        https://host/.well-known/oauth-protected-resource
//   2. Its protected resource metadata names the resource (must be the
//      server asked about, RFC 9728 §3.3) and its authorization server(s).
//   3. The authorization server's own metadata (RFC 8414 / OIDC), which
//      must list S256 for PKCE — MCP clients refuse a server that does not.
//   4. A client identity: a client ID metadata document when the server says
//      it takes one (`client_id_metadata_document_supported`), else dynamic
//      client registration (RFC 7591) at its `registration_endpoint`, else a
//      client the person registered by hand.
//   5. Consent with PKCE and `resource` (RFC 8707) on the authorize, token
//      and refresh requests — the token is for this server and no other.
//
// Every fetch goes through the caller's fetcher (the platform's SSRF guard),
// with redirects refused. Nothing here stores anything.

import { SITE } from "./network.ts";
import crypto from "node:crypto";
import { oauthTokenRequest, readTokenResponse } from "./oauth-token.ts";
import { fetchOAuthMetadata, clientConfigFromMetadata, isSecureUrl, type DiscoveredClientConfig, type OAuthServerMetadata } from "./oauth-discovery.ts";

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** What foldrun reads from a protected resource metadata document (RFC 9728 §2). */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  bearer_methods_supported?: string[];
  resource_name?: string;
}

/** One exact host a connection can be bound to: a domain name (or an IPv4
 *  address), never a wildcard or an IPv6 literal. */
export function exactHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return SITE.test(h) && !h.startsWith("*.");
}

/** Why a string cannot be the resource an app's tokens are for, or null —
 *  one rule wherever a resource is saved or inferred: https (or loopback),
 *  no fragment, no user info, on one exact host. */
export function mcpResourceProblem(resource: string): string | null {
  let u: URL;
  try {
    u = new URL(resource);
  } catch {
    return "resource must be a URL";
  }
  if (!isSecureUrl(resource) || resource.includes("#") || u.username || u.password) return "resource must be an https URL with no fragment or user info";
  if (!exactHost(u.hostname)) return "resource must be on one domain name (not an IPv6 address or a wildcard)";
  return null;
}

/** Why a URL cannot be an MCP server to sign in to, or null. */
export function mcpServerUrlProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "the MCP server's address must be a URL, like https://mcp.example.com/mcp";
  }
  if (!isSecureUrl(url)) return "the MCP server's address must be https";
  if (u.hash) return "the MCP server's address has no fragment";
  if (u.username || u.password) return "the MCP server's address carries no user name or password";
  // A connection is bound to the server's host, and a site is a domain name:
  // an IPv6 address could never be bound, so it is refused before anything.
  if (!exactHost(u.hostname)) return "the MCP server's address must be on one domain name, not an IPv6 address or a wildcard";
  return null;
}

const TOKEN = "[A-Za-z0-9!#$%&'*+.^_`|~-]+";
/** Every challenge in a `WWW-Authenticate` header (RFC 9110 §11.6.1):
 *  scheme, then its parameters (or one token68) up to the next scheme. */
export function authChallenges(header: string): { scheme: string; params: Record<string, string> }[] {
  const out: { scheme: string; params: Record<string, string> }[] = [];
  const scheme = new RegExp(`[\\s,]*(${TOKEN})`, "y");
  const param = new RegExp(`[\\s,]*(${TOKEN})\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s,"]*))`, "y");
  const token68 = /[ \t]+[A-Za-z0-9._~+/-]+=*(?=[\s]*(?:,|$))/y;
  let pos = 0;
  while (pos < header.length) {
    scheme.lastIndex = pos;
    const s = scheme.exec(header);
    if (!s) break;
    pos = scheme.lastIndex;
    const params: Record<string, string> = Object.create(null);
    token68.lastIndex = pos;
    // A token68 is the whole of a challenge's credentials (Negotiate abc==).
    const t = new RegExp(`[ \\t]+${TOKEN}\\s*=`, "y");
    t.lastIndex = pos;
    if (!t.test(header) && token68.exec(header)) {
      pos = token68.lastIndex;
    } else {
      for (;;) {
        param.lastIndex = pos;
        const p = param.exec(header);
        if (!p) break;
        pos = param.lastIndex;
        const key = p[1]!.toLowerCase();
        if (!(key in params)) params[key] = p[2] !== undefined ? p[2].replace(/\\(.)/g, "$1") : p[3]!;
      }
    }
    out.push({ scheme: s[1]!, params });
  }
  return out;
}

/** The parameters of the `Bearer` challenge in a `WWW-Authenticate` header
 *  (RFC 6750 §3, RFC 9728 §5.1): `resource_metadata`, `scope`, `error`.
 *  Another scheme's parameters are never Bearer's. */
export function bearerChallenge(header: string | null): Record<string, string> {
  if (!header) return {};
  const bearer = authChallenges(header).find((c) => c.scheme.toLowerCase() === "bearer");
  return bearer ? { ...bearer.params } : {};
}

/** A final answer from the server (it needs no sign-in, it points somewhere
 *  unsafe) — not a place to note and move past. */
class Refused extends Error {}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** All of discovery — every request it makes — ends by this, however many
 *  places a server points at. */
const DISCOVERY_MS = 30_000;
const STEP_MS = 10_000;
/** How many authorization servers are tried, of those a document lists. */
const MAX_ISSUERS = 3;
const clip = (text: string, max = 200) => (text.length > max ? `${text.slice(0, max)}…` : text);

function signal(deadline: AbortSignal): AbortSignal {
  return AbortSignal.any([deadline, AbortSignal.timeout(STEP_MS)]);
}

/**
 * Steps 1–2: find and read the server's protected resource metadata. The
 * first request is an MCP `initialize` with no credential, as a client
 * would send; its 401's challenge says where the metadata is. A server that
 * answers it anyway may still protect its tools, so the well-known places
 * are read either way.
 *
 * RFC 9728 §3.3: each place is read for one resource and the document must
 * name exactly that one — the challenge's and the path's are for the server
 * asked about, the root's for its origin. A document naming anything else
 * (a parent path included) is refused: a server cannot widen the token.
 */
export async function fetchProtectedResource(
  serverUrl: string,
  fetcher: Fetcher,
  deadline: AbortSignal = AbortSignal.timeout(DISCOVERY_MS),
): Promise<{ url: string; metadata: ProtectedResourceMetadata; scope?: string }> {
  const problem = mcpServerUrlProblem(serverUrl);
  if (problem) throw new Error(problem);
  const tried: string[] = [];
  let scope: string | undefined;
  let open = false;
  const server = new URL(serverUrl);
  // The identifier asked about, as given (scheme and host as URL writes
  // them): a trailing "/" on a path is part of it (RFC 9728 §3.3).
  const asked = server.pathname === "/" && !server.search ? server.origin : `${server.origin}${server.pathname}${server.search}`;
  const candidates: { url: string; expect: string }[] = [];
  try {
    const res = await fetcher(serverUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "foldrun", version: "1" } } }),
      redirect: "error",
      signal: signal(deadline),
    });
    await res.body?.cancel().catch(() => {});
    if (res.ok) open = true;
    else if (res.status !== 401 && res.status !== 403) tried.push(`${serverUrl} (${res.status}, not 401)`);
    const challenge = res.ok ? {} : bearerChallenge(res.headers.get("www-authenticate"));
    if (challenge.scope) scope = challenge.scope;
    if (challenge.resource_metadata) {
      if (!isSecureUrl(challenge.resource_metadata)) throw new Refused(`the server named its resource metadata at ${clip(challenge.resource_metadata)}, which is not https — refused`);
      candidates.push({ url: challenge.resource_metadata, expect: asked });
    }
  } catch (err) {
    if (err instanceof Refused) throw err;
    tried.push(`${serverUrl} (${clip(err instanceof Error ? err.message : String(err))})`);
  }
  // RFC 9728 §3.1: the well-known part goes between the host and the path,
  // and the path and query stay — the document is for the whole identifier.
  const path = server.pathname === "/" ? "" : server.pathname;
  if (path || server.search) candidates.push({ url: `${server.origin}/.well-known/oauth-protected-resource${path}${server.search}`, expect: asked });
  candidates.push({ url: `${server.origin}/.well-known/oauth-protected-resource`, expect: server.origin });
  let missing = 0;
  const seen = new Set<string>();
  for (const { url, expect } of candidates) {
    if (seen.has(url)) continue;
    seen.add(url);
    let res: Response;
    try {
      res = await fetcher(url, { headers: { accept: "application/json" }, redirect: "error", signal: signal(deadline) });
    } catch (err) {
      tried.push(`${clip(url)} (${clip(err instanceof Error ? err.message : String(err))})`);
      if (deadline.aborted) break;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 404 || res.status === 410) missing++;
      tried.push(`${clip(url)} (${res.status})`);
      continue;
    }
    const doc = await readJson(res);
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || typeof (doc as { resource?: unknown }).resource !== "string") {
      tried.push(`${clip(url)} (not protected resource metadata)`);
      continue;
    }
    const metadata = doc as ProtectedResourceMetadata;
    // Compared as written: the identifier the document names is the one the
    // token is asked for, so it must be exactly the one this place is for
    // (an origin may be written with or without its "/").
    const named = metadata.resource;
    // Exactly the one identifier this place is for; only an origin may be
    // written with or without its "/".
    const fits = named === expect || (expect === server.origin && named === `${expect}/`);
    if (!fits) {
      throw new Error(`the metadata at ${clip(url)} is for ${clip(metadata.resource)}, not ${clip(expect)} — refused (RFC 9728 §3.3)`);
    }
    if (!Array.isArray(metadata.authorization_servers) || !metadata.authorization_servers.some((s) => typeof s === "string")) {
      throw new Error(`the metadata at ${clip(url)} names no authorization server — this server does not sign in with OAuth`);
    }
    return { url, metadata, ...(scope ? { scope } : {}) };
  }
  const where = clip(tried.join(", ")).slice(0, 1000);
  // "Needs none" only when every place said it has no document; a timeout or
  // a server error says nothing about whether the tools need a sign-in.
  if (open && missing === seen.size) throw new Error(`${clip(serverUrl)} answered without a sign-in and publishes no OAuth metadata — it needs no OAuth connection (use it as it is, or with the token its docs name in headers:)`);
  throw new Error(`no OAuth sign-in found for ${clip(serverUrl)} — it may take a fixed token in a header instead; tried ${where}`);
}

/** How foldrun will identify itself to the authorization server. */
export type McpClientRegistration =
  | { kind: "metadata-document" }
  | { kind: "dynamic"; registration_endpoint: string }
  | { kind: "manual" };

export interface McpSignIn {
  /** The resource the tokens are for (RFC 8707), sent on every request. */
  resource: string;
  /** Where the protected resource metadata was read. */
  resource_metadata_url: string;
  /** The server's own name for itself, when it gives one. */
  resource_name?: string;
  /** What to ask for: the 401's scope, else everything the resource lists. */
  scopes: string;
  /** The authorization server, as a saved app's fields (public client, PKCE). */
  client: DiscoveredClientConfig;
  registration: McpClientRegistration;
}

/** Steps 1–4 short of registering: everything a saved app needs except its client id. */
export async function discoverMcpSignIn(serverUrl: string, fetcher: Fetcher): Promise<McpSignIn> {
  const deadline = AbortSignal.timeout(DISCOVERY_MS);
  const pr = await fetchProtectedResource(serverUrl, fetcher, deadline);
  const servers = [...new Set(pr.metadata.authorization_servers!.filter((s): s is string => typeof s === "string"))].slice(0, MAX_ISSUERS);
  let found: { url: string; metadata: OAuthServerMetadata } | null = null;
  let client: DiscoveredClientConfig | null = null;
  const errors: string[] = [];
  // Every request below shares the one deadline.
  const bounded: Fetcher = (url, init) => fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : signal(deadline) });
  // MCP: the client picks one — the first that answers AND that foldrun may
  // use, so a legacy server listed first does not hide a usable second.
  // Only a server on this machine may send the client to one (tests, a local
  // dev stack). A remote server's document naming http://127.0.0.1 or
  // http://169.254.169.254 would aim every later request — discovery, the
  // registration, the token and refresh calls — at the caller's own network.
  const local = new URL(serverUrl).protocol !== "https:";
  const httpsOnly = (what: string, url: unknown) => {
    if (!local && typeof url === "string" && new URL(url).protocol !== "https:") throw new Error(`the authorization server's ${what} ${clip(url)} is not https — an MCP server may not point the sign-in at http, loopback included`);
  };
  for (const issuer of servers) {
    if (deadline.aborted) break;
    try {
      httpsOnly("issuer", issuer);
      const got = await fetchOAuthMetadata(issuer, bounded);
      const md = got.metadata;
      // MCP authorization: PKCE is required, and a server that does not list
      // S256 is refused (clientConfigFromMetadata throws for one listing others).
      if (!Array.isArray(md.code_challenge_methods_supported) || !md.code_challenge_methods_supported.includes("S256")) {
        throw new Error(`the authorization server ${clip(md.issuer)} does not list PKCE S256 — MCP clients must refuse it`);
      }
      const c = clientConfigFromMetadata(got, { hasSecret: false, needsAuthorize: true });
      for (const k of ["authorization_endpoint", "token_endpoint", "revocation_endpoint", "registration_endpoint", "device_authorization_endpoint", "pushed_authorization_request_endpoint"] as const) httpsOnly(k, (md as unknown as Record<string, unknown>)[k]);
      // Mix-up defence (RFC 9700 §4.4.2): the MCP server chose this issuer
      // and every connection shares one callback, so the answer must say who
      // issued it. A server that sends `iss` (RFC 9207) has it checked by the
      // callback, which refuses one missing or wrong; one that does not is
      // refused here — its code could come from any server the browser was
      // sent on to.
      if (c.iss_parameter !== true) {
        throw new Error(`the authorization server ${clip(md.issuer)} does not send iss on its answers (RFC 9207, authorization_response_iss_parameter_supported) — foldrun cannot tell its answer from another server's, so it is refused`);
      }
      found = got;
      client = c;
      break;
    } catch (err) {
      errors.push(clip(err instanceof Error ? err.message : String(err), 400));
    }
  }
  if (!found || !client) throw new Error(clip(`no authorization server of ${serverUrl} can be used: ${errors.join("; ")}`, 1200));
  const md = found.metadata as OAuthServerMetadata & { registration_endpoint?: unknown; client_id_metadata_document_supported?: unknown };
  const registration: McpClientRegistration =
    md.client_id_metadata_document_supported === true
      ? { kind: "metadata-document" }
      : typeof md.registration_endpoint === "string" && isSecureUrl(md.registration_endpoint)
        ? { kind: "dynamic", registration_endpoint: md.registration_endpoint }
        : { kind: "manual" };
  const scopes = pr.scope ?? (Array.isArray(pr.metadata.scopes_supported) ? pr.metadata.scopes_supported.filter((s) => typeof s === "string").join(" ") : "");
  return {
    resource: pr.metadata.resource,
    resource_metadata_url: pr.url,
    ...(typeof pr.metadata.resource_name === "string" ? { resource_name: pr.metadata.resource_name } : {}),
    scopes,
    client,
    registration,
  };
}

/** A client ID metadata document (draft-ietf-oauth-client-id-metadata-document):
 *  served at `clientId`, which is its own URL. */
export function clientMetadataDocument(clientId: string, redirectUris: string[], name = "foldrun"): Record<string, unknown> {
  return {
    client_id: clientId,
    client_name: name,
    client_uri: new URL(clientId).origin,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/** Step 4, dynamic: register foldrun as a public client (RFC 7591 §3).
 *  Returns the client id, and a secret if the server insisted on one. */
export async function registerMcpClient(
  registrationEndpoint: string,
  redirectUris: string[],
  fetcher: Fetcher,
  opts: { name?: string; scope?: string } = {},
): Promise<{ client_id: string; client_secret?: string }> {
  if (!isSecureUrl(registrationEndpoint)) throw new Error("the registration endpoint must be https");
  const res = await fetcher(registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: opts.name ?? "foldrun",
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(opts.scope ? { scope: opts.scope } : {}),
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const doc = (await readJson(res)) as { client_id?: unknown; client_secret?: unknown; error?: unknown; error_description?: unknown } | null;
  if (!res.ok || !doc || typeof doc.client_id !== "string" || !doc.client_id) {
    const why = doc && typeof doc.error_description === "string" ? doc.error_description : doc && typeof doc.error === "string" ? doc.error : "no client_id in the reply";
    throw new Error(`the authorization server refused to register foldrun (${res.status}): ${clip(why)}`);
  }
  return { client_id: doc.client_id, ...(typeof doc.client_secret === "string" && doc.client_secret ? { client_secret: doc.client_secret } : {}) };
}

// ---- Signing in on a person's computer (FOL-696, koder local) -------------
// The steps after discovery, for a public client with a loopback redirect
// (RFC 8252 §7.3). Pure: the caller owns the listener, the browser, storage
// and the fetcher (which must refuse redirects and private addresses for
// any host but the approved server's).

/** The authorize URL: PKCE S256, `state`, and the resource (RFC 8707) the token is for. */
export function mcpAuthorizeUrl(signIn: McpSignIn, o: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string {
  if (signIn.client.par_required) throw new Error(`the authorization server ${clip(signIn.client.issuer)} requires pushed authorization requests (PAR), which this sign-in does not send yet`);
  // https only here: the loopback exemption of isSecureUrl is for the callback, not the server (Codex).
  if (!signIn.client.authorize_url || new URL(signIn.client.authorize_url).protocol !== "https:") throw new Error(`the authorization server ${clip(signIn.client.issuer)} names no https authorization endpoint`);
  const u = new URL(signIn.client.authorize_url);
  const p = u.searchParams;
  p.set("response_type", "code");
  p.set("client_id", o.clientId);
  p.set("redirect_uri", o.redirectUri);
  p.set("state", o.state);
  p.set("code_challenge", o.codeChallenge);
  p.set("code_challenge_method", "S256");
  p.set("resource", signIn.resource);
  if (signIn.scopes.trim()) p.set("scope", signIn.scopes.trim());
  return u.toString();
}

/** A PKCE verifier (43 base64url characters) and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
}

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Read one request that reached the loopback callback. `stray`: not this
 * sign-in's answer (no or another state, a field twice) — leave the listener
 * open. Otherwise it is final: the code, or why the sign-in failed.
 * The issuer must say who it is (RFC 9207): discovery only accepts servers
 * that send `iss`, so one missing or different is refused.
 */
export function checkMcpCallback(
  query: URLSearchParams,
  expect: { state: string; issuer: string },
): { code: string } | { stray: string } | { failed: string } {
  for (const k of ["state", "code", "error", "iss"]) if (query.getAll(k).length > 1) return { stray: `${k} given twice` };
  const state = query.get("state");
  if (!state || !sameText(state, expect.state)) return { stray: "not this sign-in's answer" };
  const iss = query.get("iss");
  if (iss === null) return { failed: "the authorization server's answer did not say who sent it (iss) — refused" };
  if (iss !== expect.issuer) return { failed: `the answer came from ${clip(iss)}, not ${clip(expect.issuer)} — refused` };
  const code = query.get("code");
  const error = query.get("error");
  if ((code === null) === (error === null)) return { failed: "the answer must carry exactly one of code and error" };
  if (error !== null) {
    const why = query.get("error_description");
    return { failed: `the sign-in was not given: ${clip(error, 80)}${why ? ` — ${clip(why)}` : ""}` };
  }
  if (!code) return { failed: "the answer carried an empty code" };
  return { code };
}

/** A token endpoint's refusal, told apart: `grant` — the refresh token (or
 *  code) is spent or revoked; `transient` — try again later, keep it. */
export class McpTokenError extends Error {
  readonly kind: "grant" | "transient" | "refused";
  constructor(message: string, kind: "grant" | "transient" | "refused") {
    super(message);
    this.kind = kind;
  }
}

export interface McpTokens {
  access_token: string;
  refresh_token?: string;
  /** Epoch ms, when the server said how long the token lives. */
  expires_at?: number;
  scope?: string;
}

/** At most `max` bytes of a body, read as it arrives — never the whole of a large one first. */
async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
      if (size >= max) break;
    }
  } catch {
    /* what arrived is read */
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).subarray(0, max).toString("utf8");
}

async function mcpTokenRequest(signIn: Pick<McpSignIn, "client" | "resource">, clientId: string, params: Record<string, string>, fetcher: Fetcher): Promise<McpTokens> {
  const url = signIn.client.token_url;
  if (new URL(url).protocol !== "https:") throw new McpTokenError(`the token endpoint ${clip(url)} is not https`, "refused");
  const { headers, body } = oauthTokenRequest({ client_id: clientId, token_auth: "none" }, { ...params, resource: signIn.resource });
  let res: Response;
  try {
    res = await fetcher(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    throw new McpTokenError(`the token endpoint did not answer: ${clip(err instanceof Error ? err.message : String(err))}`, "transient");
  }
  const text = await readCapped(res, 64_000);
  const t = readTokenResponse(text, res.headers.get("content-type") ?? "");
  if (!res.ok || t.error || !t.access_token) {
    const why = t.error ? `${t.error}${t.error_description ? ` — ${clip(t.error_description)}` : ""}` : `${res.status}, no access_token`;
    const kind = t.error === "invalid_grant" ? "grant" : res.status >= 500 || res.status === 429 ? "transient" : "refused";
    throw new McpTokenError(`the token endpoint refused (${clip(why, 300)})`, kind);
  }
  // token_type is required (RFC 6749 §5.1) and MCP servers take Bearer tokens only.
  if (!t.token_type || t.token_type.toLowerCase() !== "bearer") throw new McpTokenError(`the token endpoint gave ${t.token_type ? `a ${clip(t.token_type, 40)}` : "no token_type, not a Bearer"} token; MCP servers take Bearer tokens`, "refused");
  return {
    access_token: t.access_token,
    ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}),
    // A lifetime of 0 is a token already spent, not one without an end.
    ...(typeof t.expires_in === "number" && t.expires_in >= 0 ? { expires_at: Date.now() + t.expires_in * 1000 } : {}),
    ...(t.scope ? { scope: t.scope } : {}),
  };
}

/** The code for tokens, with the same redirect URI and the verifier. */
export function exchangeMcpCode(signIn: Pick<McpSignIn, "client" | "resource">, clientId: string, o: { code: string; codeVerifier: string; redirectUri: string }, fetcher: Fetcher): Promise<McpTokens> {
  return mcpTokenRequest(signIn, clientId, { grant_type: "authorization_code", code: o.code, code_verifier: o.codeVerifier, redirect_uri: o.redirectUri }, fetcher);
}

/** A new access token. A server that rotates sends a new refresh token; one
 *  that does not keeps the old one valid — the caller keeps it then. */
export function refreshMcpToken(signIn: Pick<McpSignIn, "client" | "resource">, clientId: string, refreshToken: string, fetcher: Fetcher): Promise<McpTokens> {
  return mcpTokenRequest(signIn, clientId, { grant_type: "refresh_token", refresh_token: refreshToken }, fetcher);
}
