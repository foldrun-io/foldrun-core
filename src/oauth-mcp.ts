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

/** The canonical resource identifier for an MCP server URL (RFC 8707 §2,
 *  MCP authorization "Canonical Server URI"): scheme and host lower case, no
 *  fragment, no trailing slash on the path unless the path is only "/". The
 *  query is kept: it can name the resource. */
export function canonicalResource(url: string): string {
  const u = new URL(url);
  u.hash = "";
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  // URL already lower-cases the scheme and host and drops a default port.
  return `${u.protocol}//${u.host}${path}${u.search}`;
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
  return null;
}

/** RFC 9728 §3.1: where the metadata may be, in the order to try. */
export function protectedResourceUrls(serverUrl: string): string[] {
  const u = new URL(serverUrl);
  const path = u.pathname.replace(/\/+$/, "");
  return [...new Set([
    ...(path ? [`${u.origin}/.well-known/oauth-protected-resource${path}`] : []),
    `${u.origin}/.well-known/oauth-protected-resource`,
  ])];
}

/** The parameters of a `WWW-Authenticate: Bearer …` challenge (RFC 6750
 *  §3, RFC 9728 §5.1): `resource_metadata`, `scope`, `error`. Quoted or
 *  token values; another scheme's challenge in the same header is skipped. */
export function bearerChallenge(header: string | null): Record<string, string> {
  if (!header) return {};
  const m = /(?:^|,\s*)Bearer\b\s*(.*)$/i.exec(header);
  if (!m) return {};
  const out: Record<string, string> = {};
  const re = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/g;
  let hit: RegExpExecArray | null;
  while ((hit = re.exec(m[1]!)) !== null) {
    const key = hit[1]!.toLowerCase();
    // First one wins: a later scheme's parameter of the same name is not Bearer's.
    if (!(key in out)) out[key] = hit[2] !== undefined ? hit[2].replace(/\\(.)/g, "$1") : hit[3]!;
  }
  return out;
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

/**
 * Steps 1–2: find and read the server's protected resource metadata. The
 * first request is an MCP `initialize` with no credential, as a client
 * would send; its 401's challenge says where the metadata is.
 */
export async function fetchProtectedResource(serverUrl: string, fetcher: Fetcher): Promise<{ url: string; metadata: ProtectedResourceMetadata; scope?: string }> {
  const problem = mcpServerUrlProblem(serverUrl);
  if (problem) throw new Error(problem);
  const tried: string[] = [];
  let scope: string | undefined;
  const candidates: string[] = [];
  try {
    const res = await fetcher(serverUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "foldrun", version: "1" } } }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel().catch(() => {});
    if (res.ok) throw new Refused(`${serverUrl} answered without a sign-in — it needs no OAuth connection (use it as it is, or with the token its docs name in headers:) — refused`);
    if (res.status !== 401 && res.status !== 403) {
      tried.push(`${serverUrl} (${res.status}, not 401)`);
    }
    const challenge = bearerChallenge(res.headers.get("www-authenticate"));
    if (challenge.scope) scope = challenge.scope;
    if (challenge.resource_metadata) {
      if (!isSecureUrl(challenge.resource_metadata)) throw new Refused(`the server named its resource metadata at ${challenge.resource_metadata}, which is not https — refused`);
      candidates.push(challenge.resource_metadata);
    }
  } catch (err) {
    if (err instanceof Refused) throw err;
    tried.push(`${serverUrl} (${err instanceof Error ? err.message : String(err)})`);
  }
  candidates.push(...protectedResourceUrls(serverUrl));
  const want = canonicalResource(serverUrl);
  for (const url of [...new Set(candidates)]) {
    let res: Response;
    try {
      res = await fetcher(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      tried.push(`${url} (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      tried.push(`${url} (${res.status})`);
      continue;
    }
    const doc = await readJson(res);
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || typeof (doc as { resource?: unknown }).resource !== "string") {
      tried.push(`${url} (not protected resource metadata)`);
      continue;
    }
    const metadata = doc as ProtectedResourceMetadata;
    // RFC 9728 §3.3: the document is for the resource asked about, or it is
    // not used — a server cannot send foldrun's consent to another resource.
    let named: string;
    try {
      named = canonicalResource(metadata.resource);
    } catch {
      throw new Error(`the metadata at ${url} names the resource ${JSON.stringify(metadata.resource)}, which is not a URL — refused (RFC 9728 §3.3)`);
    }
    if (named !== want && !want.startsWith(`${named}/`)) {
      throw new Error(`the metadata at ${url} is for ${metadata.resource}, not ${serverUrl} — refused (RFC 9728 §3.3)`);
    }
    if (!Array.isArray(metadata.authorization_servers) || !metadata.authorization_servers.some((s) => typeof s === "string")) {
      throw new Error(`the metadata at ${url} names no authorization server — this server does not sign in with OAuth`);
    }
    return { url, metadata, ...(scope ? { scope } : {}) };
  }
  throw new Error(`no OAuth sign-in found for ${serverUrl} — it may take a fixed token in a header instead; tried ${tried.join(", ")}`);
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
  const pr = await fetchProtectedResource(serverUrl, fetcher);
  const servers = pr.metadata.authorization_servers!.filter((s): s is string => typeof s === "string");
  let found: { url: string; metadata: OAuthServerMetadata } | null = null;
  const errors: string[] = [];
  // MCP: the client picks one; the first that answers with metadata.
  for (const issuer of servers) {
    try {
      found = await fetchOAuthMetadata(issuer, fetcher);
      break;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (!found) throw new Error(`no authorization server of ${serverUrl} answered: ${errors.join("; ")}`);
  const md = found.metadata as OAuthServerMetadata & { registration_endpoint?: unknown; client_id_metadata_document_supported?: unknown };
  // MCP authorization: PKCE is required, and a server that does not list
  // S256 is refused (clientConfigFromMetadata throws for one listing others).
  if (!Array.isArray(md.code_challenge_methods_supported) || !md.code_challenge_methods_supported.includes("S256")) {
    throw new Error(`the authorization server ${md.issuer} does not list PKCE S256 — MCP clients must refuse it`);
  }
  const client = clientConfigFromMetadata(found, { hasSecret: false, needsAuthorize: true });
  const registration: McpClientRegistration =
    md.client_id_metadata_document_supported === true
      ? { kind: "metadata-document" }
      : typeof md.registration_endpoint === "string" && isSecureUrl(md.registration_endpoint)
        ? { kind: "dynamic", registration_endpoint: md.registration_endpoint }
        : { kind: "manual" };
  const scopes = pr.scope ?? (Array.isArray(pr.metadata.scopes_supported) ? pr.metadata.scopes_supported.filter((s) => typeof s === "string").join(" ") : "");
  return {
    resource: canonicalResource(pr.metadata.resource),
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
    throw new Error(`the authorization server refused to register foldrun (${res.status}): ${why}`);
  }
  return { client_id: doc.client_id, ...(typeof doc.client_secret === "string" && doc.client_secret ? { client_secret: doc.client_secret } : {}) };
}
