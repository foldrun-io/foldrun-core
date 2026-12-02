// FOL-668: reuse: / inputs: / context: — the format, the check, and what the step is handed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFlow, STEP_OPTION_KEYS, type FlowStep } from "../src/store.ts";
import { lintFlow } from "../src/flow-lint.ts";
import { reuseAgentProblem, effectiveReuseProblem, replyOnlyVerify } from "../src/step-reuse.ts";
import type { RunInContainerArgs, ContainerStepOutcome } from "../src/run-container.ts";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import { registerPlatform, platform } from "../src/platform.ts";

const flow = (steps: string) => parseFlow("f.md", `---\ntrigger: manual\n---\n\n${steps}\n`);

test("reuse:, inputs: and context: are step options", () => {
  for (const k of ["reuse", "inputs", "context"]) assert.ok(STEP_OPTION_KEYS.has(k), k);
  const s = flow("1. [[checker]] — Check the page.\n   reuse: true\n   inputs: workspace/storage/site/pricing/**, workspace/storage/plan.md\n   context: inputs").steps[0]!;
  assert.equal(s.reuse, true);
  assert.deepEqual(s.inputs, ["storage/site/pricing/**", "storage/plan.md"]);
  assert.equal(s.context, "inputs");
  assert.equal(s.problems, undefined);
});

test("inputs: none is an empty list; a path outside workspace/ or with .. is a problem", () => {
  assert.deepEqual(flow("1. [[c]] — x\n   inputs: none").steps[0]!.inputs, []);
  const bad = flow("1. [[c]] — x\n   inputs: storage/a.md, workspace/../secrets.json, workspace/ok.md").steps[0]!;
  assert.deepEqual(bad.inputs, ["ok.md"]);
  assert.match(bad.problems?.[0] ?? "", /^inputs: .*workspace\/…/);
});

test("context: takes all or inputs; reuse: takes true or false", () => {
  assert.match(flow("1. [[c]] — x\n   context: some").steps[0]!.problems?.[0] ?? "", /all \(the default\) or inputs/);
  assert.match(flow("1. [[c]] — x\n   reuse: maybe").steps[0]!.problems?.[0] ?? "", /true or false/);
  assert.equal(flow("1. [[c]] — x\n   reuse: false").steps[0]!.reuse, undefined);
  assert.equal(flow("1. [[c]] — x\n   context: all").steps[0]!.context, "all");
});

test("reuse: needs inputs: and refuses everything that is not one read-only answer", () => {
  const s = flow(
    ["1!. [[c]] — x", "   reuse: true", "   ask: which?", "   wait: 1h", "   delegate: [[a]]", "   loop: 2", "   each: lines", "   verify: npm test"].join("\n"),
  ).steps[0]!;
  const p = s.problems ?? [];
  assert.ok(p.some((x) => /needs inputs:/.test(x)), p.join("\n"));
  for (const what of ["approve", "ask:", "wait:", "delegate:", "loop:/until:", "each:", "this verify:"]) assert.ok(p.some((x) => x.includes(`— ${what} cannot go with reuse:`)), `${what}\n${p.join("\n")}`);
  assert.ok(p.every((x) => x.startsWith("reuse: —")));
});

test("run: and [[flow:]] cannot reuse; reply-only verify can", () => {
  assert.ok((flow("1. [[c]] — x\n   reuse: true\n   inputs: none\n   run: npm test").steps[0]!.problems ?? []).some((x) => x.includes("run: cannot go with reuse:")));
  assert.ok((flow("1. [[flow:other]] — x\n   reuse: true\n   inputs: none").steps[0]!.problems ?? []).some((x) => x.includes("[[flow:other]] cannot go with reuse:")));
  assert.equal(flow("1. [[c]] — x\n   reuse: true\n   inputs: none\n   verify: matches: ^PASS").steps[0]!.problems, undefined);
  for (const v of ["contains: ok", "not-contains: FAIL", "matches: x"]) assert.ok(replyOnlyVerify(v), v);
  for (const v of ["judge: it is right", "file: storage/x", "npm test"]) assert.ok(!replyOnlyVerify(v), v);
});

test("check errors on a reuse: problem and warns on context: inputs without inputs:", () => {
  const f = flow("1. [[c]] — x\n   reuse: true\n\n2. [[d]] — y\n   context: inputs");
  const w = lintFlow(f, { agents: ["c", "d"] });
  assert.ok(w.some((x) => x.level === "error" && x.message.startsWith("reuse: — needs inputs:") && /read-only checker/.test(x.detail ?? "")), JSON.stringify(w));
  assert.ok(w.some((x) => x.level !== "error" && x.message.startsWith("context: inputs — without inputs:")), JSON.stringify(w));
});

test("check names the grant that stops an agent from running a reuse: step", () => {
  const f = flow("1. [[c]] — x\n   reuse: true\n   inputs: none");
  const w = lintFlow(f, { agents: ["c"], reuseAgents: { c: "its tools: grant Bash" } });
  assert.ok(w.some((x) => x.level === "error" && x.message === "reuse: — c cannot run a reused step: its tools: grant Bash"), JSON.stringify(w));
  assert.ok(!lintFlow(f, { agents: ["c"], reuseAgents: { c: null } }).some((x) => x.message.includes("cannot run a reused step")));
});

test("a reusable checker agent is read only, without install, secrets, hooks, runtime or outside tools", () => {
  const ok = { tools: ["read"], disallowedTools: ["install"] };
  assert.equal(reuseAgentProblem(ok), null);
  assert.match(reuseAgentProblem({ tools: ["read"] }) ?? "", /install/);
  assert.match(reuseAgentProblem({ tools: ["write"], disallowedTools: ["install"] }) ?? "", /grant Write, Edit/);
  assert.match(reuseAgentProblem({ tools: ["read", "web"], disallowedTools: ["install"] }) ?? "", /grant web/);
  assert.match(reuseAgentProblem({ tools: ["read", "[[mytool]]"], disallowedTools: ["install"] }) ?? "", /project's own tools \(mytool\)/);
  assert.match(reuseAgentProblem({ ...ok, secrets: ["TOKEN"] }) ?? "", /secrets/);
  assert.match(reuseAgentProblem({ ...ok, hooks: ["guard"] }) ?? "", /hooks/);
  assert.match(reuseAgentProblem({ ...ok, runtime: { packages: ["x"] } }) ?? "", /runtime/);
  assert.match(reuseAgentProblem({ ...ok, mcpServers: { a: {} } }) ?? "", /mcpServers/);
  assert.equal(reuseAgentProblem({ ...ok, mcpServers: {} }), null, "an empty map grants nothing");
});

test("the runner's effective check refuses anything past reading in a sandboxed ordinary run", () => {
  const base = { allowedTools: ["Read", "Glob", "Grep"], secretNames: [], hookNames: [], runtimeDeclared: false, outward: false, sandboxed: true, testRun: false, specialRun: null };
  assert.equal(effectiveReuseProblem(base), null);
  assert.match(effectiveReuseProblem({ ...base, allowedTools: [...base.allowedTools, "install"] }) ?? "", /install/);
  assert.match(effectiveReuseProblem({ ...base, secretNames: ["K"] }) ?? "", /secrets/);
  assert.match(effectiveReuseProblem({ ...base, hookNames: ["h"] }) ?? "", /hooks/);
  assert.match(effectiveReuseProblem({ ...base, runtimeDeclared: true }) ?? "", /runtime/);
  assert.match(effectiveReuseProblem({ ...base, outward: true }) ?? "", /outward/);
  assert.match(effectiveReuseProblem({ ...base, sandboxed: false }) ?? "", /sandbox/);
  assert.match(effectiveReuseProblem({ ...base, testRun: true }) ?? "", /test run/);
  assert.equal(effectiveReuseProblem({ ...base, specialRun: "an A2A run" }), "an A2A run");
});

// ── what a step is handed ───────────────────────────────────────────────────

type Fake = (args: RunInContainerArgs) => Promise<ContainerStepOutcome>;
const ok = (result: string, data?: unknown): ContainerStepOutcome =>
  ({ status: "completed", result, ...(data !== undefined ? { data } : {}), costUsd: 0, usage: null, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 10 } } as ContainerStepOutcome);

async function withWs(fake: Fake, files: Record<string, string>, body: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-reuse-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  const prevIso = platform.isolation;
  const prevRuns = platform.runsCommands;
  registerPlatform({ isolation: { fake }, runsCommands: (k: string) => k === "fake" });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
      fs.writeFileSync(path.join(ws, rel), text);
    }
    await body();
  } finally {
    registerPlatform({ isolation: prevIso, runsCommands: prevRuns });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const AGENTS = {
  "agents/builder/agent.md": "---\nname: builder\ndescription: builds\ntools: [write]\n---\n\nBuild.\n",
  "agents/checker/agent.md": "---\nname: checker\ndescription: checks\ntools: [read]\ndisallowedTools: [install]\n---\n\nCheck.\n",
};

test("context: inputs hands the step its instruction and inputs, never the earlier results or data", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    return seen.length === 1 ? ok("BUILDER SUMMARY: rewrote the header", { pages: ["pricing"] }) : ok("PASS");
  };
  await withWs(fake, AGENTS, async () => {
    const steps: FlowStep[] = [
      { agent: "builder", instruction: "build", group: 1, optional: false, output: "json" },
      { agent: "checker", instruction: "check pricing", group: 2, optional: false, context: "inputs", inputs: ["storage/site/pricing/**"] },
      { agent: "checker", instruction: "check all", group: 2, optional: false },
    ];
    const run = startFlowRun("acme", "desk", steps, "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed", JSON.stringify(done?.steps.map((s) => s.events)));
    const inputs = seen.slice(1).map((a) => a.input);
    const narrow = inputs.find((i) => String(i.prompt).startsWith("check pricing"))!;
    const wide = inputs.find((i) => String(i.prompt).startsWith("check all"))!;
    assert.ok(!String(narrow.prompt).includes("previous_step_results"), String(narrow.prompt));
    assert.ok(!String(narrow.prompt).includes("previous_step_data"));
    assert.ok(!String(narrow.prompt).includes("BUILDER SUMMARY"));
    assert.match(String(narrow.prompt), /<inputs>\n[^]*workspace\/storage\/site\/pricing\/\*\*\n<\/inputs>/);
    assert.match(String(wide.prompt), /<previous_step_results>[^]*BUILDER SUMMARY/, "context: all (the default) is today's behaviour");
    assert.match(String(wide.prompt), /<previous_step_data>/);
    assert.equal(done!.steps[1]!.context, "inputs");
    assert.deepEqual(done!.steps[1]!.inputs, ["storage/site/pricing/**"]);
  });
});

test("context: inputs on a command step: no previous file and no stdin either", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    if (seen.length === 2) {
      args.emit("info", "run: npm test", { commandStarted: true });
      args.emit("info", "run: the command exited 0", { exitCode: 0 });
    }
    return seen.length === 1 ? ok("[1,2]", [1, 2]) : ok("tested");
  };
  const files = { ...AGENTS, "agents/builder/agent.md": "---\nname: builder\ndescription: builds\ntools: [code]\n---\n\nBuild.\n" };
  await withWs(fake, files, async () => {
    const run = startFlowRun("acme", "desk", [
      { agent: "builder", instruction: "list", group: 1, optional: false, output: "json" },
      { agent: "builder", instruction: "test", group: 2, optional: false, run: "npm test", context: "inputs" },
    ], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(seen.length, 2, JSON.stringify(done?.steps.map((s) => s.events)));
    const a = seen[1]!.input;
    assert.equal(a.command, "npm test");
    assert.equal(a.commandStdin, undefined);
    assert.equal(a.commandFiles?.previous, undefined);
  });
});

// ── key and manifest ───────────────────────────────────────────────────────

import { resolveManifest, fsManifestIo, reuseKey, canonicalJson, entryUsable, digestOf, REUSE_MAX_AGE_MS, type ReuseKeyParts } from "../src/step-reuse.ts";
import { globMatcher } from "../src/engine-tools.ts";

const parts = (over: Partial<ReuseKeyParts> = {}): ReuseKeyParts => ({
  tenant: "acme", workspace: "desk", agent: "checker", system: "S", prompt: "P",
  route: { provider: null, model: "m", translator: null, effort: null, maxOutputTokens: null, maxTurns: null, limits: {} },
  manifest: [{ path: "storage/a.md", sha256: "x", mtimeMs: 1, size: 1 }], runtime: { image: "i", size: "small" },
  checks: { verify: null, output: null, schema: null }, ...over,
});

test("the key is canonical, and every part moves it", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } }), '{"a":{"c":[3,{"e":0,"f":1}],"d":2},"b":1}');
  const k = reuseKey(parts());
  assert.equal(k, reuseKey(parts()));
  assert.match(k, /^[0-9a-f]{64}$/);
  const moved = [
    parts({ tenant: "other" }), parts({ workspace: "w2" }), parts({ agent: "a2" }), parts({ system: "S2" }), parts({ prompt: "P2" }),
    parts({ route: { ...parts().route, model: "m2" } }), parts({ route: { ...parts().route, limits: { calls: 3 } } }),
    parts({ manifest: [{ path: "storage/a.md", sha256: "y", mtimeMs: 1, size: 1 }] }),
    parts({ manifest: [{ path: "storage/a.md", sha256: "x", mtimeMs: 2, size: 1 }] }),
    parts({ runtime: { image: "i2", size: "small" } }), parts({ checks: { verify: "contains: x", output: null, schema: null } }),
  ];
  for (const p of moved) assert.notEqual(reuseKey(p), k, JSON.stringify(p));
});

test("the manifest pins matched inputs and the step's sources, sorted, and refuses a link", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-manifest-"));
  try {
    const w = (rel: string, t: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), t); };
    w("storage/site/pricing/index.html", "<h1>Pricing</h1>");
    w("storage/site/pricing/plans.json", "{}");
    w("storage/site/about/index.html", "about");
    w("agents/checker/agent.md", "agent");
    w("runs/r1.json", "{}");
    const io = fsManifestIo(globMatcher);
    const m = resolveManifest(root, ["storage/site/pricing/**"], ["agents/checker/agent.md", "AGENTS.md"], io);
    assert.equal(m.problem, null);
    assert.deepEqual(m.entries.map((e) => e.path), ["agents/checker/agent.md", "storage/site/pricing/index.html", "storage/site/pricing/plans.json"]);
    assert.match(m.entries[1]!.sha256, /^[0-9a-f]{64}$/);
    fs.symlinkSync("/etc/hosts", path.join(root, "storage/site/pricing/link.html"));
    assert.match(resolveManifest(root, ["storage/site/pricing/**"], [], io).problem ?? "", /symbolic link/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a kept entry is used only for its key, with an intact reply, within 7 days", () => {
  const now = Date.parse("2026-12-03T00:00:00Z");
  const e = { key: "k", run: "r", step: 1, attempt: "a", at: new Date(now - 3600_000).toISOString(), result: "PASS", resultDigest: digestOf("PASS") };
  assert.equal(entryUsable(e, "k", now), null);
  assert.equal(entryUsable(e, "other", now), "another key");
  assert.match(entryUsable({ ...e, result: "FAIL" }, "k", now) ?? "", /digest/);
  assert.match(entryUsable({ ...e, at: new Date(now - REUSE_MAX_AGE_MS - 1).toISOString() }, "k", now) ?? "", /7 days/);
});
