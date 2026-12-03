// FOL-695 from the runner's side: a run started with its own hosts
// (allowedHosts). The list is checked as the API takes it; on the record from
// the first write; and a step of the run gets it on its grant (runAllow), its
// sandbox walled whatever its level, no search door, no outside agents, no
// openapi: fetch off the list, its secrets sent to no host off the list — or
// is refused before it runs where the install cannot hold it.
//
//   node --test tests/run-hosts.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFlowRun, driveRun, waitForRun } from "../src/runner.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import { readRun, type FlowStep } from "../src/store.ts";
import { normalRunHosts, runHostAllows, runHostsProblem, RUN_HOSTS_MAX, RUN_HOSTS_UNHELD } from "../src/network.ts";
import type { EgressGrant, EgressLease } from "../src/egress.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";

test("runHostsProblem: exact host names only, at most 50; [] is a list", () => {
  assert.equal(runHostsProblem([]), null);
  assert.equal(runHostsProblem(["preview-42.example.com", "API.Example.com."]), null);
  for (const bad of ["*.example.com", "example.com:443", "127.0.0.1", "0x7f.1", "2130706433", "[::1]", "localhost", "https://x.com", "x.com/path", "", " ", "a_b.com"]) {
    assert.notEqual(runHostsProblem([bad]), null, bad);
  }
  assert.notEqual(runHostsProblem("x.com"), null, "a list, not a string");
  assert.notEqual(runHostsProblem([42]), null);
  assert.notEqual(runHostsProblem(Array.from({ length: RUN_HOSTS_MAX + 1 }, (_, i) => `h${i}.example.com`)), null);
  assert.deepEqual(normalRunHosts(["B.example.com.", "a.example.com", "b.example.com"]), ["a.example.com", "b.example.com"]);
  assert.equal(runHostAllows(["a.example.com"], "A.EXAMPLE.com:8443"), true);
  assert.equal(runHostAllows(["a.example.com"], "b.a.example.com"), false);
});

const WEB_TOOL = "---\ntransport: script\nsecrets: proxied\nname: web\nrun: run.mjs\ndescription: the web\nargs:\n  action: which\n---\n";
const DOOR = "http" + "://foldrun:tok_abcdefghijklmnop1234@egress.test:8090";

async function runHeld(opts: { front: string; allowedHosts?: string[] | null; holds?: boolean; ca?: boolean; test?: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-hosts-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, key: process.env.ANTHROPIC_API_KEY };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  process.env.ANTHROPIC_API_KEY ??= "sk-ant-api03-test-key-0000000000";
  const before = { isolation: platform.isolation, gallery: platform.galleryDir, egress: platform.egress, confines: platform.confinesBrowsing, walls: platform.wallsRestricted, holds: platform.holdsRunHosts };
  const gallery = path.join(root, "gallery");
  fs.mkdirSync(path.join(gallery, "tools", "web"), { recursive: true });
  fs.writeFileSync(path.join(gallery, "tools", "web", "tool.md"), WEB_TOOL);
  fs.writeFileSync(path.join(gallery, "tools", "web", "run.mjs"), "");
  let seen: RunInContainerArgs | null = null;
  let granted: EgressGrant | null = null;
  const lease = async (a: { grant: EgressGrant }): Promise<EgressLease> => {
    granted = a.grant;
    return {
      url: "http://egress.test/e/tok",
      search: "http://egress.test/s/tok",
      proxy: DOOR,
      ...(opts.ca === false ? {} : { ca: "-----BEGIN CERTIFICATE-----\nMA==\n-----END CERTIFICATE-----\n" }),
      enforce: false,
      commit: async () => {},
      drainLog: async () => [],
      release: async () => {},
    } as unknown as EgressLease;
  };
  registerPlatform({
    isolation: { fake: async (args: RunInContainerArgs): Promise<ContainerStepOutcome> => { seen = args; return { status: "completed", result: "ok", costUsd: 0 }; } },
    galleryDir: () => gallery,
    egress: { lease },
    confinesBrowsing: () => false,
    wallsRestricted: (kind) => kind === "fake",
    holdsRunHosts: (kind) => (opts.holds ?? true) && kind === "fake",
  });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), `---\nname: a\ndescription: x\n${opts.front}---\n\nWork.\n`);
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    const step: FlowStep = { agent: "a", instruction: "go", group: 1, optional: false };
    const run = createFlowRun("acme", "desk", [step], "f", "running", [], null, opts.test ? { test: true } : {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, opts.allowedHosts === null ? undefined : (opts.allowedHosts ?? ["preview-42.example.com"]));
    const stored = readRun("acme", "desk", run.id)!;
    void driveRun("acme", "desk", run, null, []);
    const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
    const events = done!.steps.flatMap((s) => s.events.map((e) => `${e.type}: ${e.text}`));
    return { stored, args: seen as RunInContainerArgs | null, events, status: done!.steps[0]!.status, grant: granted as EgressGrant | null };
  } finally {
    registerPlatform({ isolation: before.isolation, galleryDir: before.gallery, egress: before.egress, confinesBrowsing: before.confines, wallsRestricted: before.walls, holdsRunHosts: before.holds });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["ANTHROPIC_API_KEY", prev.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a held step: runAllow on its grant, walled at network: open, no search door, the run's list on the record", async () => {
  const r = await runHeld({ front: "tools: [web]\nnetwork: open\nweb: {actions: [search, fetch]}\n" });
  assert.deepEqual(r.stored.allowedHosts, ["preview-42.example.com"]);
  assert.equal(r.status, "completed", r.events.join("\n"));
  assert.deepEqual(r.grant!.runAllow, ["preview-42.example.com"]);
  assert.equal(r.grant!.purpose, "run-hosts", "an older proxy opens nothing for it");
  assert.equal(r.grant!.search, undefined, "no search door for a held run");
  assert.ok(!r.events.some((e) => /report only|not enforced/i.test(e) && /^info: network:/.test(e)), r.events.join("\n"));
  assert.equal(r.args!.network?.held, true);
  assert.equal(r.args!.network?.enforced, true, "walled though the lease only reports");
  assert.ok(r.args!.env.FOLDRUN_EGRESS_CA, "TLS ends at the proxy for every host: the sandbox trusts its CA");
  assert.ok(r.events.some((e) => /this run was started with its own hosts — preview-42\.example\.com/.test(e)), r.events.join("\n"));
});

test("[] is held to no host; it is not 'no list'", async () => {
  const r = await runHeld({ front: "network: trusted\n", allowedHosts: [] });
  assert.deepEqual(r.stored.allowedHosts, []);
  assert.deepEqual(r.grant!.runAllow, []);
  assert.ok(r.events.some((e) => /its own hosts — none/.test(e)), r.events.join("\n"));
});

test("an install that cannot hold a run's hosts refuses the step before it runs — never wider", async () => {
  const r = await runHeld({ front: "network: open\n", holds: false });
  assert.equal(r.status, "failed");
  assert.equal(r.args, null, "no sandbox was started");
  assert.equal(r.grant, null, "no lease was asked for");
  assert.ok(r.events.some((e) => e.includes(RUN_HOSTS_UNHELD)), r.events.join("\n"));
});

test("a lease without the proxy's CA cannot hold a held run: refused", async () => {
  const r = await runHeld({ front: "network: open\n", ca: false });
  assert.equal(r.status, "failed");
  assert.equal(r.args, null);
  assert.ok(r.events.some((e) => e.includes(RUN_HOSTS_UNHELD)), r.events.join("\n"));
});

test("a held run's outside agents are withheld, and an openapi: URL off the list is not fetched", async () => {
  const r = await runHeld({ front: "network: open\nremotes: [{name: partner, card: \"https://agents.partner.example/.well-known/agent-card.json\"}]\napis: [{name: crm, base: \"https://crm.example.com\", openapi: \"https://crm.example.com/openapi.json\"}]\n" });
  assert.ok(r.events.some((e) => /remotes: partner cannot be called: this run was started with its own hosts/.test(e)), r.events.join("\n"));
  assert.ok(r.events.some((e) => /openapi: https:\/\/crm\.example\.com\/openapi\.json not fetched/.test(e)), r.events.join("\n"));
});

test("a held step that browses with a vendor's browser is refused before it connects", async () => {
  const r = await runHeld({ front: "tools: [web]\nnetwork: open\nweb: {browse: browserbase}\n" });
  assert.equal(r.status, "failed");
  assert.ok(r.events.some((e) => /browse: refused before it connected — this run was started with its own hosts/.test(e)), r.events.join("\n"));
});

// A test run's every tunnel is read by the proxy (Codex, 3 Dec 2026), so its
// sandbox trusts the proxy's CA though it binds nothing; a live run that
// binds nothing is as it always was.
test("a test run's sandbox trusts the egress CA with no secret bound; a live one's does not", async () => {
  const front = "tools: [web]\nnetwork: open\nweb: {actions: [fetch]}\n";
  const t = await runHeld({ front, allowedHosts: null, test: true });
  assert.equal(t.status, "completed", t.events.join("\n"));
  assert.ok(t.args!.env.FOLDRUN_EGRESS_CA, "a test run reads HTTPS through the proxy's leaf");
  const live = await runHeld({ front, allowedHosts: null });
  assert.equal(live.status, "completed", live.events.join("\n"));
  assert.equal(live.args!.env.FOLDRUN_EGRESS_CA, undefined);
});
