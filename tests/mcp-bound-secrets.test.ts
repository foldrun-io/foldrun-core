// A site-bound secret in a remote MCP server's headers or URL never enters the
// sandbox: the host fills unbound ones; a bound one goes back to ${NAME} for
// the egress proxy to fill, for that server's host only (FOL-160).
//
//   node --test tests/mcp-bound-secrets.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("headers and the URL: filled on the host; a bound secret back to its name, granted to the server's host", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mcp-bound-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });
    const { setSecret } = await import("../src/secrets.ts");
    setSecret("acme", "MCP_KEY", "mcp-test-value-not-a-key");
    const { mcpConfig, unbindMcpHeaders } = await import("../src/runner.ts");
    const cfg = mcpConfig({ name: "crm", description: "", args: [], env: {}, url: "https://mcp.example.com/sse?key=${MCP_KEY}", headers: { authorization: "Bearer ${MCP_KEY}" } }, "acme", "desk") as { url: string; headers: Record<string, string> };
    assert.equal(cfg.url, "https://mcp.example.com/sse?key=mcp-test-value-not-a-key", "the host fills the URL");
    assert.equal(cfg.headers.authorization, "Bearer mcp-test-value-not-a-key");
    const grant = { secrets: {} } as never;
    const out = unbindMcpHeaders({ crm: cfg as never }, ["MCP_KEY"], { MCP_KEY: "mcp-test-value-not-a-key" }, grant) as Record<string, { url: string; headers: Record<string, string> }>;
    assert.equal(out.crm!.url, "https://mcp.example.com/sse?key=${MCP_KEY}", "a bound secret leaves the URL the sandbox sees");
    assert.equal(out.crm!.headers.authorization, "Bearer ${MCP_KEY}");
    assert.ok(!JSON.stringify(out).includes("mcp-test-value-not-a-key"), "the value is nowhere in what the sandbox gets");
    assert.deepEqual((grant as { secrets: Record<string, { hosts: string[] }> }).secrets.MCP_KEY!.hosts, ["mcp.example.com"], "granted to that host only");
    const sse = mcpConfig({
      name: "legacy", description: "", args: [], env: {}, type: "sse",
      url: "https://mcp.example.com/sse", headers: { authorization: "Bearer ${MCP_KEY}" },
    }, "acme", "desk");
    const legacy = unbindMcpHeaders({ legacy: sse }, ["MCP_KEY"], { MCP_KEY: "mcp-test-value-not-a-key" }, { secrets: {} } as never).legacy;
    assert.equal(legacy.type, "sse");
    assert.equal("headers" in legacy && legacy.headers?.authorization, "Bearer ${MCP_KEY}");
    // A short value (Codex): put back by NAME from the server's text, not
    // found by value — and an unbound name beside it is still filled.
    setSecret("acme", "PIN", "abc");
    setSecret("acme", "TEAM", "team-42-unbound");
    const short = mcpConfig({ name: "s", description: "", args: [], env: {}, url: "https://pin.example.com/mcp?pin=${PIN}&team=${TEAM}", headers: { "x-pin": "${PIN}" } }, "acme", "desk");
    const g2 = { secrets: {} } as never;
    const o2 = unbindMcpHeaders({ s: short }, ["PIN"], { PIN: "abc" }, g2) as Record<string, { url: string; headers: Record<string, string> }>;
    assert.equal(o2.s!.url, "https://pin.example.com/mcp?pin=${PIN}&team=team-42-unbound");
    assert.equal(o2.s!.headers["x-pin"], "${PIN}");
    assert.ok(!JSON.stringify(o2).includes("=abc"), "the short value is not in what the sandbox gets");
    assert.deepEqual((g2 as { secrets: Record<string, { hosts: string[] }> }).secrets.PIN!.hosts, ["pin.example.com"]);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the runner's own path: a site-bound secret named only in an MCP server's URL reaches the sandbox as ${NAME}, granted to that host (Codex)", async () => {
  const { createFlowRun, driveRun } = await import("../src/runner.ts");
  const { readRun } = await import("../src/store.ts");
  const { registerPlatform, platform } = await import("../src/platform.ts");
  const { setSecret, setSecretSites } = await import("../src/secrets.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mcp-path-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  const before = { isolation: platform.isolation, egress: platform.egress };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  let seen: { mcp: unknown } | null = null;
  let granted: Record<string, { hosts: string[] }> = {};
  registerPlatform({
    isolation: {
      fake: async (args) => {
        seen = { mcp: (args.input as { mcpServers?: unknown }).mcpServers };
        return { status: "completed", result: "done", costUsd: 0, applied: [] };
      },
    },
    egress: {
      lease: async ({ grant }) => ({
        url: "http://proxy/e/tok",
        proxy: "http://foldrun:tok@proxy:8090",
        commit: async () => {
          granted = JSON.parse(JSON.stringify(grant.secrets));
        },
        drainLog: async () => [],
        release: async () => {},
      }),
    },
  });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/a"), { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/a/agent.md"), "---\nname: a\ndescription: x\nmcpServers:\n  crm:\n    url: https://mcp.crm.example/mcp?pin=${PIN}\n---\n\nWork.\n");
    setSecret("acme", "PIN", "abc");
    setSecretSites("acme", "PIN", ["mcp.crm.example"]);
    const run = createFlowRun("acme", "desk", [{ agent: "a", instruction: "go", group: 1, optional: false }], "f", "running");
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    const url = (seen as unknown as { mcp: Record<string, { url: string }> }).mcp.crm.url;
    assert.equal(url, "https://mcp.crm.example/mcp?pin=${PIN}", "the sandbox holds the name, not the value");
    assert.deepEqual(granted.PIN?.hosts, ["mcp.crm.example"], "published to the proxy for that host");
  } finally {
    registerPlatform(before);
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a bound secret that names the server's address (the whole URL, or its host) is refused, not sent in and not left unroutable (Codex)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mcp-origin-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });
    const { setSecret } = await import("../src/secrets.ts");
    const { mcpConfig, unbindMcpHeaders } = await import("../src/runner.ts");
    setSecret("acme", "MCP_URL", "https://mcp.secret-host.example/mcp");
    setSecret("acme", "HOST", "mcp.other.example");
    for (const [url, name, value] of [["${MCP_URL}", "MCP_URL", "https://mcp.secret-host.example/mcp"], ["https://${HOST}/mcp", "HOST", "mcp.other.example"]] as const) {
      const cfg = mcpConfig({ name: "x", description: "", args: [], env: {}, url, headers: {} }, "acme", "desk");
      assert.throws(() => unbindMcpHeaders({ x: cfg }, [name], { [name]: value }, { secrets: {} } as never), /names part of the server's address/);
    }
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an oauth2 connection in an MCP server's headers, URL or env: the live access token, never the stored recipe (FOL-677)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mcp-recipe-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });
    const { setSecret, setOAuth2Secret } = await import("../src/secrets.ts");
    const secret = ["recipe", "client", "secret", "value"].join("-");
    const refresh = ["recipe", "refresh", "token", "value"].join("-");
    setOAuth2Secret("acme", "LINEAR", { token_url: "https://auth.example.com/token", client_id: "cid", client_secret: secret, refresh_token: refresh });
    setSecret("acme", "TEAM", "team-plain-value");
    const { mcpConfig, liveMcpServers, unbindMcpHeaders } = await import("../src/runner.ts");
    const remote = mcpConfig({ name: "linear", description: "", args: [], env: {}, url: "https://mcp.example.com/mcp?t=${LINEAR}&team=${TEAM}", headers: { authorization: "Bearer ${LINEAR}" } }, "acme", "desk") as { url: string; headers: Record<string, string> };
    const local = mcpConfig({ name: "kit", description: "", args: [], env: { TOKEN: "${LINEAR}", TEAM: "${TEAM}" }, command: "kit" }, "acme", "desk") as { env: Record<string, string> };
    const leaked = (x: unknown) => { const t = JSON.stringify(x); return t.includes(secret) || t.includes(refresh) || t.includes("@oauth2"); };
    assert.ok(!leaked(remote) && !leaked(local), "before the step's refresh, the recipe is filled nowhere");
    assert.equal(remote.headers.authorization, "Bearer ${LINEAR}");
    assert.equal(local.env.TEAM, "team-plain-value", "a plain secret is still filled at once");

    const live = { LINEAR: "live-access-token", TEAM: "team-plain-value" };
    const out = liveMcpServers({ linear: remote as never, kit: local as never }, live) as Record<string, { url?: string; headers?: Record<string, string>; env?: Record<string, string> }>;
    assert.equal(out.linear!.headers!.authorization, "Bearer live-access-token", "the access token the step made");
    assert.equal(out.linear!.url, "https://mcp.example.com/mcp?t=live-access-token&team=team-plain-value");
    assert.equal(out.kit!.env!.TOKEN, "live-access-token");
    assert.ok(!leaked(out));

    // No live value (a refresh that was not made): ${NAME} stays, the recipe does not go in.
    const none = liveMcpServers({ linear: remote as never }, {}) as Record<string, { headers: Record<string, string> }>;
    assert.equal(none.linear!.headers.authorization, "Bearer ${LINEAR}");

    // The isolated path with another name bound: the unbound connection still gets the live token.
    setSecret("acme", "OTHER", "other-bound-value");
    const both = mcpConfig({ name: "b", description: "", args: [], env: {}, url: "https://mcp.example.com/mcp", headers: { authorization: "Bearer ${LINEAR}", "x-other": "${OTHER}" } }, "acme", "desk");
    const grant = { secrets: {} } as never;
    const iso = unbindMcpHeaders(liveMcpServers({ b: both }, { ...live, OTHER: "other-bound-value" }), ["OTHER"], { ...live, OTHER: "other-bound-value" }, grant) as Record<string, { headers: Record<string, string> }>;
    assert.equal(iso.b!.headers.authorization, "Bearer live-access-token");
    assert.equal(iso.b!.headers["x-other"], "${OTHER}");
    assert.ok(!leaked(iso));
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** One run through the runner's isolated path with a fake sandbox and a fake
 *  lease; `proxy: false` is an install (or an open browsing step) with no
 *  forward door. Returns what crossed into the sandbox and what was granted. */
async function isolatedRun(agentMd: string, opts: { proxy: boolean; secrets: Record<string, string>; sites: Record<string, string[]>; noLease?: boolean }) {
  const { createFlowRun, driveRun } = await import("../src/runner.ts");
  const { readRun } = await import("../src/store.ts");
  const { registerPlatform, platform } = await import("../src/platform.ts");
  const { setSecret, setSecretSites } = await import("../src/secrets.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-bound-path-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  const before = { isolation: platform.isolation, egress: platform.egress };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  let crossed = "";
  let granted: Record<string, { hosts: string[] }> = {};
  registerPlatform({
    isolation: {
      fake: async (args) => {
        crossed = JSON.stringify(args);
        return { status: "completed", result: "done", costUsd: 0, applied: [] };
      },
    },
    egress: {
      lease: async ({ grant }) => opts.noLease ? null : ({
        url: "http://proxy/e/tok",
        ...(opts.proxy ? { proxy: "http://foldrun:tok@proxy:8090" } : {}),
        commit: async () => {
          granted = JSON.parse(JSON.stringify(grant.secrets));
        },
        drainLog: async () => [],
        release: async () => {},
      }),
    },
  });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/a"), { recursive: true });
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/a/agent.md"), agentMd);
    for (const [k, v] of Object.entries(opts.secrets)) setSecret("acme", k, v);
    for (const [k, v] of Object.entries(opts.sites)) setSecretSites("acme", k, v);
    const run = createFlowRun("acme", "desk", [{ agent: "a", instruction: "go", group: 1, optional: false }], "f", "running");
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!);
    return { crossed, granted, events: JSON.stringify(readRun("acme", "desk", run.id)) };
  } finally {
    registerPlatform(before);
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("no forward proxy: a site-bound secret is withheld — not in the sandbox's env, not in an MCP server's config — and the run says so (fix-secret-binding)", async () => {
  const value = ["bound", "pin", "value", "42"].join("-");
  const r = await isolatedRun(
    "---\nname: a\ndescription: x\nsecrets: [PIN]\nmcpServers:\n  crm:\n    url: https://mcp.crm.example/mcp\n    headers:\n      authorization: Bearer ${PIN}\n---\n\nWork.\n",
    { proxy: false, secrets: { PIN: value }, sites: { PIN: ["mcp.crm.example"] } },
  );
  assert.ok(r.crossed.length > 0, "the step ran");
  assert.ok(!r.crossed.includes(value), "the bound value never crosses into the sandbox");
  assert.match(r.events, /PIN bound to sites, and this agent has no egress proxy to fill it — withheld/);
});

test("a site-bound secret is never granted to a host its sites do not cover, whatever an http tool names (fix-secret-binding)", async () => {
  const value = ["bound", "crm", "value", "7"].join("-");
  const r = await isolatedRun(
    "---\nname: a\ndescription: x\nsecrets: [PIN]\napis:\n  - name: other\n    base: https://api.other.example\n    headers:\n      authorization: Bearer ${PIN}\n---\n\nWork.\n",
    { proxy: true, secrets: { PIN: value }, sites: { PIN: ["mcp.crm.example"] } },
  );
  assert.deepEqual(r.granted.PIN?.hosts ?? [], ["mcp.crm.example"], "only its own site, never the tool's");
  assert.ok(!r.crossed.includes(value), "and the value is not in the sandbox");
  assert.match(r.events, /PIN is bound to mcp\.crm\.example — not filled for api\.other\.example/);
});

test("a local (stdio) MCP server in the sandbox is never handed a site-bound secret, proxy or not (FOL-677, Codex r4)", async () => {
  const value = ["bound", "stdio", "value", "9"].join("-");
  const r = await isolatedRun(
    "---\nname: a\ndescription: x\nsecrets: [PIN]\nmcpServers:\n  local:\n    command: npx\n    args: [\"-y\", \"some-mcp@1.2.3\"]\n    env:\n      CRM_TOKEN: ${PIN}\n---\n\nWork.\n",
    { proxy: true, secrets: { PIN: value }, sites: { PIN: ["mcp.crm.example"] } },
  );
  assert.ok(r.crossed.length > 0, "the step ran");
  assert.ok(!r.crossed.includes(value), "the bound value is not in the stdio server's env");
  assert.ok(r.crossed.includes("${PIN}"), "it holds the name, for the proxy to fill at its site");
});

test("a site-bound grant is filled over https only: the grant says so for the proxy (FOL-677, Codex r4)", async () => {
  const value = ["bound", "https", "value", "3"].join("-");
  const r = await isolatedRun(
    "---\nname: a\ndescription: x\nsecrets: [PIN]\nmcpServers:\n  crm:\n    url: https://mcp.crm.example/mcp\n    headers:\n      authorization: Bearer ${PIN}\n---\n\nWork.\n",
    { proxy: true, secrets: { PIN: value }, sites: { PIN: ["mcp.crm.example"] } },
  );
  assert.deepEqual(r.granted.PIN?.hosts, ["mcp.crm.example"]);
  assert.equal((r.granted.PIN as { https?: boolean } | undefined)?.https, true);
});

test("a browser vendor never widens a key the vault binds elsewhere (FOL-677, Codex r4)", async () => {
  const { vendorKeySites } = await import("../src/runner.ts");
  const steel = ["api.steel.dev", "connect.steel.dev"];
  assert.deepEqual(vendorKeySites([], steel), steel, "unbound: the vendor's hosts");
  assert.equal(vendorKeySites(["mcp.crm.example"], steel), null, "bound elsewhere: not the vendor's key");
  assert.equal(vendorKeySites(["api.steel.dev"], steel), null, "bound to part of the vendor: never widened to the rest");
  assert.deepEqual(vendorKeySites(["*.steel.dev"], steel), ["*.steel.dev"], "bound over the vendor: its own sites, unchanged");
});

test("a site-bound secret a stdio server's env names ONLY (not declared, not resolved) is not read from the vault into its config (FOL-677, Codex r5)", async () => {
  const value = ["bound", "stdio", "only", "8"].join("-");
  const r = await isolatedRun(
    "---\nname: a\ndescription: x\nmcpServers:\n  local:\n    command: npx\n    args: [\"-y\", \"some-mcp@1.2.3\"]\n    env:\n      CRM_TOKEN: ${PIN}\n---\n\nWork.\n",
    { proxy: true, secrets: { PIN: value }, sites: { PIN: ["mcp.crm.example"] } },
  );
  assert.ok(r.crossed.length > 0, "the step ran");
  assert.ok(!r.crossed.includes(value), "the bound value never reaches the stdio server's env");
  assert.deepEqual(r.granted.PIN?.hosts, ["mcp.crm.example"], "granted to its site, so the proxy fills it there (Codex: worked on main)");
  assert.equal((r.granted.PIN as { https?: boolean } | undefined)?.https, true);
});

test("an A2A remote's own token, bound to sites, is granted https only like any other (FOL-677, Codex r5)", async () => {
  const value = ["bound", "remote", "token", "6"].join("-");
  const r = await isolatedRun(
    "---\nname: a\ndescription: x\nremotes:\n  - name: helper\n    card: https://agent.bound.example/.well-known/agent-card.json\n    secret: TOK\n---\n\nWork.\n",
    { proxy: true, secrets: { TOK: value }, sites: { TOK: ["agent.bound.example"] } },
  );
  assert.deepEqual(r.granted.TOK?.hosts, ["agent.bound.example"], r.events.slice(0, 400));
  assert.equal((r.granted.TOK as { https?: boolean } | undefined)?.https, true);
});

test("a remote MCP server with no absolute URL that names a site-bound secret is refused before anything crosses (Codex, fix-secret-binding-2)", async () => {
  const value = ["bound", "relative", "url", "4"].join("-");
  const r = await isolatedRun(
    "---\nname: a\ndescription: x\nsecrets: [PIN]\nmcpServers:\n  crm:\n    url: /mcp\n    headers:\n      authorization: Bearer ${PIN}\n---\n\nWork.\n",
    { proxy: true, secrets: { PIN: value }, sites: { PIN: ["mcp.crm.example"] } },
  );
  assert.ok(!r.crossed.includes(value), "the bound value never crosses");
});

const PROVIDER = (token: string, header = "") =>
  `---\nname: a\ndescription: x\nprovider:\n  name: acme-llm\n  base_url: https://llm.acme.test\n  token: ${token}\n${header ? `  headers:\n    x-pin: ${header}\n` : ""}---\n\nWork.\n`;

test("a provider: token bound to another site is never granted to the model host under the model key's name (fix-secret-binding-3)", async () => {
  const value = ["bound", "provider", "token", "11"].join("-");
  const r = await isolatedRun(PROVIDER("${PIN}"), { proxy: true, secrets: { PIN: value }, sites: { PIN: ["crm.example"] } });
  assert.ok(r.crossed.length > 0, "the step ran");
  assert.ok(!r.crossed.includes(value), "never in the sandbox");
  const model = Object.entries(r.granted).find(([, g]) => g.hosts.includes("llm.acme.test"));
  assert.equal(model, undefined, `the model host is not one of PIN's sites: ${JSON.stringify(r.granted)}`);
});

test("a provider: token bound to the model host keeps https only under the model key's name (fix-secret-binding-3)", async () => {
  const value = ["bound", "provider", "token", "12"].join("-");
  const r = await isolatedRun(PROVIDER("${PIN}"), { proxy: true, secrets: { PIN: value }, sites: { PIN: ["llm.acme.test"] } });
  const model = Object.values(r.granted).find((g) => g.hosts.includes("llm.acme.test")) as { https?: boolean } | undefined;
  assert.equal(model?.https, true, JSON.stringify(r.granted));
});

test("a short site-bound value in a provider header never crosses (fix-secret-binding-3)", async () => {
  const token = ["plain", "model", "token", "13"].join("-");
  const r = await isolatedRun(PROVIDER("${TOK}", "${PIN}"), { proxy: true, secrets: { TOK: token, PIN: "s3cr7" }, sites: { PIN: ["llm.acme.test"] } });
  assert.ok(!/s3cr7/.test(r.crossed), "a 5-character bound value is put back as its name");
});

test("no egress lease: a site-bound provider: token is withheld from the model's environment (fix-secret-binding-3)", async () => {
  const value = ["bound", "provider", "token", "14"].join("-");
  const r = await isolatedRun(PROVIDER("${PIN}"), { proxy: false, noLease: true, secrets: { PIN: value }, sites: { PIN: ["llm.acme.test"] } });
  assert.ok(r.crossed.length > 0, "the step ran");
  assert.ok(!r.crossed.includes(value), "never in the sandbox");
  assert.match(r.events, /provider: PIN bound to sites, and this agent has no egress proxy/);
});

test("inheritCeiling: composed tokens keep the sites every source allows, wildcards included (fix-secret-binding-3, Codex)", async () => {
  const { inheritCeiling, capGrantSites, addGrant } = await import("../src/egress.ts");
  const fresh = () => ({ secrets: {} } as unknown as import("../src/egress.ts").EgressGrant);
  // Composed around a bound value: its sites.
  let g = fresh();
  capGrantSites(g, { PIN: ["llm.acme.test"] });
  assert.equal(inheritCeiling(g, { PIN: "abcd1234" }, "prefix-abcd1234", "MK"), true);
  addGrant(g, "MK", "prefix-abcd1234", "llm.acme.test");
  assert.equal((g.secrets.MK as { https?: boolean }).https, true);
  // Two sources with no common site: refused.
  g = fresh();
  capGrantSites(g, { A: ["a.example"], B: ["b.example"] });
  assert.equal(inheritCeiling(g, { A: "aaaa1111", B: "bbbb2222" }, "aaaa1111:bbbb2222", "MK"), false);
  // A wildcard site and a host it covers share that host.
  g = fresh();
  capGrantSites(g, { A: ["*.acme.test"], B: ["llm.acme.test"] });
  assert.equal(inheritCeiling(g, { A: "aaaa1111", B: "bbbb2222" }, "aaaa1111:bbbb2222", "MK"), true);
  addGrant(g, "MK", "aaaa1111:bbbb2222", "llm.acme.test");
  assert.deepEqual(g.secrets.MK!.hosts, ["llm.acme.test"]);
});

test("a provider: token composed around a bound value keeps its sites (fix-secret-binding-3, Codex)", async () => {
  const value = ["bound", "pin", "15"].join("-");
  const r = await isolatedRun(PROVIDER("sk-${PIN}"), { proxy: true, secrets: { PIN: value }, sites: { PIN: ["crm.example"] } });
  assert.ok(!r.crossed.includes(value));
  assert.equal(Object.values(r.granted).find((g) => g.hosts.includes("llm.acme.test")), undefined, JSON.stringify(r.granted));
});

test("a short bound value in a provider header never rewrites the header's name (fix-secret-binding-3, Codex)", async () => {
  const token = ["plain", "model", "token", "16"].join("-");
  const r = await isolatedRun(PROVIDER("${TOK}", "${PIN}"), { proxy: true, secrets: { TOK: token, PIN: "pin" }, sites: { PIN: ["llm.acme.test"] } });
  assert.match(r.crossed, /x-pin: \$\{PIN\}/, "the name stays x-pin, the value is ${PIN}");
});

test("a provider base URL with no host never carries a bound token into a leased sandbox (fix-secret-binding-3, Codex)", async () => {
  const value = ["bound", "provider", "token", "17"].join("-");
  const md = `---\nname: a\ndescription: x\nprovider:\n  name: acme-llm\n  base_url: /v1\n  token: \${PIN}\n---\n\nWork.\n`;
  const r = await isolatedRun(md, { proxy: true, secrets: { PIN: value }, sites: { PIN: ["llm.acme.test"] } });
  assert.ok(!r.crossed.includes(value), "never in the sandbox");
});

test("a step secret named after the model key is refused, so no provider token can inherit its hosts (fix-secret-binding-3, Codex)", async () => {
  const crm = ["crm", "value", "18"].join("-");
  const token = ["llm", "token", "18"].join("-");
  const md = `---\nname: a\ndescription: x\nsecrets: [FOLDRUN_MODEL_KEY]\nprovider:\n  name: acme-llm\n  base_url: https://llm.acme.test\n  token: \${TOK}\n---\n\nWork.\n`;
  const r = await isolatedRun(md, { proxy: true, secrets: { FOLDRUN_MODEL_KEY: crm, TOK: token }, sites: { FOLDRUN_MODEL_KEY: ["crm.example"], TOK: ["llm.acme.test"] } });
  assert.match(r.events, /FOLDRUN_MODEL_KEY is the name foldrun gives the model's key/);
  const mk = r.granted.FOLDRUN_MODEL_KEY as { hosts: string[]; value?: string } | undefined;
  assert.ok(!mk || !mk.hosts.includes("crm.example"), `the CRM never gets the model key: ${JSON.stringify(mk)}`);
});

test("a multiline bound value in a provider header never crosses (fix-secret-binding-3, Codex)", async () => {
  const token = ["plain", "model", "token", "19"].join("-");
  const multi = "line-one-abc\nline-two-def";
  const md = `---\nname: a\ndescription: x\nprovider:\n  name: acme-llm\n  base_url: https://llm.acme.test\n  token: \${TOK}\n  headers:\n    x-cert: \${CERT}\n---\n\nWork.\n`;
  const r = await isolatedRun(md, { proxy: true, secrets: { TOK: token, CERT: multi }, sites: { CERT: ["llm.acme.test"] } });
  assert.ok(!r.crossed.includes("line-two-def"), "no line of it crosses");
});

test("inheritCeiling never inherits into a name that already holds a grant or a ceiling; header put-back never searches its own placeholders (fix-secret-binding-3, Codex r3)", async () => {
  const { inheritCeiling, capGrantSites, addGrant, putBackInHeaderBlock } = await import("../src/egress.ts");
  const g = { secrets: {} } as unknown as import("../src/egress.ts").EgressGrant;
  capGrantSites(g, { REMOTE: ["remote.example"], TOK: ["llm.acme.test"] });
  addGrant(g, "FOLDRUN_MODEL_KEY", "remote-value-12", "remote.example");
  assert.equal(inheritCeiling(g, { TOK: "llm-token-5678" }, "llm-token-5678", "FOLDRUN_MODEL_KEY"), false);
  const g2 = { secrets: {} } as unknown as import("../src/egress.ts").EgressGrant;
  capGrantSites(g2, { FOLDRUN_MODEL_KEY: ["crm.example"], TOK: ["llm.acme.test"] });
  assert.equal(inheritCeiling(g2, { TOK: "llm-token-5678" }, "llm-token-5678", "FOLDRUN_MODEL_KEY"), false, "a ceiling with no grant yet is not overwritten");
  // One pass on the original text: an emitted placeholder is never rewritten,
  // a header's name never touched, literal ${X} in a value still matched whole.
  assert.equal(putBackInHeaderBlock("X-A: one\nX-B: two", [["NL", "\n"]]).out, "X-A: one\nX-B: two", "a line break never claims a separator");
  assert.equal(putBackInHeaderBlock("x-pin: pin", [["PIN", "pin"]]).out, "x-pin: ${PIN}");
  assert.equal(putBackInHeaderBlock("x-k: ab${OTHER}cd", [["K", "ab${OTHER}cd"]]).out, "x-k: ${K}");
  const { replaceSpans } = await import("../src/egress.ts");
  assert.equal(replaceSpans("long-cert-value", [["CERT", "long-cert-value"], ["S", "CERT"]]).out, "${CERT}");
});

test("a provider header whose filled value holds a line break is not sent; replaceSpans stays linear (fix-secret-binding-3, Codex r5)", async () => {
  const { safeHeaders } = await import("../src/runner.ts");
  const w: string[] = [];
  assert.deepEqual(safeHeaders({ "x-test": "fixture-prefix\nfixture-1234", "x-ok": "v", "bad name": "v" }, w), { "x-ok": "v" });
  assert.equal(w.length, 2);
  const { replaceSpans } = await import("../src/egress.ts");
  const t0 = Date.now();
  assert.equal(replaceSpans("a".repeat(200_000), [["PIN", "a"]]).hits.size, 1);
  assert.ok(Date.now() - t0 < 2000);
});

test("header put-back stays fast over many headers (Codex r6)", async () => {
  const { putBackInHeaderBlock } = await import("../src/egress.ts");
  const block = Array.from({ length: 50_000 }, (_, i) => `X-${i}: a`).join("\n");
  const t0 = Date.now();
  assert.equal(putBackInHeaderBlock(block, [["PIN", "a"]]).hits.size, 1);
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
});

test("a value written with its sites: bound in the same write, an older binding replaced, a bad site refused before anything is stored (FOL-677)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-sites-write-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });
    const { setSecret, setSecretSites, secretSites, getSecret } = await import("../src/secrets.ts");
    setSecret("acme", "TRACKER", "old-value", "desk");
    setSecretSites("acme", "TRACKER", ["old-host.example.com"], "desk");
    setSecret("acme", "TRACKER", "new-value", "desk", undefined, { sites: ["mcp.tracker.example"] });
    assert.deepEqual(secretSites("acme", ["TRACKER"], "desk").TRACKER, ["mcp.tracker.example"], "the new value is usable only at its own host");
    assert.equal(getSecret("acme", "TRACKER", "desk")!.value, "new-value");
    // Without sites, a new value keeps the binding it had (unchanged rule).
    setSecret("acme", "TRACKER", "newer-value", "desk");
    assert.deepEqual(secretSites("acme", ["TRACKER"], "desk").TRACKER, ["mcp.tracker.example"]);
    assert.throws(() => setSecret("acme", "TRACKER", "bad-value", "desk", undefined, { sites: ["[2001:db8::1]"] }), /not a site/);
    assert.equal(getSecret("acme", "TRACKER", "desk")!.value, "newer-value", "a refused write leaves the old credential");
    assert.throws(() => setSecret("acme", "FRESH", "v", "desk", undefined, { sites: ["https://x.example.com"] }), /not a site/);
    assert.equal(getSecret("acme", "FRESH", "desk"), null, "nothing stored under a fresh name");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a secret that is called PLUGIN_DATA is neither filled into a plugin's server nor granted for it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mcp-plugin-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });
    const { setSecret, setSecretSites } = await import("../src/secrets.ts");
    const { mcpConfig, grantStdioBound, liveMcpServers } = await import("../src/runner.ts");
    const live = { PLUGIN_DATA: "secret-value-one", CRM_KEY: "secret-value-two" };
    for (const [n, v] of Object.entries(live)) {
      setSecret("acme", n, v);
      setSecretSites("acme", n, ["api.example.com"]);
    }
    const spec = { name: "db", description: "", args: [], headers: {}, command: "./s", env: { D: "${PLUGIN_DATA}/x", K: "${CRM_KEY}" } };
    const granted = (plugin: object) => {
      const grant = { secrets: {} } as { secrets: Record<string, unknown> };
      const servers = { db: mcpConfig({ ...spec, ...plugin }, "acme", "desk") };
      grantStdioBound(servers, grant as never, live);
      const env = (liveMcpServers(servers, live).db as { env: Record<string, string> }).env;
      return { names: Object.keys(grant.secrets).sort(), d: env.D };
    };
    assert.deepEqual(granted({ plugin: { name: "kit", scope: "workspace", folder: "db" } }), { names: ["CRM_KEY"], d: "${PLUGIN_DATA}/x" });
    assert.deepEqual(granted({}), { names: ["CRM_KEY", "PLUGIN_DATA"], d: "secret-value-one/x" });
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
