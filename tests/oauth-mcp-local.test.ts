// Signing in to an MCP server on a person's computer (FOL-696): the
// authorize URL, the loopback callback's checks, the token steps, and the
// bearer fetch a signed-in server's transport uses.
//
//   node --test tests/oauth-mcp-local.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mcpAuthorizeUrl, checkMcpCallback, exchangeMcpCode, refreshMcpToken, pkcePair, McpTokenError, type McpSignIn } from "../src/oauth-mcp.ts";
import { bearerFetch, McpSignedOutCall } from "../src/engine-mcp.ts";

const signIn = {
  resource: "https://mcp.example.com",
  resource_metadata_url: "https://mcp.example.com/.well-known/oauth-protected-resource",
  scopes: "read write",
  client: { issuer: "https://auth.example.com", authorize_url: "https://auth.example.com/authorize", token_url: "https://auth.example.com/token", iss_parameter: true, metadata_url: "x", metadata: {} },
  registration: { kind: "dynamic", registration_endpoint: "https://auth.example.com/register" },
} as unknown as McpSignIn;

test("the authorize URL carries PKCE S256, state, the resource and the scope", () => {
  const u = new URL(mcpAuthorizeUrl(signIn, { clientId: "c1", redirectUri: "http://127.0.0.1:5555/callback", state: "s1", codeChallenge: "ch" }));
  const p = Object.fromEntries(u.searchParams);
  assert.equal(u.origin + u.pathname, "https://auth.example.com/authorize");
  assert.deepEqual(p, { response_type: "code", client_id: "c1", redirect_uri: "http://127.0.0.1:5555/callback", state: "s1", code_challenge: "ch", code_challenge_method: "S256", resource: "https://mcp.example.com", scope: "read write" });
  assert.throws(() => mcpAuthorizeUrl({ ...signIn, client: { ...signIn.client, par_required: true } }, { clientId: "c", redirectUri: "r", state: "s", codeChallenge: "c" }), /PAR/);
  assert.throws(() => mcpAuthorizeUrl({ ...signIn, client: { ...signIn.client, authorize_url: "http://auth.example.com/a" } }, { clientId: "c", redirectUri: "r", state: "s", codeChallenge: "c" }), /https/);
});

test("pkce: a 43-character verifier and its S256 challenge", () => {
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, crypto.createHash("sha256").update(verifier).digest("base64url"));
});

test("the callback: strays leave it open, a wrong iss or an error ends it, a code passes", () => {
  const e = { state: "st", issuer: "https://auth.example.com" };
  const q = (s: string) => new URLSearchParams(s);
  assert.ok("stray" in checkMcpCallback(q("code=a"), e), "no state");
  assert.ok("stray" in checkMcpCallback(q("state=other&code=a&iss=https://auth.example.com"), e), "another state");
  assert.ok("stray" in checkMcpCallback(q("state=st&state=st&code=a"), e), "state twice");
  assert.match((checkMcpCallback(q("state=st&code=a"), e) as { failed: string }).failed, /iss/);
  assert.match((checkMcpCallback(q("state=st&code=a&iss=https://evil.example.com"), e) as { failed: string }).failed, /evil/);
  assert.match((checkMcpCallback(q("state=st&iss=https://auth.example.com"), e) as { failed: string }).failed, /exactly one/);
  assert.match((checkMcpCallback(q("state=st&code=a&error=x&iss=https://auth.example.com"), e) as { failed: string }).failed, /exactly one/);
  assert.match((checkMcpCallback(q("state=st&error=access_denied&error_description=no&iss=https://auth.example.com"), e) as { failed: string }).failed, /access_denied — no/);
  assert.deepEqual(checkMcpCallback(q("state=st&code=abc&iss=https://auth.example.com"), e), { code: "abc" });
});

function tokenServer(answer: (form: URLSearchParams) => Response) {
  const seen: URLSearchParams[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    assert.equal(url, "https://auth.example.com/token");
    assert.equal(init?.redirect, "error");
    const form = new URLSearchParams(String(init?.body));
    seen.push(form);
    return answer(form);
  };
  return { fetcher, seen };
}
const tok = (doc: unknown, status = 200) => new Response(JSON.stringify(doc), { status, headers: { "content-type": "application/json" } });

test("exchange and refresh send the resource, the public client id, and read the tokens", async () => {
  const t = tokenServer(() => tok({ access_token: "A", refresh_token: "R", token_type: "Bearer", expires_in: 3600 }));
  const got = await exchangeMcpCode(signIn, "c1", { code: "k", codeVerifier: "v", redirectUri: "http://127.0.0.1:1/callback" }, t.fetcher);
  assert.equal(got.access_token, "A");
  assert.equal(got.refresh_token, "R");
  assert.ok(got.expires_at! > Date.now() + 3500_000);
  assert.deepEqual(Object.fromEntries(t.seen[0]!), { grant_type: "authorization_code", code: "k", code_verifier: "v", redirect_uri: "http://127.0.0.1:1/callback", resource: "https://mcp.example.com", client_id: "c1" });
  await refreshMcpToken(signIn, "c1", "R", t.fetcher);
  assert.deepEqual(Object.fromEntries(t.seen[1]!), { grant_type: "refresh_token", refresh_token: "R", resource: "https://mcp.example.com", client_id: "c1" });
});

test("token refusals are told apart: a spent grant, a passing failure, a wrong token type", async () => {
  const run = async (r: Response) => refreshMcpToken(signIn, "c1", "R", tokenServer(() => r).fetcher).then(() => null, (e: McpTokenError) => e.kind);
  assert.equal(await run(tok({ error: "invalid_grant" }, 400)), "grant");
  assert.equal(await run(tok({ error: "server_error" }, 503)), "transient");
  assert.equal(await run(tok({}, 429)), "transient");
  assert.equal(await run(tok({ error: "invalid_client" }, 401)), "refused");
  assert.equal(await run(tok({ access_token: "A", token_type: "DPoP" })), "refused");
  const down = await refreshMcpToken(signIn, "c1", "R", async () => { throw new Error("ECONNRESET"); }).catch((e: McpTokenError) => e.kind);
  assert.equal(down, "transient");
});

function mcpServer(status: (n: number, auth: string | null, body: string) => number) {
  const calls: { url: string; auth: string | null; body: string; redirect?: string }[] = [];
  const base = (async (input: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: String(input), auth, body, redirect: init?.redirect });
    return new Response("{}", { status: status(calls.length, auth, body) });
  }) as typeof fetch;
  return { base, calls };
}

test("bearer fetch: the token goes to the approved address only, redirects refused", async () => {
  const m = mcpServer(() => 200);
  const f = bearerFetch(new URL("https://mcp.example.com/mcp"), async () => "T1", m.base);
  await f("https://mcp.example.com/mcp", { method: "POST", body: "{}" });
  await f("https://mcp.example.com/other", { method: "GET" });
  await f("https://evil.example.com/mcp", { method: "GET" });
  assert.deepEqual(m.calls.map((c) => [c.url, c.auth, c.redirect]), [
    ["https://mcp.example.com/mcp", "Bearer T1", "error"],
    ["https://mcp.example.com/other", null, "error"],
    ["https://evil.example.com/mcp", null, "error"],
  ]);
});

test("bearer fetch: a 401 renews once and sends tools/list again with the fresh token", async () => {
  const asked: (string | undefined)[] = [];
  const m = mcpServer((_n, auth) => (auth === "Bearer OLD" ? 401 : 200));
  const f = bearerFetch(new URL("https://mcp.example.com/mcp"), async (o) => { asked.push(o.rejected); return o.rejected ? "NEW" : "OLD"; }, m.base);
  const res = await f("https://mcp.example.com/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
  assert.equal(res.status, 200);
  assert.deepEqual(asked, [undefined, "OLD"]);
  assert.deepEqual(m.calls.map((c) => c.auth), ["Bearer OLD", "Bearer NEW"]);
});

test("bearer fetch: a tools/call refused with 401 is never sent twice; the token is still renewed", async () => {
  const asked: (string | undefined)[] = [];
  const m = mcpServer(() => 401);
  const f = bearerFetch(new URL("https://mcp.example.com/mcp"), async (o) => { asked.push(o.rejected); return "T"; }, m.base);
  const call = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "delete_everything" } });
  await assert.rejects(f("https://mcp.example.com/mcp", { method: "POST", body: call }), McpSignedOutCall);
  assert.equal(m.calls.length, 1, "one request, no replay");
  assert.deepEqual(asked, [undefined, "T"]);
  // A batch with one unsafe member is not sent again either.
  const m2 = mcpServer(() => 401);
  const f2 = bearerFetch(new URL("https://mcp.example.com/mcp"), async () => "T", m2.base);
  await assert.rejects(f2("https://mcp.example.com/mcp", { method: "POST", body: JSON.stringify([{ method: "ping" }, { method: "tools/call" }]) }), McpSignedOutCall);
  assert.equal(m2.calls.length, 1);
});

test("bearer fetch: signed out (bearer throws) sends nothing", async () => {
  const m = mcpServer(() => 200);
  const f = bearerFetch(new URL("https://mcp.example.com/mcp"), async () => { throw new Error("signed out"); }, m.base);
  await assert.rejects(f("https://mcp.example.com/mcp", { method: "POST", body: "{}" }), /signed out/);
  assert.equal(m.calls.length, 0);
});

test("a token answer without token_type is refused; a lifetime of 0 is spent, not endless", async () => {
  const run = (doc: unknown) => refreshMcpToken(signIn, "c1", "R", tokenServer(() => tok(doc)).fetcher);
  await assert.rejects(run({ access_token: "A" }), (e: McpTokenError) => e.kind === "refused");
  const z = await run({ access_token: "A", token_type: "bearer", expires_in: 0 });
  assert.ok(z.expires_at! <= Date.now());
  await assert.rejects(refreshMcpToken({ ...signIn, client: { ...signIn.client, token_url: "http://127.0.0.1/token" } }, "c1", "R", async () => tok({})), /not https/);
  assert.throws(() => mcpAuthorizeUrl({ ...signIn, client: { ...signIn.client, authorize_url: "http://127.0.0.1/a" } }, { clientId: "c", redirectUri: "r", state: "s", codeChallenge: "c" }), /https/);
});

test("bearer fetch: a POST given as a Request is not replayed, keeps its headers; the query is part of the approved address", async () => {
  const m = mcpServer(() => 401);
  const f = bearerFetch(new URL("https://mcp.example.com/mcp?tenant=a"), async () => "T", m.base);
  const call = new Request("https://mcp.example.com/mcp?tenant=a", { method: "POST", headers: { "x-keep": "1" }, body: JSON.stringify({ method: "tools/call" }) });
  await assert.rejects(f(call), McpSignedOutCall);
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0]!.auth, "Bearer T");
  const m2 = mcpServer(() => 200);
  const f2 = bearerFetch(new URL("https://mcp.example.com/mcp?tenant=a"), async () => "T", m2.base);
  await f2("https://mcp.example.com/mcp?tenant=b", { method: "POST", body: "{}" });
  assert.equal(m2.calls[0]!.auth, null, "another tenant's query gets no token");
});

test("bearer fetch: a tools/call whose renewal fails still says its outcome is not known", async () => {
  const m = mcpServer(() => 401);
  const f = bearerFetch(new URL("https://mcp.example.com/mcp"), async (o) => { if (o.rejected) throw new Error("signed out of x"); return "T"; }, m.base);
  await assert.rejects(f("https://mcp.example.com/mcp", { method: "POST", body: JSON.stringify({ method: "tools/call" }) }), (e: Error) => e instanceof McpSignedOutCall && /may not have run/.test(e.message) && /signed out of x/.test(e.message));
});

test("bearer fetch: a Request's own abort signal stays with it", async () => {
  const seen: (AbortSignal | null | undefined)[] = [];
  const base = (async (_i: unknown, init?: RequestInit) => { seen.push(init?.signal); if (init?.signal?.aborted) throw new Error("aborted"); return new Response("{}"); }) as typeof fetch;
  const f = bearerFetch(new URL("https://mcp.example.com/mcp"), async () => "T", base);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(f(new Request("https://mcp.example.com/mcp", { method: "POST", body: "{}", signal: ac.signal })), /aborted/);
  assert.equal(seen[0]?.aborted, true);
});
