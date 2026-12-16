// Signing in to an MCP server from its URL alone (FOL-677): protected
// resource metadata (RFC 9728), the authorization server's metadata, PKCE
// S256 required, and how foldrun gets a client id (metadata document,
// RFC 7591 registration, or by hand).
//
//   node --test tests/oauth-mcp.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bearerChallenge,
  discoverMcpSignIn,
  fetchProtectedResource,
  registerMcpClient,
  clientMetadataDocument,
  mcpServerUrlProblem,
  exactHost,
} from "../src/oauth-mcp.ts";

type Route = (init?: RequestInit) => Response;
function fake(routes: Record<string, Route>) {
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    assert.equal(init?.redirect, "error", `redirects refused for ${url}`);
    const r = routes[`${init?.method ?? "GET"} ${url}`] ?? routes[url];
    return r ? r(init) : new Response("no", { status: 404 });
  };
  return { fetcher, calls };
}
const json = (doc: unknown, status = 200, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(doc), { status, headers: { "content-type": "application/json", ...headers } });

const AS = {
  issuer: "https://auth.example.com",
  authorization_endpoint: "https://auth.example.com/authorize",
  token_endpoint: "https://auth.example.com/token",
  registration_endpoint: "https://auth.example.com/register",
  code_challenge_methods_supported: ["S256"],
  authorization_response_iss_parameter_supported: true,
};

test("the URL check", () => {
  assert.match(mcpServerUrlProblem("http://mcp.example.com/mcp")!, /https/);
  assert.match(mcpServerUrlProblem("not a url")!, /URL/);
  assert.notEqual(mcpServerUrlProblem("https://u:p@mcp.example.com/mcp"), null);
  assert.match(mcpServerUrlProblem("https://[2001:db8::1]/mcp")!, /IPv6/);
  assert.equal(mcpServerUrlProblem("https://mcp.example.com/mcp"), null);
});

test("a Bearer challenge's parameters, quoted or not, and another scheme's skipped", () => {
  assert.deepEqual(bearerChallenge('Bearer resource_metadata="https://m.example.com/.well-known/oauth-protected-resource", scope="read write"'), {
    resource_metadata: "https://m.example.com/.well-known/oauth-protected-resource",
    scope: "read write",
  });
  assert.deepEqual(bearerChallenge("Bearer error=invalid_token"), { error: "invalid_token" });
  assert.deepEqual(bearerChallenge('Basic realm="x"'), {});
  // A later scheme's parameters are its own, never Bearer's (Codex, FOL-677).
  assert.deepEqual(bearerChallenge('Bearer realm="a", Basic realm="b", scope="evil", resource_metadata="https://evil.example.com/m"'), { realm: "a" });
  assert.deepEqual(bearerChallenge('Basic realm="b", Bearer scope="good"'), { scope: "good" });
  assert.deepEqual(bearerChallenge('Negotiate abc==, Bearer scope="s"'), { scope: "s" });
  assert.deepEqual(bearerChallenge(null), {});
});

test("the 401's resource_metadata is read first; the scope it names is what is asked for", async () => {
  const { fetcher, calls } = fake({
    "POST https://mcp.example.com/mcp": () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/meta", scope="issues:read"' } }),
    "https://mcp.example.com/meta": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"], scopes_supported: ["issues:read", "issues:write"] }),
    "https://auth.example.com/.well-known/oauth-authorization-server": json(AS),
  });
  const found = await discoverMcpSignIn("https://mcp.example.com/mcp", fetcher);
  assert.equal(found.resource, "https://mcp.example.com/mcp");
  assert.equal(found.scopes, "issues:read", "the challenge's scope wins over scopes_supported");
  assert.equal(found.client.authorize_url, AS.authorization_endpoint);
  assert.equal(found.client.token_auth, undefined, "a public client: no secret at the token URL");
  assert.deepEqual(found.registration, { kind: "dynamic", registration_endpoint: AS.registration_endpoint });
  assert.equal(calls[0]!.method, "POST");
  assert.match(calls[0]!.body!, /"initialize"/, "the first request is an MCP initialize with no credential");
});

test("no challenge: the well-known places, path first, then the root; a resource on the same site's root is accepted", async () => {
  const { fetcher, calls } = fake({
    "POST https://mcp.example.com/v1/mcp": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource": json({ resource: "https://mcp.example.com", authorization_servers: ["https://auth.example.com"], scopes_supported: ["a", "b"] }),
    "https://auth.example.com/.well-known/oauth-authorization-server": json({ ...AS, client_id_metadata_document_supported: true }),
  });
  const found = await discoverMcpSignIn("https://mcp.example.com/v1/mcp", fetcher);
  assert.deepEqual(calls.slice(1, 3).map((c) => c.url), [
    "https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp",
    "https://mcp.example.com/.well-known/oauth-protected-resource",
  ]);
  assert.equal(found.resource, "https://mcp.example.com", "the token is for the resource the server names");
  assert.equal(found.scopes, "a b");
  assert.deepEqual(found.registration, { kind: "metadata-document" }, "a metadata document is preferred when the server takes one");
});

test("metadata for another resource is refused (RFC 9728 §3.3)", async () => {
  // A parent path or the origin, named by the challenge's document, would
  // widen the token past the server asked about (Codex, FOL-677).
  for (const resource of ["https://evil.example.com/mcp", "https://mcp.example.com/other", "https://mcp.example.com/mcpx", "https://mcp.example.com", "https://mcp.example.com/mcp#x", "https://u@mcp.example.com/mcp"]) {
    const { fetcher } = fake({
      "POST https://mcp.example.com/mcp": () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/meta"' } }),
      "https://mcp.example.com/meta": json({ resource, authorization_servers: ["https://auth.example.com"] }),
    });
    await assert.rejects(fetchProtectedResource("https://mcp.example.com/mcp", fetcher), /refused \(RFC 9728/, resource);
  }
});

test("refusals: a server that needs no sign-in, metadata over http, no authorization server, no S256", async () => {
  await assert.rejects(
    fetchProtectedResource("https://mcp.example.com/mcp", fake({ "POST https://mcp.example.com/mcp": json({ jsonrpc: "2.0", id: 1, result: {} }) }).fetcher),
    /needs no OAuth connection/,
  );
  // A public handshake that publishes metadata is still a sign-in: the
  // well-known places are read either way.
  const open = await fetchProtectedResource("https://mcp.example.com/mcp", fake({
    "POST https://mcp.example.com/mcp": json({ jsonrpc: "2.0", id: 1, result: {} }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
  }).fetcher);
  assert.equal(open.metadata.resource, "https://mcp.example.com/mcp");
  // The path's document is for the server, not its origin.
  await assert.rejects(
    fetchProtectedResource("https://mcp.example.com/team/mcp", fake({
      "POST https://mcp.example.com/team/mcp": () => new Response("", { status: 401 }),
      "https://mcp.example.com/.well-known/oauth-protected-resource/team/mcp": json({ resource: "https://mcp.example.com/team", authorization_servers: ["https://auth.example.com"] }),
    }).fetcher),
    /refused \(RFC 9728/,
  );
  await assert.rejects(
    fetchProtectedResource("https://mcp.example.com/mcp", fake({ "POST https://mcp.example.com/mcp": () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="http://mcp.example.com/meta"' } }) }).fetcher),
    /not https/,
  );
  await assert.rejects(
    fetchProtectedResource("https://mcp.example.com/mcp", fake({
      "POST https://mcp.example.com/mcp": () => new Response("", { status: 401 }),
      "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": json({ resource: "https://mcp.example.com/mcp" }),
    }).fetcher),
    /names no authorization server/,
  );
  await assert.rejects(
    discoverMcpSignIn("https://mcp.example.com/mcp", fake({
      "POST https://mcp.example.com/mcp": () => new Response("", { status: 401 }),
      "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
      "https://auth.example.com/.well-known/oauth-authorization-server": json({ ...AS, code_challenge_methods_supported: undefined }),
    }).fetcher),
    /does not list PKCE S256/,
  );
  await assert.rejects(
    fetchProtectedResource("https://mcp.example.com/mcp", fake({ "POST https://mcp.example.com/mcp": () => new Response("", { status: 401 }) }).fetcher),
    /no OAuth sign-in found .* tried/,
  );
});

test("no registration endpoint and no metadata documents: a client registered by hand", async () => {
  const { fetcher } = fake({
    "POST https://mcp.example.com/mcp": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
    "https://auth.example.com/.well-known/oauth-authorization-server": json({ ...AS, registration_endpoint: undefined }),
  });
  assert.deepEqual((await discoverMcpSignIn("https://mcp.example.com/mcp", fetcher)).registration, { kind: "manual" });
});

test("registration (RFC 7591): a public client with foldrun's redirect; a refusal says why", async () => {
  const ok = fake({ "POST https://auth.example.com/register": json({ client_id: "dyn-123" }, 201) });
  assert.deepEqual(await registerMcpClient("https://auth.example.com/register", ["https://dash.example.com/v1/oauth/callback"], ok.fetcher, { scope: "read" }), { client_id: "dyn-123" });
  const sent = JSON.parse(ok.calls[0]!.body!);
  assert.deepEqual(sent.redirect_uris, ["https://dash.example.com/v1/oauth/callback"]);
  assert.equal(sent.token_endpoint_auth_method, "none");
  assert.deepEqual(sent.grant_types, ["authorization_code", "refresh_token"]);
  assert.equal(sent.scope, "read");
  const withSecret = fake({ "POST https://auth.example.com/register": json({ client_id: "dyn-9", client_secret: "s3" }, 201) });
  assert.deepEqual(await registerMcpClient("https://auth.example.com/register", ["https://x.example.com/cb"], withSecret.fetcher), { client_id: "dyn-9", client_secret: "s3" });
  const no = fake({ "POST https://auth.example.com/register": json({ error: "invalid_redirect_uri", error_description: "redirect not allowed" }, 400) });
  await assert.rejects(registerMcpClient("https://auth.example.com/register", ["https://x.example.com/cb"], no.fetcher), /refused to register foldrun \(400\): redirect not allowed/);
  await assert.rejects(registerMcpClient("http://auth.example.com/register", [], no.fetcher), /https/);
});

test("the client ID metadata document names its own URL as client_id", () => {
  const doc = clientMetadataDocument("https://dash.example.com/v1/oauth/client-metadata", ["https://dash.example.com/v1/oauth/callback"]);
  assert.equal(doc.client_id, "https://dash.example.com/v1/oauth/client-metadata");
  assert.equal(doc.token_endpoint_auth_method, "none");
  assert.deepEqual(doc.redirect_uris, ["https://dash.example.com/v1/oauth/callback"]);
});

test("an authorization server that does not send iss is refused (mix-up, RFC 9700 §4.4.2)", async () => {
  const routes = (as: object) => fake({
    "POST https://mcp.example.com/mcp": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
    "https://auth.example.com/.well-known/oauth-authorization-server": json(as),
  }).fetcher;
  await assert.rejects(discoverMcpSignIn("https://mcp.example.com/mcp", routes({ ...AS, authorization_response_iss_parameter_supported: undefined })), /does not send iss .* refused/);
  await assert.rejects(discoverMcpSignIn("https://mcp.example.com/mcp", routes({ ...AS, authorization_response_iss_parameter_supported: false })), /does not send iss/);
  // One that sends it is checked by the callback, which refuses an answer without it.
  assert.equal((await discoverMcpSignIn("https://mcp.example.com/mcp", routes(AS))).client.iss_parameter, true);
});

test("a query is part of the resource: its own well-known place, and a document without it is refused (RFC 9728 §3.1)", async () => {
  const { fetcher, calls } = fake({
    "POST https://mcp.example.com/mcp?team=a": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp?team=a": json({ resource: "https://mcp.example.com/mcp?team=a", authorization_servers: ["https://auth.example.com"] }),
    "https://auth.example.com/.well-known/oauth-authorization-server": json(AS),
  });
  assert.equal((await discoverMcpSignIn("https://mcp.example.com/mcp?team=a", fetcher)).resource, "https://mcp.example.com/mcp?team=a");
  assert.equal(calls[1]!.url, "https://mcp.example.com/.well-known/oauth-protected-resource/mcp?team=a");
  await assert.rejects(fetchProtectedResource("https://mcp.example.com/mcp?team=a", fake({
    "POST https://mcp.example.com/mcp?team=a": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp?team=a": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
  }).fetcher), /refused \(RFC 9728/);
});

test("a public handshake with a discovery outage is not reported as needing no sign-in", async () => {
  await assert.rejects(fetchProtectedResource("https://mcp.example.com/mcp", fake({
    "POST https://mcp.example.com/mcp": json({ jsonrpc: "2.0", id: 1, result: {} }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": () => new Response("", { status: 503 }),
  }).fetcher), (err: Error) => /no OAuth sign-in found/.test(err.message) && !/needs no OAuth/.test(err.message));
  assert.equal(exactHost("*.example.com"), false);
  assert.equal(exactHost("mcp.example.com"), true);
  assert.notEqual(mcpServerUrlProblem("https://*.example.com/mcp"), null);
});

test("discovery is bounded: at most three authorization servers are tried, once each", async () => {
  const { fetcher, calls } = fake({
    "POST https://mcp.example.com/mcp": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": json({ resource: "https://mcp.example.com/mcp", authorization_servers: Array.from({ length: 50 }, (_, i) => `https://as${i % 10}.example.com`) }),
  });
  await assert.rejects(discoverMcpSignIn("https://mcp.example.com/mcp", fetcher), /no authorization server/);
  const hosts = new Set(calls.filter((c) => c.url.includes("/.well-known/oauth-authorization-server") || c.url.includes("openid-configuration")).map((c) => new URL(c.url).host));
  assert.deepEqual([...hosts].sort(), ["as0.example.com", "as1.example.com", "as2.example.com"]);
});

test("a trailing slash is part of the identifier: /mcp/ and a document naming /mcp do not match, in the challenge or the path's place", async () => {
  await assert.rejects(fetchProtectedResource("https://mcp.example.com/mcp/", fake({
    "POST https://mcp.example.com/mcp/": () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/meta"' } }),
    "https://mcp.example.com/meta": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
  }).fetcher), /refused \(RFC 9728/);
  const { fetcher, calls } = fake({
    "POST https://mcp.example.com/mcp/": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp/": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
  });
  await assert.rejects(fetchProtectedResource("https://mcp.example.com/mcp/", fetcher), /refused \(RFC 9728/);
  assert.equal(calls[1]!.url, "https://mcp.example.com/.well-known/oauth-protected-resource/mcp/", "the path is kept as given");
  // The same spelling on both sides is accepted.
  const ok = await fetchProtectedResource("https://mcp.example.com/mcp/", fake({
    "POST https://mcp.example.com/mcp/": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp/": json({ resource: "https://mcp.example.com/mcp/", authorization_servers: ["https://auth.example.com"] }),
  }).fetcher);
  assert.equal(ok.metadata.resource, "https://mcp.example.com/mcp/");
});

test("a legacy authorization server listed first does not hide a usable second one", async () => {
  const found = await discoverMcpSignIn("https://mcp.example.com/mcp", fake({
    "POST https://mcp.example.com/mcp": () => new Response("", { status: 401 }),
    "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": json({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://old.example.com", "https://auth.example.com"] }),
    "https://old.example.com/.well-known/oauth-authorization-server": json({ ...AS, issuer: "https://old.example.com", authorization_endpoint: "https://old.example.com/a", token_endpoint: "https://old.example.com/t", authorization_response_iss_parameter_supported: false }),
    "https://auth.example.com/.well-known/oauth-authorization-server": json(AS),
  }).fetcher);
  assert.equal(found.client.issuer, "https://auth.example.com");
});

test("one rule for a resource, saved or inferred", async () => {
  const { mcpResourceProblem } = await import("../src/oauth-mcp.ts");
  assert.equal(mcpResourceProblem("https://mcp.example.com/mcp"), null);
  assert.equal(mcpResourceProblem("http://127.0.0.1:3900/mcp"), null, "loopback, as tests and a laptop use");
  for (const bad of ["http://mcp.example.com/mcp", "https://mcp.example.com/mcp#", "https://u@mcp.example.com/mcp", "https://*.example.com/mcp", "https://[2001:db8::1]/mcp", "urn:example:api"]) {
    assert.notEqual(mcpResourceProblem(bad), null, bad);
  }
});

test("a remote server cannot point the sign-in at http or loopback: the issuer, the token and registration endpoints stay https (FOL-677, C review)", async () => {
  for (const [label, as, issuer] of [
    ["issuer", { ...AS, issuer: "http://127.0.0.1:9000", authorization_endpoint: "https://a.example/authorize", token_endpoint: "https://a.example/token" }, "http://127.0.0.1:9000"],
    ["token_endpoint", { ...AS, token_endpoint: "http://127.0.0.1:9000/token" }, "https://auth.example.com"],
    ["registration_endpoint", { ...AS, registration_endpoint: "http://169.254.169.254/register" }, "https://auth.example.com"],
  ] as const) {
    const { fetcher } = fake({
      "POST https://mcp.example.com/mcp": () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/m"' } }),
      "https://mcp.example.com/m": json({ resource: "https://mcp.example.com/mcp", authorization_servers: [issuer] }),
      [`${issuer}/.well-known/oauth-authorization-server`]: json(as),
    });
    await assert.rejects(discoverMcpSignIn("https://mcp.example.com/mcp", fetcher), /not https/, label);
  }
  // A server on this machine may still use a local authorization server.
  const local = fake({
    "POST http://localhost:3000/mcp": () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="http://localhost:3000/m"' } }),
    "http://localhost:3000/m": json({ resource: "http://localhost:3000/mcp", authorization_servers: ["http://localhost:9000"] }),
    "http://localhost:9000/.well-known/oauth-authorization-server": json({ ...AS, issuer: "http://localhost:9000", authorization_endpoint: "https://a.example/authorize", token_endpoint: "http://localhost:9000/token", registration_endpoint: "http://localhost:9000/register" }),
  });
  assert.equal((await discoverMcpSignIn("http://localhost:3000/mcp", local.fetcher)).client.token_url, "http://localhost:9000/token");
});
