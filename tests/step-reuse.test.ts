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
import { matchesRunFilter } from "../src/runs-filter.ts";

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
  assert.ok(w.some((x) => x.level === "error" && x.message === "reuse: — c cannot reuse an answer: its tools: grant Bash"), JSON.stringify(w));
  assert.ok(!lintFlow(f, { agents: ["c"], reuseAgents: { c: null } }).some((x) => x.message.includes("cannot reuse an answer")));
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
  const base = { allowedTools: ["Read", "Glob", "Grep"], secretNames: [], hookNames: [], runtimeDeclared: false, outward: false, sandboxed: true, testRun: false, reachesOut: [] as string[], specialRun: null };
  assert.equal(effectiveReuseProblem(base), null);
  assert.match(effectiveReuseProblem({ ...base, allowedTools: [...base.allowedTools, "install"] }) ?? "", /install/);
  assert.match(effectiveReuseProblem({ ...base, secretNames: ["K"] }) ?? "", /secrets/);
  assert.match(effectiveReuseProblem({ ...base, hookNames: ["h"] }) ?? "", /hooks/);
  assert.match(effectiveReuseProblem({ ...base, runtimeDeclared: true }) ?? "", /runtime/);
  assert.match(effectiveReuseProblem({ ...base, outward: true }) ?? "", /outward/);
  assert.match(effectiveReuseProblem({ ...base, reachesOut: ["consults writer"] }) ?? "", /reach past its files \(consults writer\)/);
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

import { resolveManifest, fsManifestIo, reuseKey, canonicalJson, entryUsable, digestOf, answerDigest, REUSE_MAX_AGE_MS, REPLY_ASSERTION, contextStepProblems, type ReuseKeyParts } from "../src/step-reuse.ts";
import { VERIFY_ASSERTION } from "../src/step-exec.ts";
import { splitInputs } from "../src/store.ts";
import { globMatcher } from "../src/engine-tools.ts";

const parts = (over: Partial<ReuseKeyParts> = {}): ReuseKeyParts => ({
  tenant: "acme", workspace: "desk", agent: "checker", system: "S", prompt: "P",
  route: { provider: null, model: "m", translator: null, effort: null, outputCeiling: null, maxTurns: null, limits: {}, timeoutSec: null, budgetUsd: null },
  manifest: [{ path: "storage/a.md", sha256: "x", mtimeMs: 1, size: 1 }], runtime: { image: "i", slimImage: "s", core: "c", size: "small" },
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
    parts({ runtime: { image: "i2", slimImage: "s", core: "c", size: "small" } }), parts({ runtime: { image: "i", slimImage: "s2", core: "c", size: "small" } }),
    parts({ route: { ...parts().route, timeoutSec: 60 } }), parts({ route: { ...parts().route, outputCeiling: 64000 } }), parts({ route: { ...parts().route, budgetUsd: 1 } }),
    parts({ checks: { verify: "contains: x", output: null, schema: null } }), parts({ checks: { verify: null, output: "json", schema: { type: "object", required: ["z"] } } }),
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
    w("agents/checker/outputs/old.md", "last run's");
    const keep = (rel: string) => !rel.startsWith("agents/checker/outputs/");
    const m = resolveManifest(root, ["storage/site/pricing/**"], ["agents/checker/**"], ["AGENTS.md"], io, keep);
    assert.equal(m.problem, null);
    assert.deepEqual(m.entries.map((e) => e.path), ["agents/checker/agent.md", "storage/site/pricing/index.html", "storage/site/pricing/plans.json"]);
    assert.match(m.entries[1]!.sha256, /^[0-9a-f]{64}$/);
    // An input named outright is pinned even where the step's own sources are filtered (Codex r1, B11).
    const named = resolveManifest(root, ["agents/checker/outputs/old.md"], ["agents/checker/**"], [], io, keep);
    assert.ok(named.entries.some((e) => e.path === "agents/checker/outputs/old.md"));
    fs.symlinkSync("/etc/hosts", path.join(root, "storage/site/pricing/link.html"));
    assert.match(resolveManifest(root, ["storage/site/pricing/**"], [], [], io).problem ?? "", /symbolic link/);
    // A tree that could not be listed whole is no manifest (B11).
    const partial = { ...io, list: () => null };
    assert.match(resolveManifest(root, ["storage/**"], [], [], partial).problem ?? "", /more files than can be pinned|could not be read/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a kept entry is used only for its key, with an intact reply, within 7 days", () => {
  const now = Date.parse("2026-12-03T00:00:00Z");
  const e = { key: "k", run: "r", step: 1, attempt: "a", at: new Date(now - 3600_000).toISOString(), result: "PASS", resultDigest: answerDigest({ result: "PASS", conclusion: null, data: { n: 1 } }), hasData: true, data: { n: 1 } as unknown };
  assert.equal(entryUsable(e, "k", now), null);
  assert.equal(entryUsable(e, "other", now), "another key");
  assert.match(entryUsable({ ...e, result: "FAIL" }, "k", now) ?? "", /digest/);
  // The digest binds the data too, and whether there is any (Codex r1, B4).
  assert.match(entryUsable({ ...e, data: { n: 2 } }, "k", now) ?? "", /digest/);
  assert.match(entryUsable({ ...e, hasData: false, data: undefined }, "k", now) ?? "", /digest/);
  assert.notEqual(answerDigest({ result: "x", data: null, hasData: true }), answerDigest({ result: "x", hasData: false }));
  void digestOf;
  assert.match(entryUsable({ ...e, at: new Date(now - REUSE_MAX_AGE_MS - 1).toISOString() }, "k", now) ?? "", /7 days/);
});

// ── acceptance: cloudhost's shape, end to end ───────────────────────────────

async function withPinWs(fake: Fake, files: Record<string, string>, body: (ws: string) => Promise<void>) {
  const prevPinned = platform.holdsPinned;
  registerPlatform({ holdsPinned: (k: string) => k === "fake" });
  try {
    await withWs(fake, files, async () => body(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk")));
  } finally {
    registerPlatform({ holdsPinned: prevPinned });
  }
}

const PAGES = {
  ...AGENTS,
  "storage/site/pricing/index.html": "<h1>Pricing</h1><p>$25</p>",
  "storage/site/about/index.html": "<h1>About</h1>",
  "storage/site/secret-notes.md": "not for the checker",
};
const checkSteps = (): FlowStep[] => [
  { agent: "checker", instruction: "Check the pricing page.", group: 1, optional: false, reuse: true, context: "inputs", inputs: ["storage/site/pricing/**"], verify: "matches: ^PASS" },
  { agent: "checker", instruction: "Check the about page.", group: 1, optional: false, reuse: true, context: "inputs", inputs: ["storage/site/about/**"], verify: "matches: ^PASS" },
];

test("acceptance: an unchanged page is reused at cost 0, a changed page runs fresh and is charged", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    return { ...ok(`PASS ${String(args.input.prompt).split("\n")[0]}`), costUsd: 0.5 } as ContainerStepOutcome;
  };
  await withPinWs(fake, PAGES, async (ws) => {
    const r1 = startFlowRun("acme", "desk", checkSteps(), "check-site");
    const { run: one } = await waitForRun("acme", "desk", r1.id, 20_000);
    assert.equal(one?.status, "completed", JSON.stringify(one?.steps.map((s) => s.events)));
    assert.equal(seen.length, 2);
    // Only the pinned files went in: the step's inputs, its agent folder and AGENTS.md — never the rest of storage.
    const pricingIn = seen.find((a) => String(a.input.prompt).startsWith("Check the pricing"))!;
    assert.deepEqual(pricingIn.pinned?.map((f) => f.path).sort(), ["AGENTS.md", "agents/checker/agent.md", "storage/site/pricing/index.html"]);
    assert.ok(one!.steps.every((s) => s.reuseEvidence && !s.reusedFrom && s.costUsd === 0.5));
    assert.equal(fs.readdirSync(path.join(ws, "runs/.reuse")).filter((f) => f.endsWith(".json")).length, 2);

    // Someone edits the about page; pricing is untouched.
    fs.writeFileSync(path.join(ws, "storage/site/about/index.html"), "<h1>About us</h1>");
    const r2 = startFlowRun("acme", "desk", checkSteps(), "check-site");
    const { run: two } = await waitForRun("acme", "desk", r2.id, 20_000);
    assert.equal(two?.status, "completed", JSON.stringify(two?.steps.map((s) => s.events)));
    assert.equal(seen.length, 3, "only the changed page reached a sandbox");
    assert.ok(String(seen[2]!.input.prompt).startsWith("Check the about page."));
    const [pricing, about] = two!.steps;
    assert.equal(pricing!.costUsd, 0);
    assert.deepEqual(pricing!.reusedFrom && { run: pricing!.reusedFrom.run, step: pricing!.reusedFrom.step }, { run: one!.id, step: 0 });
    assert.equal(pricing!.result, one!.steps[0]!.result);
    assert.ok(pricing!.events.some((e) => /^reuse: the answer of run /.test(e.text)));
    assert.equal(about!.reusedFrom, undefined);
    assert.equal(about!.costUsd, 0.5);

    // A fresh run looks nothing up.
    const r3 = startFlowRun("acme", "desk", checkSteps(), "check-site", undefined, [], undefined, null, { fresh: true });
    const { run: three } = await waitForRun("acme", "desk", r3.id, 20_000);
    assert.equal(three?.status, "completed");
    assert.equal(seen.length, 5, "a fresh run runs both");
    assert.ok(three!.steps.every((s) => !s.reusedFrom && s.reuseEvidence));
  });
});

test("a step that may do more than read is not reused or kept, and says why", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => (seen.push(args), ok("PASS"));
  const files = { ...PAGES, "agents/checker/agent.md": "---\nname: checker\ndescription: checks\ntools: [write]\ndisallowedTools: [install]\n---\n\nCheck.\n" };
  await withPinWs(fake, files, async (ws) => {
    for (let i = 0; i < 2; i++) {
      const r = startFlowRun("acme", "desk", checkSteps().slice(0, 1), "check-site");
      const { run } = await waitForRun("acme", "desk", r.id, 20_000);
      assert.equal(run?.status, "completed");
      assert.match(run!.steps[0]!.reuseSpoiled ?? "", /may use .*Write/);
      assert.equal(seen[i]!.pinned, undefined, "an ordinary step sees the workspace as always");
    }
    assert.equal(seen.length, 2);
    assert.ok(!fs.existsSync(path.join(ws, "runs/.reuse")));
  });
});

test("a kept answer whose run no longer says the same is not used", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => (seen.push(args), ok("PASS one"));
  await withPinWs(fake, PAGES, async (ws) => {
    const r1 = startFlowRun("acme", "desk", checkSteps().slice(0, 1), "check-site");
    await waitForRun("acme", "desk", r1.id, 20_000);
    const dir = path.join(ws, "runs/.reuse");
    const f = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith(".json"))!);
    const e = JSON.parse(fs.readFileSync(f, "utf8"));
    fs.writeFileSync(f, JSON.stringify({ ...e, attempt: "forged" }));
    const r2 = startFlowRun("acme", "desk", checkSteps().slice(0, 1), "check-site");
    const { run: two } = await waitForRun("acme", "desk", r2.id, 20_000);
    assert.equal(seen.length, 2);
    assert.ok(two!.steps[0]!.events.some((ev) => /kept answer does not stand/.test(ev.text)));
  });
});


// ── Codex FOL-668 round 1 ───────────────────────────────────────────────────

test("B1: what reuse counts as a reply check is exactly what checkVerify reads as an assertion", () => {
  const cases = ["contains: ok", "not-contains: FAIL", "matches: ^PASS", "Contains: ok", "contains:", "contains:   ", "MATCHES: x", " matches: x ", "file: a", "judge: b", "npm test", "contains:x"];
  for (const v of cases) {
    const reuse = REPLY_ASSERTION.test(v.trim());
    const m = v.trim().match(VERIFY_ASSERTION);
    const exec = !!m && ["contains", "not-contains", "matches"].includes(m[1]!);
    assert.equal(reuse, exec, v);
  }
  assert.ok((flow("1. [[c]] — x\n   reuse: true\n   inputs: none\n   verify: Contains: ok").steps[0]!.problems ?? []).some((p) => p.includes("this verify:")), "a capitalised prefix is a shell command to checkVerify, so reuse refuses it");
});

test("A2/A3: context: inputs is refused where it would be bypassed or dropped", () => {
  assert.ok((flow("1. [[c]] — x\n   context: inputs\n   inputs: none\n   each: lines").steps[0]!.problems ?? []).some((p) => /each: lines hands every instance/.test(p)));
  assert.ok((flow("1. [[c]] — x\n   context: inputs\n   inputs: none\n   each: items").steps[0]!.problems ?? []).some((p) => /each: items/.test(p)));
  assert.ok((flow("1. [[flow:other]] — x\n   context: inputs").steps[0]!.problems ?? []).some((p) => /not on a \[\[flow:other\]\] line/.test(p)));
  assert.deepEqual(contextStepProblems({ agent: "c", instruction: "x", group: 1, optional: false, context: "inputs", each: "rows" } as FlowStep), []);
});

test("A7: inputs: splits outside braces and refuses empty parts", () => {
  assert.deepEqual(splitInputs("workspace/site/{a,b}.md, workspace/x"), ["workspace/site/{a,b}.md", "workspace/x"]);
  assert.deepEqual(flow("1. [[c]] — x\n   inputs: workspace/site/{a,b}.md").steps[0]!.inputs, ["site/{a,b}.md"]);
  for (const bad of ["workspace/", "workspace//x", "workspace/a,,workspace/b", "workspace/a/./b"]) {
    assert.ok((flow(`1. [[c]] — x\n   inputs: ${bad}`).steps[0]!.problems ?? []).length, bad);
  }
});

test("A1/A3/A5: a rescue and a delegate pick inherit context: inputs; the conversation is not handed on", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    const p = String(args.input.prompt);
    if (p.startsWith("build")) return ok("SECRET SUMMARY from step one", { secret: 1 });
    if (p.startsWith("check")) return { ...ok("nope"), status: "failed" } as ContainerStepOutcome;
    return ok("fixed");
  };
  const files = { ...AGENTS, "agents/fixer/agent.md": "---\nname: fixer\ndescription: fixes\ntools: [read]\n---\n\nFix.\n" };
  await withWs(fake, files, async () => {
    const run = startFlowRun("acme", "desk", [
      { agent: "builder", instruction: "build", group: 1, optional: false, output: "json" },
      { agent: "checker", instruction: "check it", group: 2, optional: false, context: "inputs", inputs: ["storage/a.md"], onFail: "fixer" },
    ], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const rescue = seen.find((a) => String(a.input.prompt).includes("<rescue>"));
    assert.ok(rescue, JSON.stringify(done?.steps.map((s) => s.events)));
    assert.ok(!String(rescue!.input.prompt).includes("SECRET SUMMARY"), String(rescue!.input.prompt));
    assert.ok(!String(rescue!.input.prompt).includes("previous_step_data"));
    assert.match(String(rescue!.input.prompt), /workspace\/storage\/a\.md/);
  });
});

test("B3: a hit records no attempt row and is not metered; B14: it has a finish time", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => (seen.push(args), { ...ok("PASS"), costUsd: 0.5 } as ContainerStepOutcome);
  await withPinWs(fake, PAGES, async () => {
    const r1 = startFlowRun("acme", "desk", checkSteps().slice(0, 1), "check-site");
    await waitForRun("acme", "desk", r1.id, 20_000);
    const r2 = startFlowRun("acme", "desk", checkSteps().slice(0, 1), "check-site");
    const { run: two } = await waitForRun("acme", "desk", r2.id, 20_000);
    const s = two!.steps[0]!;
    assert.ok(s.reusedFrom);
    assert.deepEqual(s.tries ?? [], []);
    assert.equal(s.costUsd, 0);
    assert.ok(s.finishedAt);
    const { runMeter } = await import("../src/store.ts");
    const m = runMeter(two!) as { steps: number };
    assert.equal(m.steps, 0, "a kept answer standing in is not a step that ran");
  });
});

test("a reused answer keeps its requested settings and provenance without reporting a model execution", async () => {
  await withPinWs(async () => ok("PASS"), PAGES, async () => {
    const steps = [{ ...checkSteps()[0]!, model: "opus", effort: "high" }];
    const first = startFlowRun("acme", "desk", steps, "check-site");
    const { run: source } = await waitForRun("acme", "desk", first.id, 20_000);
    assert.ok(source);
    assert.equal(matchesRunFilter(source, { model: "opus" }), true);

    const second = startFlowRun("acme", "desk", steps, "check-site");
    const { run: reused } = await waitForRun("acme", "desk", second.id, 20_000);
    assert.ok(reused);
    const [hit] = reused.steps;
    assert.equal(hit.reusedFrom?.run, first.id);
    assert.equal(hit.requestModel, "opus");
    assert.equal(hit.requestEffort, "high");
    assert.deepEqual(hit.tries, []);
    assert.deepEqual([hit.model, hit.modelSource, hit.effort, hit.effortSource, hit.requestedEffort], Array(5).fill(undefined));
    assert.equal(matchesRunFilter(reused, { model: "opus" }), false);
  });
});

test("B4: a kept entry whose data was changed does not stand", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => (seen.push(args), ok("PASS", { verdict: "pass" }));
  const steps = (): FlowStep[] => [{ ...checkSteps()[0]!, output: "json" }];
  await withPinWs(fake, PAGES, async (ws) => {
    const r1 = startFlowRun("acme", "desk", steps(), "check-site");
    await waitForRun("acme", "desk", r1.id, 20_000);
    const dir = path.join(ws, "runs/.reuse");
    const f = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith(".json"))!);
    const e = JSON.parse(fs.readFileSync(f, "utf8"));
    assert.equal(e.hasData, true);
    fs.writeFileSync(f, JSON.stringify({ ...e, data: { verdict: "fail" } }));
    const r2 = startFlowRun("acme", "desk", steps(), "check-site");
    const { run: two } = await waitForRun("acme", "desk", r2.id, 20_000);
    assert.equal(seen.length, 2);
    assert.equal(two!.steps[0]!.reusedFrom, undefined);
  });
});

test("B6: an agent that consults a colleague is not reused at run time", async () => {
  const fake: Fake = async () => ok("PASS");
  const files = { ...PAGES, "agents/checker/agent.md": "---\nname: checker\ndescription: checks\ntools: [read]\ndisallowedTools: [install]\nagents: [builder]\n---\n\nCheck.\n" };
  await withPinWs(fake, files, async () => {
    const r = startFlowRun("acme", "desk", checkSteps().slice(0, 1), "check-site");
    const { run } = await waitForRun("acme", "desk", r.id, 20_000);
    assert.match(run!.steps[0]!.reuseSpoiled ?? "", /consults|reach past/);
  });
});

test("r2: a pinned sandbox that changed a link, a file copy-back skips, or bytes is seen as changed; an empty folder is not", async () => {
  const { pinnedTreeChanged } = await import("../src/run-container.ts");
  const mk = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "pin-"));
    fs.mkdirSync(path.join(d, "knowledge"), { recursive: true });
    fs.writeFileSync(path.join(d, "knowledge/plan.md"), "a");
    return d;
  };
  const a = mk();
  const same = mk();
  fs.mkdirSync(path.join(same, "agents/c/outputs"), { recursive: true });
  assert.equal(pinnedTreeChanged(a, same), false);
  const bytes = mk();
  fs.writeFileSync(path.join(bytes, "knowledge/plan.md"), "b");
  assert.equal(pinnedTreeChanged(a, bytes), true);
  const link = mk();
  fs.symlinkSync("/etc/hosts", path.join(link, "x"));
  assert.equal(pinnedTreeChanged(a, link), true);
  const nm = mk();
  fs.mkdirSync(path.join(nm, "node_modules"));
  fs.writeFileSync(path.join(nm, "node_modules/p.js"), "1");
  assert.equal(pinnedTreeChanged(a, nm), true);
});
