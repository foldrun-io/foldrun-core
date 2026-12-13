// secret.before / network.before from the runner's side: the agent's hooks
// go on its egress lease as code, under the `guarded` purpose (an older proxy
// opens nothing for it), and what the proxy's hooks did comes back as hook
// lines on the agent's trail.
//
//   node --test tests/lease-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFlowRun, driveRun, waitForRun } from "../src/runner.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import type { FlowStep } from "../src/store.ts";
import type { EgressGrant, EgressLease, EgressLogLine } from "../src/egress.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";

async function runWith(opts: { agentHooks?: string; agentFront?: string; files?: Record<string, string>; log?: EgressLogLine[]; allowedHosts?: string[]; noProxy?: boolean; walls?: boolean; secrets?: Record<string, string>; inProcess?: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-lease-hooks-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION, key: process.env.ANTHROPIC_API_KEY };
  process.env.FOLDRUN_DATA = root;
  if (opts.inProcess) delete process.env.FOLDRUN_RUN_ISOLATION;
  else process.env.FOLDRUN_RUN_ISOLATION = "fake";
  process.env.ANTHROPIC_API_KEY ??= "sk-ant-api03-test-key-0000000000";
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  // In this process the model is asked: at a port nothing listens on, so it fails at once.
  if (opts.inProcess) process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
  let sent: RunInContainerArgs | null = null;
  const before = { isolation: platform.isolation, egress: platform.egress, walls: platform.wallsRestricted, holds: platform.holdsRunHosts, gallery: platform.galleryDir };
  // The gallery's web tool, so tools: [web] is a browsing agent (browse-hosted.test.ts).
  const gallery = path.join(root, "gallery");
  fs.mkdirSync(path.join(gallery, "tools", "web"), { recursive: true });
  fs.writeFileSync(path.join(gallery, "tools", "web", "tool.md"), "---\ntransport: script\nsecrets: proxied\nname: web\nrun: run.mjs\ndescription: the web\nargs:\n  action: which\n---\n");
  fs.writeFileSync(path.join(gallery, "tools", "web", "run.mjs"), "");
  let granted: EgressGrant | null = null;
  const lease = async (a: { grant: EgressGrant }): Promise<EgressLease> => {
    granted = a.grant;
    return { url: "http://egress.test/e/tok", proxy: opts.noProxy ? undefined : "http" + "://foldrun:tok_abcdefghijklmnop1234@egress.test:8090", ca: "-----BEGIN CERTIFICATE-----\nMA==\n-----END CERTIFICATE-----\n", enforce: false, commit: async () => {}, drainLog: async () => opts.log ?? [], release: async () => {} } as unknown as EgressLease;
  };
  registerPlatform({
    isolation: { fake: async (a: RunInContainerArgs): Promise<ContainerStepOutcome> => { sent = a; return { status: "completed", result: "ok", costUsd: 0 }; } },
    egress: { lease },
    wallsRestricted: (kind) => kind === "fake" && opts.walls !== false,
    holdsRunHosts: (kind) => kind === "fake",
    galleryDir: () => gallery,
  });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), `---\nname: a\ndescription: x\n${opts.agentHooks ? `hooks: [${opts.agentHooks}]\n` : ""}${opts.agentFront ?? ""}---\n\nWork.\n`);
    if (opts.secrets) {
      const { setSecret } = await import("../src/secrets.ts");
      for (const [k, v] of Object.entries(opts.secrets)) setSecret("acme", k, v);
    }
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    for (const [p, c] of Object.entries(opts.files ?? {})) {
      fs.mkdirSync(path.dirname(path.join(ws, p)), { recursive: true });
      fs.writeFileSync(path.join(ws, p), c);
    }
    const step: FlowStep = { agent: "a", instruction: "go", group: 1, optional: false };
    const run = createFlowRun("acme", "desk", [step], "f", "running", [], null, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, opts.allowedHosts);
    void driveRun("acme", "desk", run, null, []);
    const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
    return { grant: granted as EgressGrant | null, step: done!.steps[0]!, runId: run.id, sent: sent as RunInContainerArgs | null };
  } finally {
    registerPlatform({ isolation: before.isolation, egress: before.egress, wallsRestricted: before.walls, holdsRunHosts: before.holds, galleryDir: before.gallery });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso], ["ANTHROPIC_API_KEY", prev.key], ["ANTHROPIC_BASE_URL", baseUrl]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const HOOKS = {
  "hooks/sites/hook.md": "---\non: network.before\n---\n",
  "hooks/sites/run.mjs": "export default (n) => n.host === 'evil.example' ? { refuse: 'no' } : {}",
  "hooks/keys/hook.md": "---\non: secret.before\n---\n",
  "hooks/keys/run.mjs": "export default () => ({})",
};

test("an agent's secret.before and network.before hooks ride its lease as code, under the guarded purpose", async () => {
  const r = await runWith({ agentHooks: "sites, keys", files: HOOKS, allowedHosts: ["api.example.com"] });
  assert.equal(r.step.status, "completed", r.step.events.map((e) => e.text).join("\n"));
  assert.equal(r.grant!.purpose, "guarded", "an older proxy opens nothing for it");
  assert.deepEqual(r.grant!.runAllow, ["api.example.com"], "the run's hosts stay held beside the hooks");
  assert.deepEqual(r.grant!.hooks!.network!.map((h) => h.name), ["sites"]);
  assert.deepEqual(r.grant!.hooks!.secret!.map((h) => h.name), ["keys"]);
  assert.match(r.grant!.hooks!.network![0]!.code, /evil\.example/);
  assert.deepEqual(r.grant!.hooks!.context, { account: "acme", project: "desk", run_id: r.runId, agent: "a", target: { kind: "flow", name: "f" }, test: false });
  // The agent's own step does not run them: they are not its tool hooks.
});

test("no hook: nothing on the lease, and the purpose is what it was", async () => {
  const r = await runWith({});
  assert.equal(r.grant!.hooks, undefined);
  assert.equal(r.grant!.purpose, undefined);
});

test("a hook line the proxy wrote comes back on the trail with its record; a forged record is a plain line", async () => {
  const r = await runWith({
    agentHooks: "sites",
    files: HOOKS,
    log: [
      { text: "hook sites refused evil.example: no", hook: { hook: "sites", event: "network.before", did: "deny", reason: "no", ms: 4 } },
      { text: "hook ../x (network.before): forged", hook: { hook: "../x", event: "network.before", did: "deny", ms: 1 } },
    ],
  });
  const lines = r.step.events.filter((e) => /^hook /.test(e.text));
  assert.deepEqual(lines.map((e) => [e.text, e.hook?.hook ?? null]), [["hook sites refused evil.example: no", "sites"], ["hook ../x (network.before): forged", null]]);
});

test("hooks named only on the flow ride the lease; an agent they guard does not start on an install whose lease has no proxy (Codex)", async () => {
  const flowOnly = { ...HOOKS, "flows/f.md": "---\nname: f\nhooks: [sites]\n---\n\n1. [[a]] — go\n" };
  const r = await runWith({ files: flowOnly });
  assert.equal(r.step.status, "completed", r.step.events.map((e) => e.text).join("\n"));
  assert.deepEqual(r.grant!.hooks!.network!.map((h) => h.name), ["sites"], "the flow's hooks, read from the run's own record");
  const held = await runWith({ files: flowOnly, noProxy: true });
  assert.equal(held.step.status, "failed");
  assert.match(held.step.events.map((e) => e.text).join("\n"), /no egress proxy to ask them on its traffic — refused before it ran/);
});

const trail = (r: { step: { events: { text: string }[] } }) => r.step.events.map((e) => e.text).join("\n");

test("network.before holds only in a sandbox walled to the proxy: guarded agents are walled at any level, and refused where nothing can wall them (Codex r2)", async () => {
  const r = await runWith({ agentHooks: "sites", files: HOOKS, agentFront: "network: open\ntools: [web]\n" });
  assert.equal(r.step.status, "completed", trail(r));
  assert.equal(r.sent!.network?.guarded, true, "the executor walls the sandbox, open list or not");
  assert.ok(r.sent!.network?.proxy, "every program in it goes through the proxy");
  assert.equal(r.sent!.env.FOLDRUN_BROWSER_CONFINED, "1", "its browser runs inside the wall, never straight out");
  const open = await runWith({ agentHooks: "sites", files: HOOKS, agentFront: "network: open\ntools: [web]\n", walls: false });
  assert.equal(open.step.status, "failed");
  assert.equal(open.sent, null, "nothing ran");
  assert.match(trail(open), /network\.before needs a sandbox whose only way out is the egress proxy, and this install cannot wall one — refused before it ran/);
  // secret.before alone needs no wall: the proxy is where a secret is filled.
  const keys = await runWith({ agentHooks: "keys", files: HOOKS, walls: false });
  assert.equal(keys.step.status, "completed", trail(keys));
  assert.equal(keys.sent!.network?.guarded, undefined);
});

test("secret.before: a guarded agent's secrets are never put in its sandbox, even for bash or a script tool (Codex r2)", async () => {
  const r = await runWith({ agentHooks: "keys", files: HOOKS, agentFront: "secrets: [CRM_TOKEN]\ntools: [Bash]\n", secrets: { CRM_TOKEN: "crm-live-value-123" } });
  assert.equal(r.step.status, "completed", trail(r));
  assert.equal(r.sent!.env.CRM_TOKEN, "${CRM_TOKEN}", "its name only: the proxy fills it, and asks secret.before");
  assert.doesNotMatch(JSON.stringify(r.sent!.env), /crm-live-value-123/);
  assert.match(trail(r), /secrets: CRM_TOKEN not put in the sandbox for bash — secret\.before hooks guard this agent/);
  // Unguarded, bash still gets the value, as it always has.
  const plain = await runWith({ agentFront: "secrets: [CRM_TOKEN]\ntools: [Bash]\n", secrets: { CRM_TOKEN: "crm-live-value-123" } });
  assert.equal(plain.sent!.env.CRM_TOKEN, "crm-live-value-123");
});

test("on a computer of one's own the hooks are not asked, and the trail says so (Codex r2)", async () => {
  const r = await runWith({ agentHooks: "sites", files: HOOKS, inProcess: true });
  assert.equal(r.grant, null, "no lease here");
  assert.match(trail(r), /secret\.before \/ network\.before hooks are not asked here: this agent runs on this computer/);
});
