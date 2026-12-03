// Every kind of OAuth foldrun meets, in each role, and what foldrun does
// about it: supported (with the tests that prove it), planned, refused (with
// the reason a person sees), or not needed. The single source the customer
// page `foldrun-docs/oauth.md` is generated from (`node scripts/oauth-doc.mjs`)
// — the same pattern as frontmatter-fields.ts. tests/oauth-capabilities.test.ts
// fails when a supported row names a test that does not exist, or the page is
// stale.
//
// The roles:
//   client   an agent reaches Google, Slack, a bank — foldrun holds the token
//   server   an AI app signs in to /v1/mcp — foldrun issues the token

export type OAuthRole = "client" | "server";
export type OAuthStatus = "supported" | "planned" | "refused" | "not-needed";

/** A test that proves a row: the repo, the file in it, and the test's name
 *  as written (a substring of the title is enough). */
export interface OAuthProof {
  repo: "foldrun-core" | "foldrun-platform" | "foldrun-web" | "foldrun-cli";
  file: string;
  test: string;
}

export interface OAuthCapability {
  id: string;
  role: OAuthRole;
  /** What it is, in a person's words. */
  title: string;
  /** The RFC or spec that defines it. */
  spec: string;
  status: OAuthStatus;
  /** How to use it (supported), what is coming (planned), or why not. */
  note: string;
  proof?: OAuthProof[];
}

const core = (file: string, test: string): OAuthProof => ({ repo: "foldrun-core", file, test });
const platform = (file: string, test: string): OAuthProof => ({ repo: "foldrun-platform", file, test });
const web = (file: string, test: string): OAuthProof => ({ repo: "foldrun-web", file, test });
const cli = (file: string, test: string): OAuthProof => ({ repo: "foldrun-cli", file, test });
const KC = "tests/e2e-oauth-keycloak.test.ts";

export const OAUTH_CAPABILITIES: OAuthCapability[] = [
  // ------------------------------------------------------------ client
  {
    id: "client.authorization-code-pkce", role: "client", title: "Authorization code with PKCE (S256)", spec: "RFC 6749 §4.1, RFC 7636",
    status: "supported", note: "Settings → Secrets → Connections or `foldrun connect`. PKCE is on for every connection.",
    proof: [platform("tests/oauth-connect.test.ts", "PKCE: on by default"), platform(KC, "authorization code + PKCE S256 + PAR"), cli("tests/cli-connect.test.ts", "connect: PKCE by default")],
  },
  {
    id: "client.refresh-rotation", role: "client", title: "Refresh, and refresh-token rotation", spec: "RFC 6749 §6, RFC 9700 §2.2.2",
    status: "supported", note: "Refreshed before every use; a rotated refresh token replaces the stored one.",
    proof: [core("tests/secret-types.test.ts", "a rotated refresh token is saved where the old one was"), core("tests/oauth-provider-fixtures.test.ts", "rotating refresh tokens: every refresh returns a new one"), platform(KC, "the refresh works and rotates")],
  },
  {
    id: "client.client-credentials", role: "client", title: "Client credentials (machine to machine)", spec: "RFC 6749 §4.4",
    status: "supported", note: "The \"OAuth — client credentials\" connection, or `foldrun secrets set NAME --kind m2m`.",
    proof: [platform(KC, "client credentials (machine to machine)")],
  },
  {
    id: "client.secret-post", role: "client", title: "Client secret in the form body", spec: "RFC 6749 §2.3.1",
    status: "supported", note: "The default (`token_auth: client_secret_post`).",
    proof: [core("tests/oauth-token.test.ts", "client_secret_post (and absent with a secret)"), platform(KC, "client_secret_post")],
  },
  {
    id: "client.secret-basic", role: "client", title: "Client secret as HTTP Basic", spec: "RFC 6749 §2.3.1",
    status: "supported", note: "`token_auth: client_secret_basic`, or `--token-auth basic`. Notion, Spotify, Reddit and Zoom need it.",
    proof: [core("tests/oauth-token.test.ts", "a Basic-only token endpoint"), platform("tests/oauth-connect.test.ts", "token_auth client_secret_basic"), platform(KC, "client_secret_basic"), cli("tests/cli-connect.test.ts", "connect --token-auth basic")],
  },
  {
    id: "client.public", role: "client", title: "Public app (no secret), PKCE only", spec: "RFC 9700 §2.1.1",
    status: "supported", note: "Leave the client secret empty.",
    proof: [platform("tests/oauth-connect.test.ts", "a public app (no secret) connects with PKCE"), platform(KC, "a public app (no secret)")],
  },
  {
    id: "client.discovery", role: "client", title: "Metadata discovery from an issuer", spec: "RFC 8414, OpenID Connect Discovery",
    status: "supported", note: "The Issuer field's Discover, or `--issuer`.",
    proof: [core("tests/oauth-discovery-revoke.test.ts", "an RFC 8414 server"), core("tests/oauth-discovery-revoke.test.ts", "refused: a document naming another issuer"), platform(KC, "discovery (RFC 8414 / OIDC)"), cli("tests/cli-connect.test.ts", "connect --issuer: the metadata fills the URLs")],
  },
  {
    id: "client.iss-parameter", role: "client", title: "Issuer in the authorization response (mix-up defence)", spec: "RFC 9207",
    status: "supported", note: "With an issuer, the `iss` that comes back must be it.",
    proof: [platform("tests/oauth-connect.test.ts", "iss: a pinned issuer must come back exactly"), platform(KC, "a callback whose iss is not the realm is refused"), cli("tests/cli-connect.test.ts", "a callback whose iss is another server is refused")],
  },
  {
    id: "client.revocation", role: "client", title: "Revocation when a connection ends", spec: "RFC 7009",
    status: "supported", note: "Deleting a connection, or reconnecting it with another app, revokes the old grant.",
    proof: [core("tests/oauth-discovery-revoke.test.ts", "revoking: the refresh token, then the cached access token"), web("tests/secrets-revoke.test.ts", "deleting revokes"), platform(KC, "revocation (RFC 7009)")],
  },
  {
    id: "client.par", role: "client", title: "Pushed authorization requests", spec: "RFC 9126",
    status: "supported", note: "Used whenever the provider has a PAR endpoint.",
    proof: [platform("tests/oauth-connect.test.ts", "PAR (RFC 9126)"), platform(KC, "authorization code + PKCE S256 + PAR"), cli("tests/cli-connect.test.ts", "with a PAR endpoint")],
  },
  {
    id: "client.token-response", role: "client", title: "Token responses as providers send them", spec: "RFC 6749 §5.1",
    status: "supported", note: "JSON or form-encoded, `expires_in` as a string, Slack's `authed_user`.",
    proof: [core("tests/oauth-token.test.ts", "Slack: a user token alone"), core("tests/oauth-token.test.ts", "a form-encoded answer"), core("tests/oauth-provider-fixtures.test.ts", "no expires_in; instance_url the agent needs"), core("tests/oauth-provider-fixtures.test.ts", "form-encoded unless asked for JSON")],
  },
  {
    id: "client.jwt-bearer", role: "client", title: "JWT bearer grant (service accounts)", spec: "RFC 7523 §2.1",
    status: "supported", note: "The service-account connection (`--kind service-account`).",
    proof: [core("tests/secret-types.test.ts", "service account with a subject")],
  },
  {
    id: "client.rar", role: "client", title: "Rich authorization requests", spec: "RFC 9396",
    status: "supported", note: "`authorization_details` as an extra authorize parameter (a JSON value).",
    proof: [platform("tests/oauth-connect.test.ts", "authorization_details (RFC 9396)")],
  },
  {
    id: "client.private-key-jwt", role: "client", title: "Signed client assertion (private_key_jwt)", spec: "RFC 7523 §2.2",
    status: "supported", note: "`token_auth: private_key_jwt` with a key you paste or foldrun makes; a certificate adds Entra's thumbprint. `--token-auth jwt`.",
    proof: [core("tests/oauth-assertion.test.ts", "an oauth2 secret with private_key_jwt refreshes"), platform("tests/oauth-connect.test.ts", "private_key_jwt: a saved app can have its key made"), platform(KC, "private_key_jwt (RFC 7523): code + PKCE + PAR signed"), cli("tests/cli-connect.test.ts", "connect --token-auth jwt --key-file")],
  },
  {
    id: "client.device", role: "client", title: "Device authorization", spec: "RFC 8628",
    status: "supported", note: "Connect with a code on any device: the Connections form, or `foldrun connect --device`. PKCE is sent with the device grant.",
    proof: [core("tests/oauth-device.test.ts", "pending, then slow_down"), platform("tests/oauth-connect.test.ts", "device authorization (RFC 8628): started for a saved app"), platform(KC, "device authorization (RFC 8628): started for a saved app, approved by the person at Keycloak"), web("tests/oauth-device-route.test.ts", "start → pending → approved → stored"), cli("tests/cli-connect.test.ts", "connect --device (RFC 8628)")],
  },
  {
    id: "client.token-exchange", role: "client", title: "Token exchange", spec: "RFC 8693",
    status: "supported", note: "A `token-exchange` secret: another secret's live token traded for a narrower one, cached. Cloud STS is covered by the keyless identity kind; a workload identity as the subject is not yet.",
    proof: [core("tests/oauth-token-exchange.test.ts", "the subject's live token is traded for a narrower one"), platform(KC, "token exchange (RFC 8693)"), cli("tests/cli-connect.test.ts", "--kind token-exchange")],
  },
  {
    id: "client.dpop", role: "client", title: "DPoP sender-constrained tokens", spec: "RFC 9449",
    status: "supported", note: "`dpop: true` on the app (`--dpop`): each connection's own key; the egress proxy signs a proof for every call through a site binding; nonces honoured.",
    proof: [core("tests/oauth-dpop-mtls.test.ts", "refresh with DPoP"), platform("tests/egress-dpop.test.ts", "a used DPoP connection gives its key"), platform(KC, "DPoP (RFC 9449): a connection made with DPoP gets a bound token"), cli("tests/cli-connect.test.ts", "connect --dpop")],
  },
  {
    id: "client.mtls", role: "client", title: "Mutual-TLS client auth and bound tokens", spec: "RFC 8705",
    status: "supported", note: "`token_auth: tls_client_auth` with the certificate and key; presented to the token URL and, through the egress proxy, on the calls the token is bound to.",
    proof: [core("tests/oauth-dpop-mtls.test.ts", "tls_client_auth (RFC 8705)"), platform("tests/egress-dpop.test.ts", "a certificate-authenticated connection gives its certificate"), platform(KC, "mutual TLS (RFC 8705)"), cli("tests/cli-connect.test.ts", "--token-auth mtls stores the certificate")],
  },
  {
    id: "client.protected-resource-metadata", role: "client", title: "An MCP server's sign-in found from its URL", spec: "RFC 9728, MCP authorization",
    status: "supported", note: "Connections → MCP server, or `foldrun connect NAME --mcp <url>`: the 401's `resource_metadata`, else the well-known places, path (and query) first; a document naming any other resource is refused, and the authorization server must list PKCE S256 and send `iss` (RFC 9207).",
    proof: [core("tests/oauth-mcp.test.ts", "the 401's resource_metadata is read first"), core("tests/oauth-mcp.test.ts", "metadata for another resource is refused"), platform("tests/oauth-mcp-connect.test.ts", "from the URL alone"), web("tests/oauth-mcp-route.test.ts", "POST { mcp }: discovered, registered"), cli("tests/cli-parity-dashboard.test.ts", "connect --mcp")],
  },
  {
    id: "client.dynamic-registration", role: "client", title: "foldrun registers itself with the server", spec: "RFC 7591, client ID metadata documents",
    status: "supported", note: "This install's client ID metadata document (`/v1/oauth/client-metadata`) when the server takes one, else dynamic registration as a public client with this install's callback, else a client id you give.",
    proof: [core("tests/oauth-mcp.test.ts", "registration (RFC 7591)"), platform("tests/oauth-mcp-connect.test.ts", "a server that takes metadata documents"), platform("tests/oauth-mcp-connect.test.ts", "no way to register"), web("tests/oauth-mcp-route.test.ts", "GET /v1/oauth/client-metadata")],
  },
  {
    id: "client.resource-indicators", role: "client", title: "Tokens for one resource", spec: "RFC 8707",
    status: "supported", note: "An app saved for an MCP server sends `resource` on the authorize, token and every refresh request; the connection is bound to the server's host, so the token never enters a sandbox.",
    proof: [platform("tests/oauth-mcp-connect.test.ts", "consented with PKCE and resource, stored bound to the server's host")],
  },
  {
    id: "client.ciba", role: "client", title: "Client-initiated backchannel authentication", spec: "OpenID CIBA",
    status: "not-needed", note: "No provider an agent needs uses it.",
  },
  // ------------------------------------------------------------ server (/v1/mcp and the REST API)
  {
    id: "server.authorization-code-pkce", role: "server", title: "Authorization code with PKCE (S256)", spec: "OAuth 2.1, MCP authorization",
    status: "supported", note: "How claude.ai and other AI apps sign in to /v1/mcp.",
    proof: [web("tests/mcp-oauth.test.ts", "the code: PKCE, once, for its own app and redirect"), web("tests/mcp-sdk-oauth.test.ts", "the MCP SDK: 401 → discovery → registration")],
  },
  {
    id: "server.refresh-rotation", role: "server", title: "Refresh rotation, reuse revokes", spec: "OAuth 2.1 §4.3.1",
    status: "supported", note: "A refresh token used twice ends the connection.",
    proof: [web("tests/mcp-oauth.test.ts", "refresh rotates; a refresh token used twice ends the connection")],
  },
  {
    id: "server.client-auth", role: "server", title: "Client secret (Basic or body), or a public app", spec: "RFC 6749 §2.3.1",
    status: "supported", note: "Registered apps choose `none`, `client_secret_post` or `client_secret_basic`.",
    proof: [web("tests/mcp-oauth.test.ts", "a confidential app proves itself with its secret")],
  },
  {
    id: "server.metadata", role: "server", title: "Authorization server and resource metadata", spec: "RFC 8414, RFC 9728",
    status: "supported", note: "`/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`.",
    proof: [web("tests/mcp-oauth.test.ts", "discovery: the resource names its server")],
  },
  {
    id: "server.registration", role: "server", title: "Dynamic registration and client metadata documents", spec: "RFC 7591, CIMD",
    status: "supported", note: "An app registers itself, or names itself by an https URL.",
    proof: [web("tests/mcp-oauth.test.ts", "registration: https or loopback redirect URIs only")],
  },
  {
    id: "server.resource-indicators", role: "server", title: "Resource indicators", spec: "RFC 8707",
    status: "supported", note: "Two resources, one server: /v1/mcp and the REST API (/v1). A token opens only the one it was issued for; one `resource` per request.",
    proof: [web("tests/mcp-oauth.test.ts", "the access token opens /v1/mcp and its tools"), web("tests/oauth-app.test.ts", "the code is bound to its resource"), web("tests/oauth-app.test.ts", "an AI app's /v1/mcp token still opens /v1/mcp only")],
  },
  {
    id: "server.iss-parameter", role: "server", title: "Issuer in the authorization response", spec: "RFC 9207",
    status: "supported", note: "Every answer carries `iss`.",
    proof: [web("tests/mcp-oauth.test.ts", "the approval page's request")],
  },
  {
    id: "server.revocation", role: "server", title: "Revocation endpoint", spec: "RFC 7009",
    status: "supported", note: "`POST /v1/mcp/oauth/revoke`: an app ends its own connection.",
    proof: [web("tests/mcp-oauth.test.ts", "revocation (RFC 7009): advertised")],
  },
  {
    id: "server.rest-api-apps", role: "server", title: "OAuth apps for the REST API, with scopes", spec: "OAuth 2.1, RFC 6749 §3.3, RFC 6750 §3.1",
    status: "supported", note: "A third-party app calls /v1 as the person who approved it, with the scopes they ticked (`account:read`, `workspaces:read`, `runs:read`, `storage:read`, `workspaces:write`, `flows:run`, `storage:write`), never above their role or outside their projects. `fapp_at_` / `fapp_rt_` tokens, checked again at every call; Settings → API keys → Connected AI apps, or `foldrun mcp connections <id>`, inspects and ends it.",
    proof: [web("tests/oauth-app.test.ts", "end to end: authorize → consent → token → call /v1 → refresh → revoke"), web("tests/oauth-app.test.ts", "never more than the person"), web("tests/oauth-app-scopes.test.ts", "nothing a person keeps for themselves is ever opened to an app"), cli("tests/cli-mcp.test.ts", "mcp connections <id> inspects one")],
  },
  {
    id: "server.client-credentials", role: "server", title: "Client credentials for machine clients", spec: "RFC 6749 §4.4",
    status: "supported", note: "An admin registers a machine client (Settings, or `foldrun mcp clients add`) with a role, projects and access; no refresh token; disconnecting it makes it `invalid_client`.",
    proof: [web("tests/mcp-oauth.test.ts", "machine clients (client credentials, part G)"), web("tests/mcp-oauth.test.ts", "a machine client can sign in with private_key_jwt"), cli("tests/cli-mcp.test.ts", "mcp clients add")],
  },
  {
    id: "server.private-key-jwt", role: "server", title: "Signed client assertion (private_key_jwt)", spec: "RFC 7523 §2.2",
    status: "supported", note: "Apps that register `jwks` or `jwks_uri` sign in with assertions; each `jti` is used once.",
    proof: [web("tests/mcp-oauth.test.ts", "private_key_jwt (RFC 7523): an app with a JWKS signs in"), core("tests/oauth-assertion.test.ts", "the verifier refuses")],
  },
  // ------------------------------------------------------------ refused, both roles
  {
    id: "refused.implicit", role: "client", title: "Implicit grant", spec: "RFC 9700 §2.1.2",
    status: "refused", note: "Tokens in the browser's URL leak; OAuth 2.1 removes it.",
  },
  {
    id: "refused.password", role: "client", title: "Resource owner password grant", spec: "RFC 9700 §2.4",
    status: "refused", note: "foldrun never holds a person's password for another service.",
  },
  {
    id: "refused.pkce-plain", role: "server", title: "PKCE `plain`", spec: "RFC 9700 §2.1.1",
    status: "refused", note: "Only S256 is accepted: `plain` protects nothing if the request is seen.",
    proof: [web("tests/mcp-oauth.test.ts", "the approval page's request")],
  },
  {
    id: "refused.wildcard-redirect", role: "server", title: "Wildcard or prefix redirect matching", spec: "RFC 9700 §4.1",
    status: "refused", note: "Redirect URIs match exactly (a loopback port may vary).",
    proof: [web("tests/mcp-oauth.test.ts", "the approval page's request")],
  },
];
